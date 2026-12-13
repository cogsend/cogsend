import { isRedirect, redirect } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { eq } from 'drizzle-orm';
import { randomHex } from '#lib/domain/bytes.js';
import { OAUTH_PENDING_TTL_MS } from '#lib/domain/oauth-pending.js';
import { SESSION_COOKIE } from '#lib/server/auth.js';
import { accountsErrorUrl } from '#lib/server/connect-error.js';
import { decryptSecret, encryptJson } from '#lib/server/crypto.js';
import { first } from '#lib/server/db/client.js';
import { oauthPending } from '#lib/server/db/schema.js';
import { upsertFacebookPageConnection } from '#lib/server/facebook-pages.js';
import { toAppOrigin } from '#lib/server/oauth-callback.js';
import { splitOAuthState, verifyOAuthState } from '#lib/server/oauth-state.js';
import { facebookExchangeCode } from '#lib/server/providers/index.js';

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
		pending.instanceUrl !== 'facebook'
	) {
		if (pending) await locals.db.delete(oauthPending).where(eq(oauthPending.id, pending.id));
		redirect(302, `${appUrl}/accounts?error=oauth_expired`, toAppOrigin(appUrl));
	}

	try {
		const appSecret = await decryptSecret(pending.clientSecretEnc, locals.env.APP_ENCRYPTION_KEY);
		const { pages } = await facebookExchangeCode({
			appId: pending.clientId,
			appSecret,
			code,
			appUrl: locals.env.APP_URL
		});

		await locals.db.delete(oauthPending).where(eq(oauthPending.id, pending.id));

		if (pages.length === 0) {
			redirect(
				302,
				await accountsErrorUrl(
					appUrl,
					secret,
					'No Facebook Pages found on this account — create or manage a Facebook Page first'
				),
				toAppOrigin(appUrl)
			);
		}

		if (pages.length === 1) {
			await upsertFacebookPageConnection({
				db: locals.db,
				userId: pending.userId,
				clientId: pending.clientId,
				encryptionKey: locals.env.APP_ENCRYPTION_KEY,
				page: pages[0]
			});
			redirect(302, `${appUrl}/accounts?connected=facebook`, toAppOrigin(appUrl));
		}

		// Store the Page list encrypted in oauth_pending so the operator can pick
		// one or more Pages on /accounts without Page tokens ever reaching the browser.
		const pickId = randomHex(16);
		await locals.db.insert(oauthPending).values({
			id: pickId,
			userId: pending.userId,
			instanceUrl: 'facebook_pages',
			clientId: pending.clientId,
			clientSecretEnc: await encryptJson(pages, locals.env.APP_ENCRYPTION_KEY),
			expiresAt: new Date(Date.now() + OAUTH_PENDING_TTL_MS),
			createdAt: new Date()
		});
		redirect(302, `${appUrl}/accounts?fb_pick=${encodeURIComponent(pickId)}`, toAppOrigin(appUrl));
	} catch (e) {
		if (isRedirect(e)) throw e;
		const message = e instanceof Error ? e.message : 'oauth_failed';
		redirect(302, await accountsErrorUrl(appUrl, secret, message), toAppOrigin(appUrl));
	}
};
