import { afterEach, describe, expect, it, vi } from 'vitest';
import { newId, type AppDb } from '#lib/server/db/client.js';
import { connections, users } from '#lib/server/db/schema.js';
import { createTestDb, TEST_ENV } from '#lib/server/db/test.js';
import { encryptJson } from '#lib/server/crypto.js';
import { listConnections } from '#lib/server/connection-list.js';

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

	async function addLinkedinRow(avatarUrl: string | null) {
		const id = newId();
		await db.insert(connections).values({
			id,
			userId,
			platform: 'linkedin',
			displayName: 'Mailrith',
			handle: 'mailrith',
			avatarUrl,
			metaJson: JSON.stringify({ organizationUrn: 'urn:li:organization:111' }),
			credentialsEncrypted: await encryptJson(
				{ accessToken: 'org-tok' },
				TEST_ENV.APP_ENCRYPTION_KEY
			),
			status: 'active',
			createdAt: new Date(),
			updatedAt: new Date()
		});
		return id;
	}

	it('resolves a stored logo URN to a display URL', async () => {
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
		const result = await listConnections(db, TEST_ENV, userId);
		expect(result.connections[0].avatarUrl).toBe('https://media.licdn.com/dms/image/logo');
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
		const result = await listConnections(db, TEST_ENV, userId);
		expect(result.connections[0].avatarUrl).toBeNull();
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
		const result = await listConnections(db, TEST_ENV, userId);
		// Both rows carry the same token, so one batched Images call covers them.
		expect(fetchStub).toHaveBeenCalledTimes(1);
		const requested = String(fetchStub.mock.calls[0]?.[0]);
		expect(requested).toContain('urn%3Ali%3Aimage%3AAaa');
		expect(requested).toContain('urn%3Ali%3Aimage%3ABBB');
		const byId = new Map(result.connections.map((c) => [c.id, c.avatarUrl]));
		expect(byId.get(idA)).toBe('https://media.licdn.com/dms/image/a');
		expect(byId.get(idB)).toBe('https://media.licdn.com/dms/image/b');
	});

	it('passes a non-URN avatar through untouched without fetching', async () => {
		await seed();
		await addLinkedinRow('https://media.example.com/facebook.png');
		const fetchStub = vi.fn(async () => {
			throw new Error('must not fetch');
		});
		vi.stubGlobal('fetch', fetchStub);
		const result = await listConnections(db, TEST_ENV, userId);
		expect(result.connections[0].avatarUrl).toBe('https://media.example.com/facebook.png');
		expect(fetchStub).not.toHaveBeenCalled();
	});
});
