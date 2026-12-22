import { afterEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { newId, type AppDb } from '#lib/server/db/client.js';
import { appSettings, connections, users } from '#lib/server/db/schema.js';
import { createTestDb, TEST_ENV } from '#lib/server/db/test.js';
import { encryptJson } from '#lib/server/crypto.js';
import { listConnections } from '#lib/server/connection-list.js';
import { upsertLinkedinOrgConnection } from '#lib/server/linkedin-orgs.js';
import { LOGO_FAILURE_BACKOFF_MS, LOGO_URL_TTL_MS } from '#lib/server/linkedin-logo-cache.js';

/**
 * The lists never call LinkedIn inline: a Page logo leaves as the cached URL,
 * or as null while it has none, and the resolution happens in the background
 * the caller scheduled. What the tests pin is the budget side of that — one
 * Images call per URN per day at most, and a failure not retried per load.
 */
describe('listConnections LinkedIn logo resolution', () => {
	let db: AppDb;
	let close: () => void;
	let userId: string;

	afterEach(() => {
		vi.unstubAllGlobals();
		close();
	});

	async function seed() {
		({ db, close } = await createTestDb());
		userId = newId();
		await db.insert(users).values({
			id: userId,
			email: 'list@localhost',
			passwordHash: 'x',
			timezone: 'UTC',
			createdAt: new Date(),
			updatedAt: new Date()
		});
	}

	async function addLinkedinRow(avatarUrl: string | null, token = 'org-tok') {
		const id = newId();
		await db.insert(connections).values({
			id,
			userId,
			platform: 'linkedin',
			displayName: 'Page One',
			handle: 'page-one',
			avatarUrl,
			metaJson: JSON.stringify({ organizationUrn: 'urn:li:organization:111' }),
			credentialsEncrypted: await encryptJson({ accessToken: token }, TEST_ENV.APP_ENCRYPTION_KEY),
			status: 'active',
			createdAt: new Date(),
			updatedAt: new Date()
		});
		return id;
	}

	async function seedCache(entries: Record<string, unknown>) {
		await db.insert(appSettings).values({
			key: 'linkedin_logo_cache',
			value: JSON.stringify(entries),
			updatedAt: new Date()
		});
	}

	/** Collects the background tasks so a test can await them deterministically. */
	function taskCollector() {
		const tasks: Promise<unknown>[] = [];
		return { tasks, schedule: (task: Promise<unknown>) => void tasks.push(task) };
	}

	it('serves a cached logo URL without calling LinkedIn', async () => {
		await seed();
		await addLinkedinRow('urn:li:digitalmediaAsset:D560Blogo');
		await seedCache({
			'urn:li:digitalmediaAsset:D560Blogo': {
				url: 'https://media.licdn.com/dms/image/logo',
				urlExpiresAt: Date.now() + LOGO_URL_TTL_MS
			}
		});
		const fetchStub = vi.fn(async () => {
			throw new Error('must not fetch');
		});
		vi.stubGlobal('fetch', fetchStub);
		const { tasks, schedule } = taskCollector();
		const result = await listConnections(db, TEST_ENV, userId, { schedule });
		expect(result.connections[0].avatarUrl).toBe('https://media.licdn.com/dms/image/logo');
		expect(fetchStub).not.toHaveBeenCalled();
		expect(tasks).toHaveLength(0);
	});

	it('ships a cache miss as null and resolves it in the background', async () => {
		await seed();
		await addLinkedinRow('urn:li:digitalmediaAsset:D560Blogo');
		vi.stubGlobal(
			'fetch',
			vi.fn(async () =>
				Response.json({
					results: {
						'urn:li:image:D560Blogo': { downloadUrl: 'https://media.licdn.com/dms/image/logo' }
					}
				})
			)
		);
		const { tasks, schedule } = taskCollector();
		const first = await listConnections(db, TEST_ENV, userId, { schedule });
		// The raw URN never ships, and the list never waits on the call.
		expect(first.connections[0].avatarUrl).toBeNull();
		expect(tasks).toHaveLength(1);
		await Promise.all(tasks);
		const second = await listConnections(db, TEST_ENV, userId, { schedule });
		expect(second.connections[0].avatarUrl).toBe('https://media.licdn.com/dms/image/logo');
		// The resolution landed in the cache: the next load spent nothing.
		expect(tasks).toHaveLength(1);
	});

	it('never ships a raw URN when resolution fails', async () => {
		await seed();
		await addLinkedinRow('urn:li:digitalmediaAsset:D560Blogo');
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => {
				throw new Error('network down');
			})
		);
		const { tasks, schedule } = taskCollector();
		const result = await listConnections(db, TEST_ENV, userId, { schedule });
		expect(result.connections[0].avatarUrl).toBeNull();
		await Promise.all(tasks);
	});

	it('resolves the logo on the first load after a reconnect ends the backoff', async () => {
		await seed();
		const urn = 'urn:li:digitalmediaAsset:D560Blogo';
		await addLinkedinRow(urn, 'dead-tok');
		vi.stubGlobal(
			'fetch',
			vi.fn(async (_url: string, init: RequestInit) =>
				new Headers(init.headers).get('authorization') === 'Bearer live-tok'
					? Response.json({
							results: {
								'urn:li:image:D560Blogo': { downloadUrl: 'https://media.licdn.com/dms/image/logo' }
							}
						})
					: new Response('expired', { status: 401 })
			)
		);
		const { tasks, schedule } = taskCollector();
		await listConnections(db, TEST_ENV, userId, { schedule });
		await Promise.all(tasks);

		// The profile lookup soft-failed, so the reconnect carries no logo URN
		// and the stored one is what the backoff has to be lifted for.
		await upsertLinkedinOrgConnection({
			db,
			userId,
			clientId: 'id',
			clientSecret: 'secret',
			encryptionKey: TEST_ENV.APP_ENCRYPTION_KEY,
			token: { accessToken: 'live-tok' },
			organization: {
				id: '111',
				authorUrn: 'urn:li:organization:111',
				name: 'Page One',
				vanityName: 'page-one',
				nameFetched: false
			}
		});
		await listConnections(db, TEST_ENV, userId, { schedule });
		await Promise.all(tasks);
		const result = await listConnections(db, TEST_ENV, userId, { schedule });
		expect(result.connections).toHaveLength(1);
		expect(result.connections[0].avatarUrl).toBe('https://media.licdn.com/dms/image/logo');
	});

	it('backs off after a failure instead of retrying per load', async () => {
		await seed();
		await addLinkedinRow('urn:li:digitalmediaAsset:D560Blogo');
		const fetchStub = vi.fn(async () => {
			throw new Error('network down');
		});
		vi.stubGlobal('fetch', fetchStub);
		const first = taskCollector();
		await listConnections(db, TEST_ENV, userId, { schedule: first.schedule });
		await Promise.all(first.tasks);
		expect(fetchStub).toHaveBeenCalledTimes(1);
		// The failure is recorded, so the next load spends no call on it.
		const second = taskCollector();
		const result = await listConnections(db, TEST_ENV, userId, { schedule: second.schedule });
		expect(result.connections[0].avatarUrl).toBeNull();
		expect(second.tasks).toHaveLength(0);
		expect(fetchStub).toHaveBeenCalledTimes(1);
	});

	it('retries a failure once the backoff has passed', async () => {
		await seed();
		await addLinkedinRow('urn:li:digitalmediaAsset:D560Blogo');
		await seedCache({
			'urn:li:digitalmediaAsset:D560Blogo': {
				failedAt: Date.now() - LOGO_FAILURE_BACKOFF_MS - 1
			}
		});
		vi.stubGlobal(
			'fetch',
			vi.fn(async () =>
				Response.json({
					results: {
						'urn:li:image:D560Blogo': { downloadUrl: 'https://media.licdn.com/dms/image/logo' }
					}
				})
			)
		);
		const { tasks, schedule } = taskCollector();
		await listConnections(db, TEST_ENV, userId, { schedule });
		expect(tasks).toHaveLength(1);
		await Promise.all(tasks);
		const after = await listConnections(db, TEST_ENV, userId, { schedule });
		expect(after.connections[0].avatarUrl).toBe('https://media.licdn.com/dms/image/logo');
	});

	it('treats an expired cached URL as a miss', async () => {
		await seed();
		await addLinkedinRow('urn:li:digitalmediaAsset:D560Blogo');
		await seedCache({
			'urn:li:digitalmediaAsset:D560Blogo': {
				url: 'https://media.licdn.com/dms/image/stale',
				urlExpiresAt: Date.now() - 1
			}
		});
		vi.stubGlobal(
			'fetch',
			vi.fn(async () =>
				Response.json({
					results: {
						'urn:li:image:D560Blogo': { downloadUrl: 'https://media.licdn.com/dms/image/fresh' }
					}
				})
			)
		);
		const { tasks, schedule } = taskCollector();
		const result = await listConnections(db, TEST_ENV, userId, { schedule });
		// The stale URL is not served; the fresh one lands in the cache.
		expect(result.connections[0].avatarUrl).toBeNull();
		expect(tasks).toHaveLength(1);
		await Promise.all(tasks);
		const after = await listConnections(db, TEST_ENV, userId, { schedule });
		expect(after.connections[0].avatarUrl).toBe('https://media.licdn.com/dms/image/fresh');
	});

	it('resolves rows sharing a token in one batched call', async () => {
		await seed();
		const idA = await addLinkedinRow('urn:li:digitalmediaAsset:Aaa');
		const idB = await addLinkedinRow('urn:li:digitalmediaAsset:BBB');
		const fetchStub = vi.fn(async (_input: unknown) =>
			Response.json({
				results: {
					'urn:li:image:Aaa': { downloadUrl: 'https://media.licdn.com/dms/image/a' },
					'urn:li:image:BBB': { downloadUrl: 'https://media.licdn.com/dms/image/b' }
				}
			})
		);
		vi.stubGlobal('fetch', fetchStub);
		const { tasks, schedule } = taskCollector();
		await listConnections(db, TEST_ENV, userId, { schedule });
		await Promise.all(tasks);
		// Both rows carry the same token, so one batched Images call covers them.
		expect(fetchStub).toHaveBeenCalledTimes(1);
		const requested = String(fetchStub.mock.calls[0]?.[0]);
		expect(requested).toContain('urn%3Ali%3Aimage%3AAaa');
		expect(requested).toContain('urn%3Ali%3Aimage%3ABBB');
		const result = await listConnections(db, TEST_ENV, userId, { schedule });
		const byId = new Map(result.connections.map((c) => [c.id, c.avatarUrl]));
		expect(byId.get(idA)).toBe('https://media.licdn.com/dms/image/a');
		expect(byId.get(idB)).toBe('https://media.licdn.com/dms/image/b');
		expect(fetchStub).toHaveBeenCalledTimes(1);
	});

	it('keeps a same-round success when another token fails on the same URN', async () => {
		await seed();
		// Two rows share one logo but not one token: a stale row and a fresh
		// connect of the same Page can leave exactly this pair behind.
		const urn = 'urn:li:digitalmediaAsset:Shared';
		await addLinkedinRow(urn, 'live-tok');
		await addLinkedinRow(urn, 'dead-tok');
		vi.stubGlobal(
			'fetch',
			vi.fn(async (_input: unknown, init?: RequestInit) => {
				// providerFetch hands the stub a real Headers object, so read the
				// bearer token through .get rather than a plain property access.
				const headers = init?.headers;
				const auth =
					headers instanceof Headers
						? headers.get('Authorization')
						: (headers as Record<string, string> | undefined)?.Authorization;
				if ((auth ?? '').includes('dead-tok')) {
					throw new Error('token revoked');
				}
				return Response.json({
					results: {
						'urn:li:image:Shared': { downloadUrl: 'https://media.licdn.com/dms/image/shared' }
					}
				});
			})
		);
		const { tasks, schedule } = taskCollector();
		await listConnections(db, TEST_ENV, userId, { schedule });
		await Promise.all(tasks);
		// The dead token's failure must not back off the URN the live token
		// resolved in the same round.
		const after = await listConnections(db, TEST_ENV, userId, { schedule });
		expect(after.connections.map((c) => c.avatarUrl)).toEqual([
			'https://media.licdn.com/dms/image/shared',
			'https://media.licdn.com/dms/image/shared'
		]);
		expect(tasks).toHaveLength(1);
	});

	it('keeps the live resolution when the sibling blob cannot decrypt', async () => {
		await seed();
		// Same guard as the dead-token case, but the failure arrives through the
		// undecryptable-blob path instead of a refused fetch: the row never
		// reaches the Images call, yet its URN still lands in `failed`.
		const urn = 'urn:li:digitalmediaAsset:Shared';
		await addLinkedinRow(urn, 'live-tok');
		const brokenId = await addLinkedinRow(urn, 'dead-tok');
		await db
			.update(connections)
			.set({ credentialsEncrypted: 'not-json' })
			.where(eq(connections.id, brokenId));
		const fetchStub = vi.fn(async () =>
			Response.json({
				results: {
					'urn:li:image:Shared': { downloadUrl: 'https://media.licdn.com/dms/image/shared' }
				}
			})
		);
		vi.stubGlobal('fetch', fetchStub);
		const { tasks, schedule } = taskCollector();
		await listConnections(db, TEST_ENV, userId, { schedule });
		await Promise.all(tasks);
		const after = await listConnections(db, TEST_ENV, userId, { schedule });
		expect(after.connections.map((c) => c.avatarUrl)).toEqual([
			'https://media.licdn.com/dms/image/shared',
			'https://media.licdn.com/dms/image/shared'
		]);
		// Only the live row spends an Images call; the broken row never fetches.
		expect(fetchStub).toHaveBeenCalledTimes(1);
		expect(tasks).toHaveLength(1);
	});

	it('ships a miss as null and stays silent when the caller supplies no scheduler', async () => {
		await seed();
		await addLinkedinRow('urn:li:digitalmediaAsset:NoSched');
		const fetchStub = vi.fn(async () => {
			throw new Error('must not fetch');
		});
		vi.stubGlobal('fetch', fetchStub);
		const result = await listConnections(db, TEST_ENV, userId);
		expect(result.connections[0].avatarUrl).toBeNull();
		expect(fetchStub).not.toHaveBeenCalled();
	});

	it('passes a non-URN avatar through untouched without fetching', async () => {
		await seed();
		await addLinkedinRow('https://media.example.com/facebook.png');
		const fetchStub = vi.fn(async () => {
			throw new Error('must not fetch');
		});
		vi.stubGlobal('fetch', fetchStub);
		const { tasks, schedule } = taskCollector();
		const result = await listConnections(db, TEST_ENV, userId, { schedule });
		expect(result.connections[0].avatarUrl).toBe('https://media.example.com/facebook.png');
		expect(fetchStub).not.toHaveBeenCalled();
		expect(tasks).toHaveLength(0);
	});
});
