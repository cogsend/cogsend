import type { RequestHandler } from './$types';
import { and, eq } from 'drizzle-orm';
import { decryptJson } from '#lib/server/crypto.js';
import { first } from '#lib/server/db/client.js';
import { oauthPending } from '#lib/server/db/schema.js';
import { fail, handleError, ok } from '#lib/server/http.js';
import type { FacebookPageOption } from '#lib/server/providers/index.js';
import { requireSession } from '#lib/server/require.js';
import { upsertFacebookPageConnection } from '#lib/server/facebook-pages.js';

export const GET: RequestHandler = async ({ url, locals }) => {
	try {
		const user = requireSession(locals.user, locals.authMethod);
		const pendingId = url.searchParams.get('pending')?.trim();
		if (!pendingId) return fail('Missing pending selection id', 400);
		const pending = await first(
			locals.db
				.select()
				.from(oauthPending)
				.where(
					and(
						eq(oauthPending.id, pendingId),
						eq(oauthPending.userId, user.id),
						eq(oauthPending.instanceUrl, 'facebook_pages')
					)
				)
		);
		if (!pending || pending.expiresAt < new Date()) {
			if (pending) await locals.db.delete(oauthPending).where(eq(oauthPending.id, pending.id));
			return fail('Page selection expired — connect Facebook again', 410);
		}
		const pages = await decryptJson<FacebookPageOption[]>(
			pending.clientSecretEnc,
			locals.env.APP_ENCRYPTION_KEY
		);
		return ok({
			pages: pages.map((p) => ({
				id: p.id,
				name: p.name,
				username: p.username ?? null,
				avatarUrl: p.avatarUrl ?? null
			}))
		});
	} catch (err) {
		return handleError(err);
	}
};

export const POST: RequestHandler = async ({ request, locals }) => {
	try {
		const user = requireSession(locals.user, locals.authMethod);
		const body = (await request.json().catch(() => null)) as {
			pendingId?: unknown;
			pageIds?: unknown;
		} | null;
		const pendingId = typeof body?.pendingId === 'string' ? body.pendingId.trim() : '';
		const pageIds = Array.isArray(body?.pageIds)
			? body.pageIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
			: [];
		if (!pendingId) return fail('Missing pending selection id', 400);
		if (pageIds.length === 0) return fail('Select at least one Facebook Page', 400);

		const pending = await first(
			locals.db
				.select()
				.from(oauthPending)
				.where(
					and(
						eq(oauthPending.id, pendingId),
						eq(oauthPending.userId, user.id),
						eq(oauthPending.instanceUrl, 'facebook_pages')
					)
				)
		);
		if (!pending || pending.expiresAt < new Date()) {
			if (pending) await locals.db.delete(oauthPending).where(eq(oauthPending.id, pending.id));
			return fail('Page selection expired — connect Facebook again', 410);
		}

		const pages = await decryptJson<FacebookPageOption[]>(
			pending.clientSecretEnc,
			locals.env.APP_ENCRYPTION_KEY
		);
		const wanted = new Set(pageIds);
		const chosen = pages.filter((p) => wanted.has(p.id));
		if (chosen.length === 0) return fail('Selected Page not found', 400);

		for (const page of chosen) {
			await upsertFacebookPageConnection({
				db: locals.db,
				userId: user.id,
				clientId: pending.clientId,
				encryptionKey: locals.env.APP_ENCRYPTION_KEY,
				page
			});
		}

		await locals.db.delete(oauthPending).where(eq(oauthPending.id, pending.id));
		return ok({ connected: chosen.length });
	} catch (err) {
		return handleError(err);
	}
};
