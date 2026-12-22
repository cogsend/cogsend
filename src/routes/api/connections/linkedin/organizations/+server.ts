import type { RequestHandler } from './$types';
import { and, eq } from 'drizzle-orm';
import { decryptJson } from '#lib/server/crypto.js';
import { first } from '#lib/server/db/client.js';
import { oauthPending } from '#lib/server/db/schema.js';
import {
	upsertLinkedinOrgConnection,
	type LinkedinOrgPickBlob
} from '#lib/server/linkedin-orgs.js';
import { linkedinResolveLogoUrls } from '#lib/server/providers/linkedin.js';
import { fail, handleError, ok } from '#lib/server/http.js';
import { requireSession } from '#lib/server/require.js';

/**
 * The company-page picker's backing route, shaped exactly like the Facebook
 * pages route: GET lists the administered pages parked by the callback, POST
 * connects the chosen ones and drops the pending row.
 */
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
						eq(oauthPending.instanceUrl, 'linkedin_org_pages')
					)
				)
		);
		if (!pending || pending.expiresAt < new Date()) {
			if (pending) await locals.db.delete(oauthPending).where(eq(oauthPending.id, pending.id));
			return fail('Page selection expired — connect LinkedIn again', 410);
		}
		const blob = await decryptJson<LinkedinOrgPickBlob>(
			pending.clientSecretEnc,
			locals.env.APP_ENCRYPTION_KEY
		);
		// The picker shows the page logos: stored as asset URNs, resolved here
		// with the pick's own token. No URNs means no call at all.
		const urns = blob.organizations.flatMap((o) => (o.avatarUrn ? [o.avatarUrn] : []));
		const logos = urns.length
			? await linkedinResolveLogoUrls(urns, blob.accessToken)
			: new Map<string, string>();
		return ok({
			organizations: blob.organizations.map((o) => ({
				id: o.id,
				name: o.name,
				vanityName: o.vanityName ?? null,
				avatarUrl: (o.avatarUrn && logos.get(o.avatarUrn)) || null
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
			organizationIds?: unknown;
		} | null;
		const pendingId = typeof body?.pendingId === 'string' ? body.pendingId.trim() : '';
		const organizationIds = Array.isArray(body?.organizationIds)
			? body.organizationIds.filter(
					(id): id is string => typeof id === 'string' && id.trim().length > 0
				)
			: [];
		if (!pendingId) return fail('Missing pending selection id', 400);
		if (organizationIds.length === 0) return fail('Select at least one LinkedIn Page', 400);

		const pending = await first(
			locals.db
				.select()
				.from(oauthPending)
				.where(
					and(
						eq(oauthPending.id, pendingId),
						eq(oauthPending.userId, user.id),
						eq(oauthPending.instanceUrl, 'linkedin_org_pages')
					)
				)
		);
		if (!pending || pending.expiresAt < new Date()) {
			if (pending) await locals.db.delete(oauthPending).where(eq(oauthPending.id, pending.id));
			return fail('Page selection expired — connect LinkedIn again', 410);
		}

		const blob = await decryptJson<LinkedinOrgPickBlob>(
			pending.clientSecretEnc,
			locals.env.APP_ENCRYPTION_KEY
		);
		const wanted = new Set(organizationIds);
		const chosen = blob.organizations.filter((o) => wanted.has(o.id));
		if (chosen.length === 0) return fail('Selected page not found', 400);

		for (const organization of chosen) {
			await upsertLinkedinOrgConnection({
				db: locals.db,
				userId: user.id,
				clientId: pending.clientId,
				clientSecret: blob.clientSecret,
				encryptionKey: locals.env.APP_ENCRYPTION_KEY,
				token: blob,
				organization
			});
		}

		await locals.db.delete(oauthPending).where(eq(oauthPending.id, pending.id));
		return ok({ connected: chosen.length });
	} catch (err) {
		return handleError(err);
	}
};
