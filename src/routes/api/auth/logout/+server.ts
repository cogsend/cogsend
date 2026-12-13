import type { RequestHandler } from './$types';
import { destroySession, getSessionUser, SESSION_COOKIE } from '#lib/server/auth.js';
import { clearMfaCookie, clearSessionCookie } from '#lib/server/cookies.js';
import { ok } from '#lib/server/http.js';
import { clearMfaChallenges, MFA_COOKIE, readChallenge } from '#lib/server/totp.js';

export const POST: RequestHandler = async ({ locals, cookies, url }) => {
	// MFA challenges must die with logout or a stolen cog_mfa cookie stays usable
	// for its full 10-minute window. The owner comes from the session, or from
	// the challenge itself when the session is already gone (expired, revoked).
	const raw = cookies.get(SESSION_COOKIE);
	const session = await getSessionUser(locals.db, locals.env, raw);
	await destroySession(locals.db, locals.env, raw);
	const userId =
		session?.user.id ??
		(await readChallenge(locals.db, locals.env, cookies.get(MFA_COOKIE)))?.userId;
	if (userId) await clearMfaChallenges(locals.db, userId);
	clearSessionCookie(cookies, locals.env, url.host);
	clearMfaCookie(cookies, locals.env, url.host);
	return ok({ ok: true });
};
