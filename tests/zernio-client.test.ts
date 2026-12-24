import { describe, expect, it } from 'vitest';
import {
	createPost,
	getConnection,
	getPost,
	listAccounts,
	listProfiles,
	probePublishAccess,
	startConnection,
	zernioApiMessage,
	zernioHttpError
} from '#lib/server/zernio.js';
import { humanizeError } from '#lib/domain/human-error.js';
import { ProviderError, type FetchLike } from '#lib/server/providers/types.js';

/** A one-page answer of a Zernio list. */
const listed = (data: unknown[]) => ({ data, pagination: { nextCursor: null, hasMore: false } });

function mockFetch(
	handlers: Record<string, (req: Request) => Response | Promise<Response>>,
	seen: Request[] = []
): FetchLike {
	return async (input, init) => {
		const url =
			typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
		const req = new Request(url, init);
		seen.push(req);
		for (const [key, handler] of Object.entries(handlers)) {
			if (url.includes(key)) return handler(req);
		}
		return new Response(`unmocked ${url}`, { status: 404 });
	};
}

describe('zernio client', () => {
	it('sends the key as a bearer token and unwraps list envelopes', async () => {
		const seen: Request[] = [];
		const fetchImpl = mockFetch(
			{
				'/v2/profiles': () => Response.json(listed([{ id: 'p1', name: 'Brand' }])),
				'/v2/accounts?': () =>
					Response.json(listed([{ id: 'a1', platform: 'twitter', profileId: 'p1' }]))
			},
			seen
		);
		expect(await listProfiles({ apiKey: 'zk_1', fetchImpl })).toEqual([
			{ id: 'p1', name: 'Brand' }
		]);
		const accounts = await listAccounts({
			apiKey: 'zk_1',
			profileId: 'p1',
			platform: 'twitter',
			fetchImpl
		});
		expect(accounts.map((a) => a.id)).toEqual(['a1']);
		expect(seen.every((r) => r.headers.get('authorization') === 'Bearer zk_1')).toBe(true);
		const accountsUrl = new URL(seen[1].url);
		expect(accountsUrl.searchParams.get('profileId')).toBe('p1');
		expect(accountsUrl.searchParams.get('platform')).toBe('twitter');
		expect(accountsUrl.searchParams.get('limit')).toBe('100');
	});

	it('reads a list to its last page', async () => {
		const seen: Request[] = [];
		const fetchImpl = mockFetch(
			{
				'cursor=next-1': () => Response.json(listed([{ id: 'a2' }])),
				'/v2/accounts?': () =>
					Response.json({
						data: [{ id: 'a1' }],
						pagination: { nextCursor: 'next-1', hasMore: true }
					})
			},
			seen
		);
		const accounts = await listAccounts({ apiKey: 'zk_1', profileId: 'p1', fetchImpl });
		expect(accounts.map((a) => a.id)).toEqual(['a1', 'a2']);
		expect(new URL(seen[1].url).searchParams.get('profileId')).toBe('p1');
		// Without a platform, every ad account would come back as a row of its own.
		expect(new URL(seen[1].url).searchParams.get('platform')).toContain('twitter,threads');
		expect(seen).toHaveLength(2);
	});

	it('asks for a connect URL with the redirect and returns Zernio’s authUrl', async () => {
		const seen: Request[] = [];
		const fetchImpl = mockFetch(
			{
				'/v2/connections': () => Response.json({ id: 'con-1', authUrl: 'https://x.com/oauth?x=1' })
			},
			seen
		);
		const started = await startConnection({
			apiKey: 'zk_1',
			platform: 'twitter',
			profileId: 'p1',
			redirectUrl: 'https://cog.example/api/connections/zernio/callback?pending=abc.def',
			fetchImpl
		});
		expect(started).toEqual({ id: 'con-1', authUrl: 'https://x.com/oauth?x=1' });
		expect(seen[0].method).toBe('POST');
		// Without hostedSelection a login with several Pages or organizations
		// comes back here unfinished, and CogSend has no picker to finish it.
		expect(await seen[0].json()).toEqual({
			platform: 'twitter',
			profileId: 'p1',
			redirectUrl: 'https://cog.example/api/connections/zernio/callback?pending=abc.def',
			hostedSelection: true
		});
	});

	it('refuses a login without an id, and reads one back by its id', async () => {
		const seen: Request[] = [];
		const connection = { id: 'con-1', status: 'connected', accountIds: ['a1', 'a2'] };
		const fetchImpl = mockFetch(
			{
				'/v2/connections/con-1': () => Response.json(connection),
				'/v2/connections': () => Response.json({ authUrl: 'https://x.com/oauth?x=1' })
			},
			seen
		);
		await expect(
			startConnection({
				apiKey: 'zk_1',
				platform: 'twitter',
				profileId: 'p1',
				redirectUrl: 'https://cog.example/cb',
				fetchImpl
			})
		).rejects.toThrow('no authorization URL');
		expect(await getConnection({ apiKey: 'zk_1', connectionId: 'con-1', fetchImpl })).toEqual(
			connection
		);
		expect(seen[1].method).toBe('GET');
	});

	it('creates a post under its idempotency key and reads one back', async () => {
		const seen: Request[] = [];
		const fetchImpl = mockFetch(
			{
				'/v2/posts/post-1': () => Response.json({ id: 'post-1', status: 'published' }),
				'/v2/posts': () => Response.json({ id: 'post-1', status: 'publishing' })
			},
			seen
		);
		const created = await createPost({
			apiKey: 'zk_1',
			body: { content: 'hi', platforms: [], publishNow: true },
			idempotencyKey: 'target-0',
			fetchImpl
		});
		expect(created.id).toBe('post-1');
		expect(seen[0].method).toBe('POST');
		expect(seen[0].headers.get('idempotency-key')).toBe('target-0');
		expect(await seen[0].json()).toEqual({ content: 'hi', platforms: [], publishNow: true });
		expect((await getPost({ apiKey: 'zk_1', postId: 'post-1', fetchImpl })).status).toBe(
			'published'
		);
	});

	it('refuses an answer that carries no post', async () => {
		const fetchImpl = mockFetch({ '/v2/posts/bare': () => Response.json({}) });
		await expect(getPost({ apiKey: 'zk_1', postId: 'bare', fetchImpl })).rejects.toThrow(
			'Zernio returned no post'
		);
	});

	it('classifies HTTP failures so publish.ts can decide expiry and retry', () => {
		const body = JSON.stringify({ error: { message: 'Invalid API key' } });
		const auth = zernioHttpError('create post', 401, body);
		expect(auth).toBeInstanceOf(ProviderError);
		expect(auth.code).toBe('auth');
		expect(auth.retryable).toBe(false);
		expect(zernioHttpError('create post', 429, '{}').code).toBe('rate_limited');
		expect(zernioHttpError('create post', 503, 'down').code).toBe('upstream');
		expect(zernioHttpError('create post', 503, 'down').retryable).toBe(true);
		// 409 is a permanent refusal: Zernio saw this exact content on this
		// account in the last 24 hours. Retrying cannot change that.
		const dup = zernioHttpError(
			'create post',
			409,
			JSON.stringify({ error: { message: 'Duplicate post', code: 'duplicate_content' } })
		);
		expect(dup.code).toBe('forbidden');
		expect(dup.retryable).toBe(false);
		expect(dup.message).toContain('24 hours');
		// Not every 409 is a duplicate: the others say what is wrong themselves.
		const parked = zernioHttpError(
			'create post',
			409,
			JSON.stringify({ error: { message: 'This account is parked', code: 'account_parked' } })
		);
		expect(parked.retryable).toBe(false);
		expect(parked.message).toContain('This account is parked');
		expect(parked.message).not.toContain('24 hours');
		for (const status of [400, 402, 403, 404]) {
			expect(zernioHttpError('create post', status, '{}').retryable).toBe(false);
		}
	});

	it('words a duplicate rejection and a refused key so the Posts page cannot mistranslate them', () => {
		// humanizeError reads "already scheduled" as CogSend's own schedule clash
		// and "403" as a platform policy refusal; Zernio's refusals must not
		// land on either sentence.
		const dup = zernioHttpError(
			'create post',
			409,
			JSON.stringify({
				error: {
					message:
						'This exact content is already scheduled, publishing, or was posted to this account within the last 24 hours.',
					code: 'duplicate_content'
				}
			})
		);
		expect(humanizeError(dup.message)).not.toMatch(/already scheduled/i);
		expect(humanizeError(dup.message)).toMatch(/24 hours/);
		const readOnly = zernioHttpError(
			'create post',
			403,
			JSON.stringify({ error: { message: 'Read-only key' } })
		);
		expect(humanizeError(readOnly.message)).toMatch(/read-only|publishing group/i);
		expect(readOnly.status).toBe(403);
	});

	it('treats an account Zernio has disconnected as a dead credential, not a key problem', () => {
		// Found live: the reply is a 403, and the key hint sent the reader to the
		// wrong place while the row stayed "active".
		const err = zernioHttpError(
			'create post',
			403,
			JSON.stringify({
				error: {
					message:
						'Account 696e (bluesky "me.bsky.social") is disconnected and cannot be posted to. The platform token expired or was revoked. Please reconnect the account.',
					code: 'account_disconnected'
				}
			})
		);
		expect(err.code).toBe('auth');
		expect(err.message).toMatch(/reconnect/i);
		expect(err.message).not.toMatch(/read-only|publishing group/i);
		const other = zernioHttpError(
			'create post',
			403,
			JSON.stringify({
				error: {
					message: 'One or more accounts do not belong to this user',
					code: 'insufficient_permissions'
				}
			})
		);
		expect(other.code).toBe('forbidden');
		expect(other.message).not.toMatch(/read-only|publishing group/i);
		const scoped = zernioHttpError(
			'create post',
			403,
			JSON.stringify({
				error: {
					message: 'This key cannot publish',
					code: 'insufficient_permissions',
					details: { requiredGroup: 'publishing' }
				}
			})
		);
		expect(scoped.message).toMatch(/publishing group/);
	});

	it('retries a create whose key is still in use, in words the Posts page keeps', () => {
		for (const [status, code] of [
			[409, 'idempotency_conflict'],
			[422, 'idempotency_key_reused']
		] as const) {
			const err = zernioHttpError(
				'create post',
				status,
				JSON.stringify({ error: { message: 'This Idempotency-Key was already used', code } })
			);
			expect(err.retryable).toBe(true);
			expect(err.code).toBe('upstream');
			expect(humanizeError(err.message)).toBe(err.message);
		}
	});

	it('expires the account when Zernio asks for a reconnect', () => {
		const err = zernioHttpError(
			'create post',
			409,
			JSON.stringify({
				error: { message: 'Reconnect the account first', code: 'account_reconnect_required' }
			})
		);
		expect(err.code).toBe('auth');
		expect(err.message).toContain('Reconnect the account first');
	});

	it('probes whether a key may publish without creating anything', async () => {
		const seen: Request[] = [];
		const usable = mockFetch(
			{
				'/v2/posts': () =>
					Response.json(
						{ error: { message: 'Idempotency-Key header is required.' } },
						{ status: 400 }
					)
			},
			seen
		);
		await expect(
			probePublishAccess({ apiKey: 'zk_1', fetchImpl: usable })
		).resolves.toBeUndefined();
		expect(seen[0].method).toBe('POST');
		// The missing key is what makes Zernio stop before it creates anything.
		expect(seen[0].headers.has('idempotency-key')).toBe(false);
		expect(await seen[0].json()).toEqual({});
		const readOnly = mockFetch({
			'/v2/posts': () => Response.json({ error: { message: 'Read-only key' } }, { status: 403 })
		});
		await expect(
			probePublishAccess({ apiKey: 'zk_ro', fetchImpl: readOnly })
		).rejects.toMatchObject({
			status: 403
		});
		const dead = mockFetch({
			'/v2/posts': () => Response.json({ error: { message: 'Invalid API key' } }, { status: 401 })
		});
		await expect(probePublishAccess({ apiKey: 'zk_x', fetchImpl: dead })).rejects.toMatchObject({
			code: 'auth'
		});
	});

	it('surfaces Zernio’s own sentence for the dialog', () => {
		const err = zernioHttpError(
			'list accounts',
			403,
			JSON.stringify({
				error: { message: 'This key cannot access accounts', code: 'insufficient_permissions' }
			})
		);
		expect(zernioApiMessage(err)).toBe('This key cannot access accounts');
		expect(zernioApiMessage(new Error('boom'))).toBe('boom');
	});
});
