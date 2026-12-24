import { describe, expect, it } from 'vitest';
import {
	buildZernioPostBody,
	ZERNIO_MAX_POLLS,
	zernioProviderFor
} from '#lib/server/providers/zernio.js';
import { providerFor, estimateKeyFor } from '#lib/server/providers/index.js';
import { ProviderError, PublishPartialError, type FetchLike } from '#lib/server/providers/types.js';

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

const creds = { zernioApiKey: 'zk_1', zernioAccountId: 'acc-1' };
const mediaUrlFor = (key: string) => `https://media.example/${key}`;
const fast = { pollIntervalMs: 0, maxPolls: 3 };

describe('buildZernioPostBody', () => {
	it('sends a single post with its media as public URLs', async () => {
		const body = await buildZernioPostBody({
			platform: 'x',
			accountId: 'acc-1',
			content: {
				text: 'hello',
				media: [
					{ storageKey: 'k1', mime: 'image/png', alt: 'a cat' },
					{ storageKey: 'k2', mime: 'image/gif' },
					{ storageKey: 'k3', mime: 'video/mp4' }
				]
			},
			mediaUrlFor
		});
		expect(body).toEqual({
			content: 'hello',
			mediaItems: [
				{ type: 'image', url: 'https://media.example/k1', mimeType: 'image/png', altText: 'a cat' },
				{ type: 'gif', url: 'https://media.example/k2', mimeType: 'image/gif' },
				{ type: 'video', url: 'https://media.example/k3', mimeType: 'video/mp4' }
			],
			platforms: [{ platform: 'twitter', accountId: 'acc-1' }],
			publishNow: true
		});
	});

	it('sends a thread as threadItems on X, Threads and Bluesky', async () => {
		for (const [platform, zernio] of [
			['x', 'twitter'],
			['threads', 'threads'],
			['bluesky', 'bluesky']
		] as const) {
			const body = await buildZernioPostBody({
				platform,
				accountId: 'acc-1',
				content: {
					text: 'one',
					thread: [
						{ text: 'one' },
						{ text: 'two', media: [{ storageKey: 'k', mime: 'image/jpeg' }] }
					]
				},
				mediaUrlFor
			});
			expect(body.content).toBe('one');
			expect(body).not.toHaveProperty('mediaItems');
			expect(body.platforms).toEqual([
				{
					platform: zernio,
					accountId: 'acc-1',
					platformOptions: {
						threadItems: [
							{ content: 'one', mediaItems: [] },
							{
								content: 'two',
								mediaItems: [
									{ type: 'image', url: 'https://media.example/k', mimeType: 'image/jpeg' }
								]
							}
						]
					}
				}
			]);
		}
	});

	it('flattens a thread into one LinkedIn post, like the direct provider', async () => {
		const body = await buildZernioPostBody({
			platform: 'linkedin',
			accountId: 'acc-1',
			content: {
				text: 'one',
				thread: [
					{ text: 'one', media: [{ storageKey: 'k1', mime: 'image/png' }] },
					{ text: 'two', media: [{ storageKey: 'k2', mime: 'image/png' }] }
				]
			},
			mediaUrlFor
		});
		expect(body.content).toBe('one\n\ntwo');
		expect((body.mediaItems as unknown[]).length).toBe(2);
		expect(body.platforms).toEqual([{ platform: 'linkedin', accountId: 'acc-1' }]);
	});

	it('sends Instagram the JPEG copy of a PNG, and a JPEG as it is', async () => {
		const body = await buildZernioPostBody({
			platform: 'instagram',
			accountId: 'acc-1',
			content: {
				text: 'one',
				thread: [
					{ text: 'one', media: [{ storageKey: 'k1', mime: 'image/png', hasJpegCopy: true }] },
					{ text: 'two', media: [{ storageKey: 'k2', mime: 'image/jpeg' }] }
				]
			},
			mediaUrlFor: (key, variant) => `https://media.example/${variant ? `${variant}/` : ''}${key}`
		});
		expect(body.content).toBe('one\n\ntwo');
		expect(body.mediaItems).toEqual([
			{ type: 'image', url: 'https://media.example/jpeg/k1', mimeType: 'image/jpeg' },
			{ type: 'image', url: 'https://media.example/k2', mimeType: 'image/jpeg' }
		]);
		expect(body.platforms).toEqual([{ platform: 'instagram', accountId: 'acc-1' }]);
	});

	it('sends a Threads topic tag with a single post', async () => {
		const body = await buildZernioPostBody({
			platform: 'threads',
			accountId: 'acc-1',
			content: { text: 'hello', options: { topicTag: 'AI Tools' } }
		});
		expect(body).toEqual({
			content: 'hello',
			platforms: [
				{
					platform: 'threads',
					accountId: 'acc-1',
					platformOptions: { topicTag: 'AI Tools' }
				}
			],
			publishNow: true
		});
	});

	it('sends a Threads topic tag once for a thread, beside the items', async () => {
		const options = { topicTag: 'AI Tools' };
		const body = await buildZernioPostBody({
			platform: 'threads',
			accountId: 'acc-1',
			content: {
				text: 'one',
				options,
				thread: [
					{ text: 'one', options },
					{ text: 'two', options }
				]
			}
		});
		expect(body.platforms).toEqual([
			{
				platform: 'threads',
				accountId: 'acc-1',
				platformOptions: {
					threadItems: [
						{ content: 'one', mediaItems: [] },
						{ content: 'two', mediaItems: [] }
					],
					topicTag: 'AI Tools'
				}
			}
		]);
	});

	it('sends no topic field for an untagged Threads post', async () => {
		const single = await buildZernioPostBody({
			platform: 'threads',
			accountId: 'acc-1',
			content: { text: 'hello', options: { visibility: 'public' } }
		});
		expect(single.platforms).toEqual([{ platform: 'threads', accountId: 'acc-1' }]);

		const thread = await buildZernioPostBody({
			platform: 'threads',
			accountId: 'acc-1',
			content: { text: 'one', thread: [{ text: 'one' }, { text: 'two' }] }
		});
		expect((thread.platforms as Array<Record<string, unknown>>)[0].platformOptions).toEqual({
			threadItems: [
				{ content: 'one', mediaItems: [] },
				{ content: 'two', mediaItems: [] }
			]
		});
	});

	it('never sends a topic tag to a platform other than Threads', async () => {
		for (const platform of ['x', 'bluesky', 'linkedin', 'instagram'] as const) {
			const body = await buildZernioPostBody({
				platform,
				accountId: 'acc-1',
				content: { text: 'hello', options: { topicTag: 'AI Tools' } }
			});
			expect(JSON.stringify(body)).not.toContain('topicTag');
		}
	});

	it('refuses to build without a media signer, like Threads', async () => {
		await expect(
			buildZernioPostBody({
				platform: 'x',
				accountId: 'acc-1',
				content: { text: 'x', media: [{ storageKey: 'k', mime: 'image/png' }] }
			})
		).rejects.toThrow(/media/i);
	});
});

