import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { connections, users } from '#lib/server/db/schema.js';
import { newId, type AppDb } from '#lib/server/db/client.js';
import { TEST_ENV, createTestDb } from '#lib/server/db/test.js';
import { encryptJson } from '#lib/server/crypto.js';
import { POST as verifyPOST } from '../src/routes/api/connections/[id]/verify/+server';

/**
 * Two rules this route has to keep: it is session-only (it refreshes and stores
 * credentials, which a leaked API key must not be able to do — docs/api.md
 * promises as much), and its authorisation runs *before* the provider call, so
 * a rejected caller can never expire a row.
 */
describe('POST /api/connections/[id]/verify — session only, gate before write', () => {
	let db: AppDb;
	let close: () => void;
	let ownerId: string;
	let strangerId: string;

	async function addConnection(
		owner: string,
		overrides: Partial<typeof connections.$inferInsert> = {}
	) {
		const id = newId();
		const now = new Date();
		await db.insert(connections).values({
			id,
			userId: owner,
			platform: 'mastodon',
			handle: `acct-${id.slice(0, 8)}@example.social`,
			credentialsEncrypted: 'enc',
			status: 'active',
			createdAt: now,
			updatedAt: now,
			...overrides
		});
		return id;
	}

	const locals = (
		authMethod: 'session' | 'bearer',
		user = ownerId,
		scopes: string[] | null = null
	) => ({
		db,
		user: {
			id: user,
			email: `${user}@localhost`,
			timezone: 'UTC',
			totpEnabled: true,
			mfaVerified: true
		},
		authMethod,
		apiKeyScopes: scopes,
		env: TEST_ENV
	});
	const verify = (id: string, user = ownerId) =>
		verifyPOST({ params: { id }, locals: locals('session', user) } as never) as Promise<Response>;
	const verifyWithKey = (id: string, scopes: string[], user = ownerId) =>
		verifyPOST({
			params: { id },
			locals: locals('bearer', user, scopes)
		} as never) as Promise<Response>;
	const statusOf = async (id: string) =>
		(await db.select().from(connections).where(eq(connections.id, id)))[0];

	beforeAll(async () => {
		const ctx = await createTestDb();
		db = ctx.db;
		close = ctx.close;
		ownerId = newId();
		strangerId = newId();
		const now = new Date();
		for (const id of [ownerId, strangerId]) {
			await db.insert(users).values({
				id,
				email: `${id}@localhost`,
				passwordHash: 'x',
				timezone: 'UTC',
				createdAt: now,
				updatedAt: now
			});
		}
	});
	afterAll(() => {
		vi.unstubAllGlobals();
		close();
	});

	it('refuses every API key, whatever its scopes, and leaves the row untouched', async () => {
		const conn = await addConnection(ownerId);
		const before = await statusOf(conn);

		for (const scopes of [['read'], ['write'], ['read', 'write']]) {
			const res = await verifyWithKey(conn, scopes);
			expect(res.status, `scopes ${scopes.join('+')}`).toBe(401);
		}
		const after = await statusOf(conn);
		expect(after.status).toBe('active');
		// Not even the timestamp moved: a rejected gate must not reach the DB.
		expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime());
	});

	it('404s an unknown id and another user’s row for a session', async () => {
		expect((await verify(newId())).status).toBe(404);
		const stranger = await addConnection(strangerId);
		expect((await verify(stranger)).status).toBe(404);
		expect((await statusOf(stranger)).status).toBe('active');
	});

	it('still expires the row on a real provider auth failure', async () => {
		const conn = await addConnection(ownerId, {
			credentialsEncrypted: await encryptJson(
				{ instanceUrl: 'https://mastodon.example', accessToken: 'dead-token' },
				TEST_ENV.APP_ENCRYPTION_KEY
			)
		});
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response('revoked', { status: 401 }))
		);

		const res = await verify(conn);

		expect(res.status).toBe(401);
		expect((await statusOf(conn)).status).toBe('expired');
		vi.unstubAllGlobals();
	});

	it('keeps an account Mastodon refuses with a 403, because its token still works', async () => {
		const conn = await addConnection(ownerId, {
			credentialsEncrypted: await encryptJson(
				{ instanceUrl: 'https://mastodon.example', accessToken: 'good-token' },
				TEST_ENV.APP_ENCRYPTION_KEY
			)
		});
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response('disabled', { status: 403 }))
		);

		const res = await verify(conn);

		expect(res.status).toBe(403);
		expect((await statusOf(conn)).status).toBe('active');
		vi.unstubAllGlobals();
	});

	it('keeps an account another platform refuses with a 403, and expires it on a 401', async () => {
		const conn = await addConnection(ownerId, {
			platform: 'linkedin',
			credentialsEncrypted: await encryptJson({ accessToken: 'tok' }, TEST_ENV.APP_ENCRYPTION_KEY)
		});
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response('no scope', { status: 403 }))
		);
		expect((await verify(conn)).status).toBe(403);
		expect((await statusOf(conn)).status).toBe('active');

		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response('revoked', { status: 401 }))
		);
		expect((await verify(conn)).status).toBe(401);
		expect((await statusOf(conn)).status).toBe('expired');
		vi.unstubAllGlobals();
	});

	describe('LinkedIn company-page verify', () => {
		// The org branch is the trickiest routing in the connect feature: it fires
		// only when the row's meta carries both the organization URN and its id,
		// and proves the token through the page's own profile because the org token
		// carries no identity scopes for the member userinfo call.
		async function orgRow(
			meta: Record<string, unknown>,
			overrides: Partial<typeof connections.$inferInsert> = {}
		) {
			return addConnection(ownerId, {
				platform: 'linkedin',
				handle: 'page-one',
				displayName: 'Page One',
				metaJson: JSON.stringify(meta),
				credentialsEncrypted: await encryptJson(
					{ accessToken: 'org-tok' },
					TEST_ENV.APP_ENCRYPTION_KEY
				),
				...overrides
			});
		}
		const stubRecording = (handler: (url: string) => Response) => {
			const seen: string[] = [];
			vi.stubGlobal(
				'fetch',
				vi.fn(async (input: unknown) => {
					const url = String(input);
					seen.push(url);
					return handler(url);
				})
			);
			return seen;
		};

		it('proves a page row through the page profile, not member userinfo', async () => {
			const conn = await orgRow({
				organizationUrn: 'urn:li:organization:111',
				organizationId: '111'
			});
			const seen = stubRecording((url) =>
				url.includes('/rest/organizations/111')
					? Response.json({ localizedName: 'Page One Ltd', vanityName: 'page-one-ltd' })
					: Response.json({ name: 'Li User', email: 'li@example.com' })
			);
			const res = await verify(conn);
			expect(res.status).toBe(200);
			const row = await statusOf(conn);
			expect(row.status).toBe('active');
			expect(row.displayName).toBe('Page One Ltd');
			expect(row.handle).toBe('page-one-ltd');
			// The page profile was fetched; member userinfo never was.
			expect(seen.some((u) => u.includes('/rest/organizations/111'))).toBe(true);
			expect(seen.some((u) => u.includes('/v2/userinfo'))).toBe(false);
			vi.unstubAllGlobals();
		});

		it('backfills the stored logo URN for rows connected before the logo fix', async () => {
			const conn = await orgRow({
				organizationUrn: 'urn:li:organization:111',
				organizationId: '111'
			});
			stubRecording((url) =>
				url.includes('/rest/organizations/111')
					? Response.json({
							localizedName: 'Page One Ltd',
							logoV2: { cropped: 'urn:li:digitalmediaAsset:D560Blogo' }
						})
					: Response.json({ name: 'Li User', email: 'li@example.com' })
			);
			expect((await verify(conn)).status).toBe(200);
			expect((await statusOf(conn)).avatarUrl).toBe('urn:li:digitalmediaAsset:D560Blogo');
			vi.unstubAllGlobals();
		});

		it('keeps a stored logo URN when the profile carries no logo', async () => {
			const conn = await orgRow(
				{ organizationUrn: 'urn:li:organization:111', organizationId: '111' },
				{ avatarUrl: 'urn:li:digitalmediaAsset:stored' }
			);
			stubRecording((url) =>
				url.includes('/rest/organizations/111')
					? Response.json({ localizedName: 'Page One Ltd' })
					: Response.json({ name: 'Li User', email: 'li@example.com' })
			);
			expect((await verify(conn)).status).toBe(200);
			expect((await statusOf(conn)).avatarUrl).toBe('urn:li:digitalmediaAsset:stored');
			vi.unstubAllGlobals();
		});

		it('falls back to member userinfo unless the meta carries both ids', async () => {
			// Only the URN, no organizationId: the branch condition is an AND, so
			// this must take the member path rather than call the page profile.
			const conn = await orgRow({ organizationUrn: 'urn:li:organization:111' });
			const seen = stubRecording((url) =>
				url.includes('/v2/userinfo')
					? Response.json({ name: 'Li User', email: 'li@example.com' })
					: Response.json({ localizedName: 'Should Not Be Used' })
			);
			const res = await verify(conn);
			expect(res.status).toBe(200);
			const row = await statusOf(conn);
			expect(row.displayName).toBe('Li User');
			expect(seen.some((u) => u.includes('/v2/userinfo'))).toBe(true);
			expect(seen.some((u) => u.includes('/rest/organizations/'))).toBe(false);
			vi.unstubAllGlobals();
		});
	});

	it('expires a Facebook Page whose token Meta reports dead with a 400', async () => {
		const conn = await addConnection(ownerId, {
			platform: 'facebook',
			metaJson: JSON.stringify({ fbPageId: '42' }),
			credentialsEncrypted: await encryptJson(
				{ fbPageId: '42', fbPageAccessToken: 'page-tok' },
				TEST_ENV.APP_ENCRYPTION_KEY
			)
		});
		vi.stubGlobal(
			'fetch',
			vi.fn(async () =>
				Response.json(
					{ error: { code: 190, message: 'Error validating access token' } },
					{ status: 400 }
				)
			)
		);
		expect((await verify(conn)).status).toBe(401);
		expect((await statusOf(conn)).status).toBe('expired');

		const throttled = await addConnection(ownerId, {
			platform: 'facebook',
			metaJson: JSON.stringify({ fbPageId: '43' }),
			credentialsEncrypted: await encryptJson(
				{ fbPageId: '43', fbPageAccessToken: 'page-tok' },
				TEST_ENV.APP_ENCRYPTION_KEY
			)
		});
		vi.stubGlobal(
			'fetch',
			vi.fn(async () =>
				Response.json({ error: { code: 4, message: 'Too many calls' } }, { status: 400 })
			)
		);
		await verify(throttled);
		expect((await statusOf(throttled)).status).toBe('active');
		vi.unstubAllGlobals();
	});

	it('marks the row active again when the provider accepts the token', async () => {
		const conn = await addConnection(ownerId, {
			credentialsEncrypted: await encryptJson(
				{ instanceUrl: 'https://mastodon.example', accessToken: 'good-token' },
				TEST_ENV.APP_ENCRYPTION_KEY
			)
		});
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => Response.json({ id: '1', username: 'me', display_name: 'Me' }))
		);

		const res = await verify(conn);

		expect(res.status).toBe(200);
		expect((await statusOf(conn)).status).toBe('active');
		vi.unstubAllGlobals();
	});

	describe('Instagram', () => {
		const instagramRow = async () =>
			addConnection(ownerId, {
				platform: 'instagram',
				handle: '@acme',
				metaJson: JSON.stringify({ igUserId: '1789' }),
				credentialsEncrypted: await encryptJson(
					{
						accessToken: 'tok',
						igUserId: '1789',
						expiresAt: Date.now() + 30 * 24 * 60 * 60_000
					},
					TEST_ENV.APP_ENCRYPTION_KEY
				)
			});

		it('expires the row when Meta answers that the token is dead', async () => {
			const conn = await instagramRow();
			vi.stubGlobal(
				'fetch',
				vi.fn(async () =>
					Response.json({ error: { code: 190, message: 'Session has expired' } }, { status: 400 })
				)
			);
			const res = await verify(conn);
			expect(res.status).toBe(401);
			expect((await statusOf(conn)).status).toBe('expired');
			vi.unstubAllGlobals();
		});

		it('keeps the account a reconnect matches on in step with its profile', async () => {
			const conn = await instagramRow();
			vi.stubGlobal(
				'fetch',
				vi.fn(async () => Response.json({ user_id: '2001', username: 'renamed' }))
			);
			const res = await verify(conn);
			expect(res.status).toBe(200);
			const row = await statusOf(conn);
			expect(row.status).toBe('active');
			expect(row.handle).toBe('@renamed');
			expect(JSON.parse(row.metaJson ?? '{}').igUserId).toBe('2001');
			vi.unstubAllGlobals();
		});
	});

	it('stores the limits the instance reports, and keeps what it knew when the instance does not say', async () => {
		const stored = { maxCharacters: 5000, videoSizeLimit: 40_000_000 };
		const conn = await addConnection(ownerId, {
			credentialsEncrypted: await encryptJson(
				{ instanceUrl: 'https://mastodon.example', accessToken: 'good-token' },
				TEST_ENV.APP_ENCRYPTION_KEY
			),
			metaJson: JSON.stringify(stored)
		});
		let instance: () => Response = () => new Response('', { status: 503 });
		vi.stubGlobal(
			'fetch',
			vi.fn(async (input: unknown) =>
				String(input).endsWith('/api/v2/instance')
					? instance()
					: Response.json({ id: '1', username: 'me', display_name: 'Me' })
			)
		);
		const meta = async () => JSON.parse((await statusOf(conn)).metaJson ?? '{}');

		expect((await verify(conn)).status).toBe(200);
		expect(await meta()).toEqual(stored);

		instance = () => Response.json({ version: '4.3.0' });
		expect((await verify(conn)).status).toBe(200);
		expect(await meta()).toEqual(stored);

		instance = () =>
			Response.json({
				configuration: { media_attachments: { video_size_limit: 99_000_000 } }
			});
		expect((await verify(conn)).status).toBe(200);
		expect(await meta()).toEqual({ maxCharacters: 5000, videoSizeLimit: 99_000_000 });
		vi.unstubAllGlobals();
	});

	it('refuses to follow an instance that redirects to an internal address', async () => {
		const conn = await addConnection(ownerId, {
			credentialsEncrypted: await encryptJson(
				{ instanceUrl: 'https://mastodon.example', accessToken: 'secret-token' },
				TEST_ENV.APP_ENCRYPTION_KEY
			)
		});
		const seen: string[] = [];
		const internal = 'http://169.254.169.254/latest/meta-data/';
		// Follows redirects the way fetch does unless told `redirect: 'manual'`.
		const fakeFetch = async (input: unknown, init?: RequestInit): Promise<Response> => {
			const url = String(input);
			seen.push(url);
			if (url === internal) return Response.json({ id: 'metadata' });
			if (init?.redirect === 'manual') {
				return new Response(null, { status: 302, headers: { location: internal } });
			}
			return fakeFetch(internal, init);
		};
		vi.stubGlobal('fetch', vi.fn(fakeFetch));

		const res = await verify(conn);

		expect(res.ok).toBe(false);
		// The token-carrying request never reached the internal address.
		expect(seen).toEqual(['https://mastodon.example/api/v1/accounts/verify_credentials']);
		// A refused hop is not a dead token: the account keeps its status.
		expect((await statusOf(conn)).status).toBe('active');
		vi.unstubAllGlobals();
	});

	describe('through Zernio', () => {
		afterEach(() => vi.unstubAllGlobals());

		/** A one-page answer of a Zernio list. */
		const listed = (data: unknown[]) => ({
			data,
			pagination: { nextCursor: null, hasMore: false }
		});

		async function zernioRow(status = 'expired') {
			return addConnection(ownerId, {
				platform: 'x',
				handle: 'acme',
				status,
				credentialsEncrypted: await encryptJson(
					{ zernioApiKey: 'zk_1', zernioAccountId: 'acc-1' },
					TEST_ENV.APP_ENCRYPTION_KEY
				),
				metaJson: JSON.stringify({
					provider: 'zernio',
					zernioAccountId: 'acc-1',
					zernioProfileId: 'p1'
				})
			});
		}
		const stub = (handler: (req: Request) => Response) =>
			vi.stubGlobal(
				'fetch',
				vi.fn(async (input: unknown, init?: RequestInit) =>
					handler(new Request(String(input), init))
				)
			);

		it('marks the row active when Zernio still holds a live token', async () => {
			const id = await zernioRow();
			stub(() =>
				Response.json(
					listed([
						{
							id: 'acc-1',
							platform: 'twitter',
							profileId: 'p1',
							username: '@acme2',
							displayName: 'Acme'
						}
					])
				)
			);
			expect((await verify(id)).status).toBe(200);
			const row = await statusOf(id);
			expect(row.status).toBe('active');
			expect(row.handle).toBe('acme2');
		});

		it('expires the row when Zernio lists the account as inactive', async () => {
			const id = await zernioRow('active');
			stub(() =>
				Response.json(
					listed([{ id: 'acc-1', platform: 'twitter', profileId: 'p1', isActive: false }])
				)
			);
			expect((await verify(id)).status).toBe(401);
			expect((await statusOf(id)).status).toBe('expired');
		});

		it('expires the row and says where to reconnect when Zernio reports the token dead', async () => {
			const id = await zernioRow('active');
			stub(() =>
				Response.json(
					listed([{ id: 'acc-1', platform: 'twitter', profileId: 'p1', needsReconnection: true }])
				)
			);
			const res = await verify(id);
			expect(res.status).toBe(401);
			expect(((await res.json()) as { error: string }).error).toMatch(/reconnect .* in Zernio/i);
			expect((await statusOf(id)).status).toBe('expired');
		});

		it('expires the row when the key itself is refused, and keeps it on a blip', async () => {
			const id = await zernioRow('active');
			stub(() => Response.json({ error: { message: 'Invalid API key' } }, { status: 401 }));
			expect((await verify(id)).status).toBe(401);
			expect((await statusOf(id)).status).toBe('expired');

			const healthy = await zernioRow('active');
			stub(() => new Response('down', { status: 503 }));
			expect((await verify(healthy)).status).toBe(502);
			expect((await statusOf(healthy)).status).toBe('active');
		});
	});
});
