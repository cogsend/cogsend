import { isRedirect, redirect } from '@sveltejs/kit';
import type { RequestHandler } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import { randomHex } from '#lib/domain/bytes.js';
import { OAUTH_PENDING_TTL_MS } from '#lib/domain/oauth-pending.js';
import { SESSION_COOKIE } from '#lib/server/auth.js';
import { accountsErrorUrl } from '#lib/server/connect-error.js';
import { decryptSecret, encryptJson } from '#lib/server/crypto.js';
import { first } from '#lib/server/db/client.js';
import { oauthPending } from '#lib/server/db/schema.js';
import { upsertLinkedinOrgConnection } from '#lib/server/linkedin-orgs.js';
import { toAppOrigin } from '#lib/server/oauth-callback.js';
import { splitOAuthState, verifyOAuthState } from '#lib/server/oauth-state.js';
import { linkedinExchangeOrgCode, linkedinOrganizations } from '#lib/server/providers/index.js';

/**
 * The org app's callback. It exchanges the code, discovers the company pages
 * the member administers, and then either connects the only page or parks the
 * list encrypted in oauth_pending for the picker on /accounts — the same shape
 * the Facebook page flow uses, so page tokens never reach the browser.
 */
export const GET: RequestHandler = async ({ url, locals, cookies }) => {
	const appUrl = locals.env.APP_URL.replace(/\/$/, '');
	const secret = locals.env.AUTH_SECRET;
	const code = url.searchParams.get('code');
	const state = url.searchParams.get('state');
	const error = url.searchParams.get('error');
	// Unsigned: this arrives before the state check, so anyone can send it, and
	// /accounts must show only its own copy for it.
	if (error) {
		redirect(302, `${appUrl}/accounts?error=${encodeURIComponent(error)}`, toAppOrigin(appUrl));
	}
	if (!code || !state) {
		redirect(302, `${appUrl}/accounts?error=missing_code`, toAppOrigin(appUrl));
	}

	const candidate = splitOAuthState(state);
	const pending = candidate
		? await first(locals.db.select().from(oauthPending).where(eq(oauthPending.id, candidate)))
		: null;
	const sessionId = cookies.get(SESSION_COOKIE) ?? (pending ? `machine:${pending.userId}` : null);
	const pendingId = await verifyOAuthState({
		secret: locals.env.AUTH_SECRET,
		state,
		sessionId
	});
	if (
		!pending ||
		!pendingId ||
		pending.id !== pendingId ||
		pending.expiresAt < new Date() ||
		pending.instanceUrl !== 'linkedin_org'
	) {
		if (pending) await locals.db.delete(oauthPending).where(eq(oauthPending.id, pending.id));
		redirect(302, `${appUrl}/accounts?error=oauth_expired`, toAppOrigin(appUrl));
	}

	try {
		const clientSecret = await decryptSecret(
			pending.clientSecretEnc,
			locals.env.APP_ENCRYPTION_KEY
		);
		const token = await linkedinExchangeOrgCode({
			clientId: pending.clientId,
			clientSecret,
			code,
			appUrl: locals.env.APP_URL
		});
		// The code is spent, so the pending row has served its purpose. Delete
		// it before the ACL listing, whose failure must not leave the row to
		// linger until its TTL.
		await locals.db.delete(oauthPending).where(eq(oauthPending.id, pending.id));
		const organizations = await linkedinOrganizations(token.accessToken);

		if (organizations.length === 0) {
			redirect(
				302,
				await accountsErrorUrl(
					appUrl,
					secret,
					'No LinkedIn Pages found — CogSend posts only to pages where you hold the ADMINISTRATOR role'
				),
				toAppOrigin(appUrl)
			);
		}

		if (organizations.length === 1) {
			await upsertLinkedinOrgConnection({
				db: locals.db,
				userId: pending.userId,
				clientId: pending.clientId,
				clientSecret,
				encryptionKey: locals.env.APP_ENCRYPTION_KEY,
				token,
				organization: organizations[0]
			});
			redirect(302, `${appUrl}/accounts?connected=linkedin`, toAppOrigin(appUrl));
		}

		const pickId = randomHex(16);
		await locals.db.insert(oauthPending).values({
			id: pickId,
			userId: pending.userId,
			instanceUrl: 'linkedin_org_pages',
			clientId: pending.clientId,
			clientSecretEnc: await encryptJson(
				{ ...token, clientSecret, organizations },
				locals.env.APP_ENCRYPTION_KEY
			),
			expiresAt: new Date(Date.now() + OAUTH_PENDING_TTL_MS),
			createdAt: new Date()
		});
		redirect(302, `${appUrl}/accounts?li_pick=${encodeURIComponent(pickId)}`, toAppOrigin(appUrl));
	} catch (e) {
		if (isRedirect(e)) throw e;
		const message = e instanceof Error ? e.message : 'oauth_failed';
		redirect(302, await accountsErrorUrl(appUrl, secret, message), toAppOrigin(appUrl));
	}
};