describe('zernioProviderFor', () => {
	it('keeps the direct platform’s id, capabilities and validation', () => {
		const x = zernioProviderFor('x');
		expect(x.id).toBe('x');
		expect(x.capabilities.supportsThreads).toBe(true);
		expect(x.validate({ text: 'a'.repeat(281) }).some((i) => i.code === 'max_length')).toBe(true);
		expect(zernioProviderFor('linkedin').capabilities.supportsThreads).toBe(false);
		expect(zernioProviderFor('x')).toBe(zernioProviderFor('x'));
	});

	it('creates, checkpoints the Zernio post id, polls to published', async () => {
		const seen: Request[] = [];
		let polls = 0;
		const fetchImpl = mockFetch(
			{
				'/v2/posts/post-1': () => {
					polls += 1;
					return Response.json({
						id: 'post-1',
						platforms: [
							polls < 2
								? { platform: 'twitter', accountId: 'acc-1', status: 'publishing' }
								: {
										platform: 'twitter',
										accountId: 'acc-1',
										status: 'published',
										platformPostId: '1234',
										platformPostUrl: 'https://x.com/u/status/1234'
									}
						]
					});
				},
				'/v2/posts': () =>
					Response.json({
						id: 'post-1',
						platforms: [{ platform: 'twitter', accountId: 'acc-1', status: 'pending' }]
					})
			},
			seen
		);
		const checkpoints: unknown[] = [];
		const result = await zernioProviderFor('x', fast).publish(
			{ text: 'hello' },
			creds,
			undefined,
			fetchImpl,
			{
				mediaUrlFor,
				checkpoint: (state) => {
					checkpoints.push(state);
				},
				idempotencyKey: (i) => `target-1:${i}`
			}
		);
		expect(seen[0].headers.get('idempotency-key')).toMatch(/^target-1-0\.[0-9a-f]{16}$/);
		expect(checkpoints[0]).toEqual({ segmentIds: ['post-1'], remoteUrl: null });
		expect(result).toEqual({
			remotePostId: '1234',
			remoteUrl: 'https://x.com/u/status/1234',
			segmentIds: ['post-1']
		});
	});

	it('gives up after the poll window with a partial error carrying the post id', async () => {
		let polls = 0;
		const fetchImpl = mockFetch({
			'/v2/posts/post-1': () => {
				polls += 1;
				return Response.json({
					id: 'post-1',
					platforms: [{ platform: 'twitter', accountId: 'acc-1', status: 'publishing' }]
				});
			},
			'/v2/posts': () => Response.json({ id: 'post-1', platforms: [] })
		});
		const err = await zernioProviderFor('x', fast)
			.publish({ text: 'hello' }, creds, undefined, fetchImpl, { mediaUrlFor })
			.catch((e) => e);
		expect(err).toBeInstanceOf(PublishPartialError);
		expect((err as PublishPartialError).segmentIds).toEqual(['post-1']);
		expect(polls).toBe(fast.maxPolls);
		expect(ZERNIO_MAX_POLLS).toBe(8);
	});

	it('a create replay is polled, not re-created: resume skips the create', async () => {
		const seen: Request[] = [];
		const fetchImpl = mockFetch(
			{
				'/v2/posts/post-1': () =>
					Response.json({
						id: 'post-1',
						platforms: [
							{
								platform: 'twitter',
								accountId: 'acc-1',
								status: 'published',
								platformPostId: '99',
								platformPostUrl: 'https://x.com/u/status/99'
							}
						]
					})
			},
			seen
		);
		const result = await zernioProviderFor('x', fast).publish(
			{ text: 'hello' },
			creds,
			undefined,
			fetchImpl,
			{ mediaUrlFor, resume: { segmentIds: ['post-1'] } }
		);
		expect(seen.every((r) => r.method === 'GET')).toBe(true);
		expect(result.remotePostId).toBe('99');
	});

	it('a resumed poll that finds failed parks with Zernio’s reason', async () => {
		const fetchImpl = mockFetch({
			'/v2/posts/post-1': () =>
				Response.json({
					id: 'post-1',
					platforms: [
						{
							platform: 'twitter',
							accountId: 'acc-1',
							status: 'failed',
							error: { message: 'Tweet text is too long', category: 'user_content' }
						}
					]
				})
		});
		const err = await zernioProviderFor('x', fast)
			.publish({ text: 'hello' }, creds, undefined, fetchImpl, {
				mediaUrlFor,
				resume: { segmentIds: ['post-1'] }
			})
			.catch((e) => e);
		expect(err).toBeInstanceOf(ProviderError);
		expect((err as ProviderError).message).toContain('Tweet text is too long');
		expect((err as ProviderError).code).toBe('forbidden');
		expect((err as ProviderError).retryable).toBe(false);
	});

	it('maps Zernio failure categories onto expiry and retry decisions', async () => {
		const attempt = async (errorCategory: string) => {
			const fetchImpl = mockFetch({
				'/v2/posts/post-1': () =>
					Response.json({
						id: 'post-1',
						platforms: [
							{
								platform: 'twitter',
								accountId: 'acc-1',
								status: 'failed',
								error: { category: errorCategory }
							}
						]
					})
			});
			const outcome: unknown = await zernioProviderFor('x', fast)
				.publish({ text: 'hello' }, creds, undefined, fetchImpl, {
					mediaUrlFor,
					resume: { segmentIds: ['post-1'] }
				})
				.catch((e) => e);
			if (!(outcome instanceof ProviderError)) throw new Error('expected a ProviderError');
			return outcome;
		};
		expect((await attempt('auth_expired')).code).toBe('auth');
		expect((await attempt('platform_error')).code).toBe('upstream');
		expect((await attempt('system_error')).retryable).toBe(true);
		expect((await attempt('user_abuse')).retryable).toBe(false);
	});

	it('requires the Zernio credentials on the row', async () => {
		await expect(
			zernioProviderFor('x', fast).publish({ text: 'hello' }, {}, undefined, mockFetch({}), {
				mediaUrlFor
			})
		).rejects.toMatchObject({ code: 'auth' });
	});
});

