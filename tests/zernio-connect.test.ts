import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { newId, type AppDb } from '#lib/server/db/client.js';
import { connections, oauthPending, users } from '#lib/server/db/schema.js';
import { createTestDb, TEST_ENV } from '#lib/server/db/test.js';
import { connectErrorFrom } from '#lib/server/connect-error.js';
import { POST as connectPOST } from '../src/routes/api/connections/zernio/connect/+server';
import { GET as callbackGET } from '../src/routes/api/connections/zernio/callback/+server';
import { isPublicPath } from '../src/hooks.server';

/** A one-page answer of a Zernio list. */
const listed = (data: unknown[]) => ({ data, pagination: { nextCursor: null, hasMore: false } });

describe('zernio connect-through', () => {
	let db: AppDb;
	let close: () => void;
	let userId: string;

	const locals = (overrides: Record<string, unknown> = {}) => ({
		db,
		env: { ...TEST_ENV, APP_URL: 'https://cog.example' },
		user: {
			id: userId,
			email: 'z@localhost',
			timezone: 'UTC',
			totpEnabled: true,
			mfaVerified: true
		},
		authMethod: 'session' as const,
		...overrides
	});
	const connect = (body: unknown, overrides: Record<string, unknown> = {}) =>
		(connectPOST as (event: unknown) => Promise<Response>)({
			request: new Request('http://localhost/api/connections/zernio/connect', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body)
			}),
			locals: locals(overrides),
			cookies: { get: () => 'session-token' },
			url: new URL('http://localhost/api/connections/zernio/connect')
		} as never);
	const callback = (query: string, cookie: string | undefined = 'session-token') =>
		(callbackGET as (event: unknown) => Promise<Response>)({
			url: new URL(`https://cog.example/api/connections/zernio/callback?${query}`),
			locals: locals(),
			cookies: { get: () => cookie }
		} as never).catch((e: unknown) => e);
	const redirectOf = (thrown: unknown) => (thrown as { status?: number; location?: string }) ?? {};

	const accountRow = (id: string, platform: string, username: string) => ({
		id,
		platform,
		profileId: 'p1',
		username
	});

	function stubZernio({
		connection = { status: 'connected', accountIds: ['acc-new'] },
		accounts = [accountRow('acc-new', 'twitter', '@fresh')]
	}: { connection?: Record<string, unknown>; accounts?: unknown[] } = {}) {
		const seen: Request[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn(async (input: unknown, init?: RequestInit) => {
				const req = new Request(String(input), init);
				seen.push(req);
				if (req.url.endsWith('/v2/connections/con-1')) {
					return Response.json({ id: 'con-1', profileId: 'p1', ...connection });
				}
				if (req.url.endsWith('/v2/connections')) {
					return Response.json({
						id: 'con-1',
						authUrl: 'https://x.com/i/oauth2/authorize?state=z'
					});
				}
				if (req.url.includes('/v2/accounts')) {
					return Response.json(listed(accounts));
				}
				return new Response('unmocked', { status: 404 });
			})
		);
		return seen;
	}

	/** Start a connect and return the bound state Zernio will send back. */
	async function startedState(seen: Request[]) {
		const res = await connect({ apiKey: 'zk_1', profileId: 'p1', platform: 'x' });
		expect(res.status).toBe(200);
		const redirect = new URL(
			((await seen[0].clone().json()) as { redirectUrl: string }).redirectUrl
		);
		return redirect.searchParams.get('pending')!;
	}

	beforeAll(async () => {
		({ db, close } = await createTestDb());
		userId = newId();
		const now = new Date();
		await db.insert(users).values({
			id: userId,
			email: 'z@localhost',
			passwordHash: 'x',
			timezone: 'UTC',
			createdAt: now,
			updatedAt: now
		});
	});
	afterAll(() => close());
	afterEach(() => vi.unstubAllGlobals());

	it('the callback is reachable without a session, like the other callbacks', () => {
		expect(isPublicPath('/api/connections/zernio/callback')).toBe(true);
		expect(isPublicPath('/api/connections/zernio/connect')).toBe(false);
	});

	it('refuses bearer callers and unsupported platforms', async () => {
		expect(
			(await connect({ apiKey: 'zk', profileId: 'p1', platform: 'x' }, { authMethod: 'bearer' }))
				.status
		).toBe(401);
		expect((await connect({ apiKey: 'zk', profileId: 'p1', platform: 'mastodon' })).status).toBe(
			400
		);
		// Zernio's hosted Bluesky flow appends its result with a second `?`, which
		// breaks the bound state, and reports no account id: import it instead.
		const bluesky = await connect({ apiKey: 'zk', profileId: 'p1', platform: 'bluesky' });
		expect(bluesky.status).toBe(400);
		expect(((await bluesky.json()) as { error: string }).error).toMatch(/Bluesky .* Zernio/);
		expect((await connect({ apiKey: 'zk', platform: 'x' })).status).toBe(400);
	});

	it('stores the key on a pending row and sends the visitor to Zernio', async () => {
		const seen = stubZernio();
		const res = await connect({ apiKey: 'zk_1', profileId: 'p1', platform: 'x' });
		expect(res.status).toBe(200);
		expect(((await res.json()) as { authorizeUrl: string }).authorizeUrl).toBe(
			'https://x.com/i/oauth2/authorize?state=z'
		);
		const asked = (await seen[0].json()) as Record<string, string>;
		expect(asked.profileId).toBe('p1');
		const redirect = new URL(asked.redirectUrl);
		expect(redirect.origin + redirect.pathname).toBe(
			'https://cog.example/api/connections/zernio/callback'
		);
		const bound = redirect.searchParams.get('pending')!;
		const pending = (
			await db
				.select()
				.from(oauthPending)
				.where(eq(oauthPending.id, bound.split('.')[0]))
		)[0];
		expect(pending.instanceUrl).toBe('zernio');
		expect(pending.clientId).toBe('con-1');
		expect(pending.clientSecretEnc).not.toContain('zk_1');
		expect(bound).toMatch(/^[0-9a-f]{32}\.[0-9a-f]{64}$/);
	});

	it('the callback imports the account the connection names, once', async () => {
		const state = await startedState(stubZernio());
		const done = redirectOf(
			await callback(
				`pending=${encodeURIComponent(state)}&connected=twitter&connectionId=con-1&profileId=p1&accountId=other&username=fresh`
			)
		);
		expect(done.status).toBe(302);
		expect(done.location).toBe('https://cog.example/accounts?connected=x');
		const rows = await db.select().from(connections).where(eq(connections.userId, userId));
		expect(rows.map((r) => [r.platform, r.handle, r.status])).toEqual([['x', 'fresh', 'active']]);
		expect(JSON.parse(rows[0].metaJson).zernioAccountId).toBe('acc-new');
		const again = redirectOf(
			await callback(`pending=${encodeURIComponent(state)}&connected=twitter&accountId=acc-new`)
		);
		expect(again.location).toContain('error=oauth_expired');
	});

	it('imports every Page picked in one login, and nothing else', async () => {
		const state = await startedState(
			stubZernio({
				connection: { status: 'connected', accountIds: ['page-1', 'page-2'] },
				accounts: [
					accountRow('page-1', 'facebook', 'one'),
					accountRow('page-2', 'facebook', 'two'),
					accountRow('page-3', 'facebook', 'three')
				]
			})
		);
		const done = redirectOf(await callback(`pending=${encodeURIComponent(state)}`));
		expect(done.location).toBe('https://cog.example/accounts?connected=facebook');
		const rows = await db.select().from(connections).where(eq(connections.platform, 'facebook'));
		expect(rows.map((r) => r.handle).sort()).toEqual(['one', 'two']);
	});

	it.each([
		[{ status: 'failed', error: { code: 'x', message: 'No Pages found' } }, 'No Pages found'],
		[{ status: 'awaiting_authorization', error: null }, 'did not finish connecting'],
		[{ status: 'connected', accountIds: ['gone'] }, 'did not report the connected account']
	])('a connection that reads %o is an error, not an import', async (connection, message) => {
		const state = await startedState(stubZernio({ connection }));
		const failed = redirectOf(
			await callback(`pending=${encodeURIComponent(state)}&connected=twitter&accountId=acc-new`)
		);
		expect(await connectErrorFrom(new URL(failed.location!), TEST_ENV.AUTH_SECRET)).toContain(
			message
		);
	});

	it('a Zernio-side failure comes back as a readable error', async () => {
		const state = await startedState(stubZernio());
		const failed = redirectOf(
			await callback(
				`pending=${encodeURIComponent(state)}&error=access_denied&platform=twitter&error_message=You%20cancelled`
			)
		);
		expect(failed.status).toBe(302);
		expect(failed.location).toMatch(
			/^https:\/\/cog\.example\/accounts\?error=You%20cancelled&sig=/
		);
		expect(await connectErrorFrom(new URL(failed.location!), TEST_ENV.AUTH_SECRET)).toBe(
			'You cancelled'
		);
		// Single use either way: the row (and the key inside it) does not outlive
		// the attempt it was made for.
		expect(
			await db
				.select()
				.from(oauthPending)
				.where(eq(oauthPending.id, state.split('.')[0]))
		).toEqual([]);
	});

	it('a state bound to another session is refused', async () => {
		const state = await startedState(stubZernio());
		const wrong = redirectOf(
			await callback(
				`pending=${encodeURIComponent(state)}&connected=twitter&accountId=acc-new`,
				'someone-else'
			)
		);
		expect(wrong.location).toContain('error=oauth_expired');
	});
});
