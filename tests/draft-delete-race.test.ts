import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { deleteDraft } from '#lib/server/api/operations.js';
import { newId, type AppDb } from '#lib/server/db/client.js';
import { connections, drafts, publishTargets, users } from '#lib/server/db/schema.js';
import { createTestDb, createTestMedia, TEST_ENV } from '#lib/server/db/test.js';

/**
 * Deleting a draft checks for a publish in flight, then deletes. A claim can
 * start between the two, and deleting under it would leave a live post with
 * no record of it here.
 */
describe('deleting a draft while a publish starts', () => {
	let db: AppDb;
	let close: () => void;
	const userId = newId();
	const connectionId = newId();

	beforeAll(async () => {
		({ db, close } = await createTestDb());
		const now = new Date();
		await db.insert(users).values({
			id: userId,
			email: 'race@localhost',
			passwordHash: 'x',
			timezone: 'UTC',
			createdAt: now,
			updatedAt: now
		});
		await db.insert(connections).values({
			id: connectionId,
			userId,
			platform: 'mastodon',
			credentialsEncrypted: 'enc',
			status: 'active',
			createdAt: now,
			updatedAt: now
		});
	});
	afterAll(() => close());

	async function draftWithTarget() {
		const now = new Date();
		const draftId = newId();
		const targetId = newId();
		await db.insert(drafts).values({
			id: draftId,
			userId,
			baseBody: 'going out',
			status: 'scheduled',
			createdAt: now,
			updatedAt: now
		});
		await db.insert(publishTargets).values({
			id: targetId,
			draftId,
			connectionId,
			status: 'scheduled',
			scheduledFor: now,
			attemptCount: 0,
			createdAt: now,
			updatedAt: now
		});
		return { draftId, targetId };
	}

	/** The database as deleteDraft sees it, with a claim landing just before its delete. */
	function claimingBeforeDelete(targetId: string): AppDb {
		return new Proxy(db, {
			get(target, prop, receiver) {
				if (prop !== 'delete') return Reflect.get(target, prop, receiver);
				return (table: typeof drafts) => ({
					where: (condition: Parameters<ReturnType<AppDb['delete']>['where']>[0]) => ({
						returning: async (columns: { id: typeof drafts.id }) => {
							await target
								.update(publishTargets)
								.set({ status: 'publishing', attemptCount: 1, updatedAt: new Date() })
								.where(eq(publishTargets.id, targetId));
							return target.delete(table).where(condition).returning(columns);
						}
					})
				});
			}
		});
	}

	it('refuses, and keeps the draft, when a claim lands between the check and the delete', async () => {
		const { draftId, targetId } = await draftWithTarget();
		const ctx = { db: claimingBeforeDelete(targetId), env: TEST_ENV, media: createTestMedia() };
		await expect(deleteDraft(ctx, userId, draftId)).rejects.toMatchObject({ status: 409 });
		expect(await db.select().from(drafts).where(eq(drafts.id, draftId))).toHaveLength(1);
	});

	it('deletes a draft nothing is sending', async () => {
		const { draftId } = await draftWithTarget();
		const ctx = { db, env: TEST_ENV, media: createTestMedia() };
		expect(await deleteDraft(ctx, userId, draftId)).toEqual({ ok: true });
		expect(await db.select().from(drafts).where(eq(drafts.id, draftId))).toHaveLength(0);
	});
});