describe('zernioProviderFor: a dead resume point is cleared', () => {
	const resumed = (entry: Record<string, unknown> | null, getStatus = 200) => {
		const checkpoints: unknown[] = [];
		const fetchImpl = mockFetch({
			'/v2/posts/post-1': () =>
				entry === null
					? new Response('{"error":{"message":"Not found"}}', { status: getStatus })
					: Response.json({ id: 'post-1', platforms: [entry] })
		});
		const run = zernioProviderFor('x', fast)
			.publish({ text: 'hello' }, creds, undefined, fetchImpl, {
				mediaUrlFor,
				resume: { segmentIds: ['post-1'] },
				checkpoint: (state) => {
					checkpoints.push(state);
				}
			})
			.catch((e: unknown) => e);
		return { run, checkpoints };
	};

	it('on failed: empties the checkpoint before throwing, so the next attempt creates anew', async () => {
		const { run, checkpoints } = resumed({
			platform: 'twitter',
			accountId: 'acc-1',
			status: 'failed',
			error: { category: 'platform_error', message: 'X is down' }
		});
		const err = await run;
		expect(err).toBeInstanceOf(ProviderError);
		expect((err as ProviderError).code).toBe('upstream');
		expect(checkpoints).toEqual([{ segmentIds: [], remoteUrl: null, replaces: 'post-1' }]);
	});

	it('platform_rate_limit is retried on backoff, not parked', async () => {
		const err = await resumed({
			platform: 'twitter',
			accountId: 'acc-1',
			status: 'failed',
			error: { category: 'platform_rate_limit' }
		}).run;
		expect((err as ProviderError).code).toBe('rate_limited');
	});

	it('a post cancelled in Zernio is terminal and clears the checkpoint', async () => {
		const { run, checkpoints } = resumed({
			platform: 'twitter',
			accountId: 'acc-1',
			status: 'cancelled'
		});
		const err = await run;
		expect(err).toBeInstanceOf(ProviderError);
		expect((err as ProviderError).retryable).toBe(false);
		expect((err as ProviderError).message).toMatch(/cancelled/i);
		expect(checkpoints).toEqual([{ segmentIds: [], remoteUrl: null, replaces: 'post-1' }]);
	});

	it('a post that no longer exists in Zernio clears the checkpoint; a blip keeps it', async () => {
		const gone = resumed(null, 404);
		expect((await gone.run) as ProviderError).toMatchObject({ retryable: false });
		expect(gone.checkpoints).toEqual([{ segmentIds: [], remoteUrl: null, replaces: 'post-1' }]);
		const blip = resumed(null, 503);
		expect((await blip.run) as ProviderError).toMatchObject({ retryable: true });
		expect(blip.checkpoints).toEqual([]);
	});
});

