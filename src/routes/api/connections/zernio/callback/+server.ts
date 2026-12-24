import { isRedirect, redirect } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import type { RequestHandler } from './$types';
import { ZERNIO_PENDING_MARKER, fromZernioPlatform } from '#lib/domain/zernio.js';
import { SESSION_COOKIE } from '#lib/server/auth.js';
import { accountsErrorUrl } from '#lib/server/connect-error.js';
import { decryptSecret } from '#lib/server/crypto.js';
import { first } from '#lib/server/db/client.js';
import { toAppOrigin } from '#lib/server/oauth-callback.js';
import { oauthPending } from '#lib/server/db/schema.js';
import { splitOAuthState, verifyOAuthState } from '#lib/server/oauth-state.js';
import { getConnection, listAccounts, zernioApiMessage } from '#lib/server/zernio.js';
import { upsertZernioConnection } from '#lib/server/zernio-import.js';

/**
 * Zernio lands here after its hosted flow, with `error`, `platform` and
 * `error_message` when it failed. Which accounts came in is read from the
 * connection itself: a Page or organization picker can connect several.
 * The state check mirrors createOAuthCallback: the pending row must exist,
 * be ours, be unexpired and be bound to the session that started the flow.
 */
export const GET: RequestHandler = async ({ url, locals, cookies }) => {
	const appUrl = locals.env.APP_URL.replace(/\/$/, '');
	const secret = locals.env.AUTH_SECRET;
	const state = url.searchParams.get('pending');
	const candidate = splitOAuthState(state);
	const pending = candidate
		? await first(locals.db.select().from(oauthPending).where(eq(oauthPending.id, candidate)))
		: null;
	const sessionId = cookies.get(SESSION_COOKIE) ?? (pending ? `machine:${pending.userId}` : null);
	const pendingId = await verifyOAuthState({ secret: locals.env.AUTH_SECRET, state, sessionId });
	if (
		!pending ||
		!pendingId ||
		pending.id !== pendingId ||
		pending.expiresAt < new Date() ||
		pending.instanceUrl !== ZERNIO_PENDING_MARKER
	) {
		if (pending) await locals.db.delete(oauthPending).where(eq(oauthPending.id, pending.id));
		redirect(302, `${appUrl}/accounts?error=oauth_expired`, toAppOrigin(appUrl));
	}
	await locals.db.delete(oauthPending).where(eq(oauthPending.id, pending.id));

	const failure = url.searchParams.get('error');
	if (failure) {
		const message = url.searchParams.get('error_message') || failure;
		redirect(302, await accountsErrorUrl(appUrl, secret, message), toAppOrigin(appUrl));
	}
	try {
		const apiKey = await decryptSecret(pending.clientSecretEnc, locals.env.APP_ENCRYPTION_KEY);
		const connection = await getConnection({ apiKey, connectionId: pending.clientId });
		if (connection.status !== 'connected') {
			throw new Error(connection.error?.message || 'Zernio did not finish connecting the account');
		}
		const connected = new Set(connection.accountIds);
		const accounts = (await listAccounts({ apiKey, profileId: connection.profileId })).filter((a) =>
			connected.has(a.id)
		);
		if (!accounts.length) throw new Error('Zernio did not report the connected account');
		const platform = fromZernioPlatform(accounts[0].platform);
		if (!platform) throw new Error(`CogSend cannot post to ${accounts[0].platform}`);
		for (const account of accounts) {
			await upsertZernioConnection({
				db: locals.db,
				env: locals.env,
				userId: pending.userId,
				apiKey,
				account
			});
		}
		redirect(302, `${appUrl}/accounts?connected=${platform}`, toAppOrigin(appUrl));
	} catch (e) {
		if (isRedirect(e)) throw e;
		redirect(302, await accountsErrorUrl(appUrl, secret, zernioApiMessage(e)), toAppOrigin(appUrl));
	}
};