describe('zernioProviderFor: a create whose answer was lost', () => {
	// Found live: a Threads thread create outlived the request timeout, Zernio
	// published it anyway, and the retry's 409 duplicate reported a live post as
	// failed.
	const refused = (status: number, code: string, details?: Record<string, unknown>) =>
		Response.json({ error: { message: 'refused', code, details } }, { status });
	const duplicate = () =>
		refused(409, 'duplicate_content', {
			accountId: 'acc-1',
			platform: 'twitter',
			existingPostId: 'post-ours'
		});
	const row = (id: string, status: string, owner: Record<string, unknown> = {}) => ({
		id,
		...owner,
		platforms: [
			{
				platform: 'twitter',
				accountId: 'acc-1',
				status,
				platformPostId: status === 'published' ? `remote-${id}` : null,
				platformPostUrl: status === 'published' ? `https://x.com/u/status/${id}` : null,
				error: status === 'failed' ? { category: 'platform_error', message: 'X is down' } : null
			}
		]
	});
	const existing = (owner: Record<string, unknown>) => () =>
		Response.json(row('post-ours', 'published', owner));
	const run = (
		handlers: Record<string, (req: Request) => Response | Promise<Response>>,
		seen: Request[] = [],
		opts: { text?: string; replaces?: string; link?: string } = {}
	) =>
		zernioProviderFor('x', fast).publish(
			{ text: opts.text ?? 'hi', media: [{ storageKey: 'k.png', mime: 'image/png' }] },
			creds,
			undefined,
			mockFetch(handlers, seen),
			{
				mediaUrlFor: () => opts.link ?? 'https://cog.example/k.png?sig=1',
				idempotencyKey: (i) => `target-9:${i}`,
				...(opts.replaces ? { resume: { segmentIds: [], replaces: opts.replaces } } : {})
			}
		);
	const creates = (seen: Request[]) =>
		seen.filter((r) => r.method === 'POST').map((r) => r.headers.get('idempotency-key'));

	const posts = {
		'/v2/posts/p': () => Response.json(row('p', 'published')),
		'/v2/posts': () => Response.json(row('p', 'pending'))
	};
	const keyOf = async (opts: { text?: string; replaces?: string; link?: string } = {}) => {
		const seen: Request[] = [];
		const gone = () => new Response('{"error":{"message":"Not found"}}', { status: 404 });
		await run({ '/v2/posts/dead-1': gone, ...posts }, seen, opts);
		return creates(seen)[0];
	};

	it('tags every create with its request id, so the post can be found later', async () => {
		const seen: Request[] = [];
		await run(posts, seen);
		const { externalId } = (await seen[0].json()) as { externalId?: string };
		expect(externalId).toMatch(/^target-9-0\.[0-9a-f]{16}$/);
		expect(creates(seen)).toEqual([externalId]);
	});

	it('a retry keeps the request id, and a new link does not change it', async () => {
		expect(await keyOf({ link: 'https://cog.example/k.png?sig=2' })).toBe(await keyOf());
	});

	it('an edited post, or one that replaces a dead post, is a new request', async () => {
		const first = await keyOf();
		expect(await keyOf({ text: 'edited' })).not.toBe(first);
		expect(await keyOf({ replaces: 'dead-1' })).toBe(`${first}.dead-1`);
	});

	it('follows the post it gave up on only when that one is live with the same content', async () => {
		const first = await keyOf();
		const attempt = async (old: Record<string, unknown>) => {
			const seen: Request[] = [];
			const handlers = { '/v2/posts/p1': () => Response.json(old), ...posts };
			const result = await run(handlers, seen, { replaces: 'p1' });
			return [result.remotePostId, ...creates(seen)];
		};
		const live = (externalId: string | null) => row('p1', 'published', { externalId });
		expect(await attempt(live(first))).toEqual(['remote-p1']);
		expect(await attempt(live(`${first}.p0`))).toEqual(['remote-p1']);
		// Made through API v1: nothing says what it held, and a second post is worse.
		expect(await attempt(live(null))).toEqual(['remote-p1']);
		const replaced = ['remote-p', `${first}.p1`];
		expect(await attempt(live('target-9-0.0123456789abcdef'))).toEqual(replaced);
		expect(await attempt(row('p1', 'failed', { externalId: first }))).toEqual(replaced);
		const draft = { ...row('p1', 'pending', { externalId: first }), status: 'draft' };
		expect(await attempt(draft)).toEqual(replaced);
	});

	it('creates nothing while it cannot tell whether the old post is dead', async () => {
		const seen: Request[] = [];
		const err = await run({ '/v2/posts/p1': () => new Response('', { status: 503 }) }, seen, {
			replaces: 'p1'
		}).catch((e: unknown) => e);
		expect(err).toMatchObject({ retryable: true });
		expect(creates(seen)).toEqual([]);
	});

	// A retry with media signs new links, so its body differs from the first one
	// and Zernio refuses the id instead of answering with the first post.
	it('a refused request id leads to the post of the first request', async () => {
		const attempt = async (found: unknown[]) => {
			const seen: Request[] = [];
			const outcome = await run(
				{
					'/v2/posts/p1': () => Response.json(row('p1', 'published')),
					'/v2/posts?': () => Response.json(listed(found)),
					'/v2/posts': () => refused(422, 'idempotency_key_reused')
				},
				seen
			).catch((e: unknown) => e);
			expect(creates(seen)).toHaveLength(1);
			expect(new URL(seen[1].url).searchParams.get('externalId')).toBe(creates(seen)[0]);
			return outcome;
		};
		expect(await attempt([row('p1', 'uploading')])).toMatchObject({ remotePostId: 'remote-p1' });
		// Not saved yet: the first request may still be running, so wait for it.
		expect(await attempt([])).toMatchObject({ retryable: true, code: 'upstream' });
	});

	it('waits, without posting again, while the first request is still running', async () => {
		const seen: Request[] = [];
		const err = await run({ '/v2/posts': () => refused(409, 'idempotency_conflict') }, seen).catch(
			(e: unknown) => e
		);
		expect(err).toMatchObject({ retryable: true });
		expect(seen).toHaveLength(1);
	});

	it('publishes a Threads post with the topic tag from its options', async () => {
		const seen: Request[] = [];
		const fetchImpl = mockFetch(
			{
				'/v2/posts/p': existing({ externalId: 'target-9-0.0123456789abcdef' }),
				'/v2/posts': () => Response.json({ id: 'p', platforms: [] })
			},
			seen
		);
		await zernioProviderFor('threads', fast).publish(
			{ text: 'hi', options: { topicTag: 'AI Tools' } },
			creds,
			undefined,
			fetchImpl,
			{ mediaUrlFor, idempotencyKey: (i) => `target-9:${i}` }
		);
		const body = (await seen[0].json()) as { platforms: unknown };
		expect(body.platforms).toEqual([
			{ platform: 'threads', accountId: 'acc-1', platformOptions: { topicTag: 'AI Tools' } }
		]);
	});

	it('adopts its own post from a duplicate 409 and polls it', async () => {
		const checkpoints: unknown[] = [];
		const result = await zernioProviderFor('x', fast).publish(
			{ text: 'hi' },
			creds,
			undefined,
			mockFetch({
				'/v2/posts/post-ours': existing({ externalId: 'target-9-0.0123456789abcdef' }),
				'/v2/posts': duplicate
			}),
			{
				mediaUrlFor,
				idempotencyKey: (i) => `target-9:${i}`,
				checkpoint: (s) => {
					checkpoints.push(s);
				}
			}
		);
		expect(checkpoints[0]).toEqual({ segmentIds: ['post-ours'], remoteUrl: null });
		expect(result.remotePostId).toBe('remote-post-ours');
	});

	it('adopts a post made through API v1, which carries the id in its metadata', async () => {
		const result = await run({
			'/v2/posts/post-ours': existing({
				externalId: null,
				metadata: { cogsendRequestId: 'target-9-0' }
			}),
			'/v2/posts': duplicate
		});
		expect(result.remotePostId).toBe('remote-post-ours');
	});

	it('still refuses a real duplicate: someone else’s post with the same text', async () => {
		const err = await zernioProviderFor('x', fast)
			.publish(
				{ text: 'hi' },
				creds,
				undefined,
				mockFetch({
					'/v2/posts/post-ours': existing({ externalId: 'target-9-01.0123456789abcdef' }),
					'/v2/posts': duplicate
				}),
				{ mediaUrlFor, idempotencyKey: (i) => `target-9:${i}` }
			)
			.catch((e) => e);
		expect(err).toBeInstanceOf(ProviderError);
		expect((err as ProviderError).message).toMatch(/24 hours/);
		expect((err as ProviderError).retryable).toBe(false);
	});
});

describe('providerFor', () => {
	it('routes on the meta marker, not the platform column', () => {
		expect(providerFor({ platform: 'x', metaJson: '{"provider":"zernio"}' })).toBe(
			zernioProviderFor('x')
		);
		expect(providerFor({ platform: 'x', metaJson: '{}' }).id).toBe('x');
		expect(providerFor({ platform: 'x', metaJson: '{}' })).not.toBe(zernioProviderFor('x'));
		expect(estimateKeyFor({ platform: 'x', metaJson: '{"provider":"zernio"}' })).toBe('zernio');
		expect(estimateKeyFor({ platform: 'x', metaJson: null })).toBe('x');
	});
});
