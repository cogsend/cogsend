import type { RequestHandler } from './$types';
import { randomHex } from '#lib/domain/bytes.js';
import { OAUTH_PENDING_TTL_MS } from '#lib/domain/oauth-pending.js';
import { encryptSecret } from '#lib/server/crypto.js';
import { oauthPending } from '#lib/server/db/schema.js';
import { fail, handleError, ok } from '#lib/server/http.js';
import {
	resolveOptionalSecretValues,
	resolvePlatformCredentials
} from '#lib/server/platform-credentials.js';
import { platformNotConfigured } from '#lib/server/platform-setup.js';
import {
	LINKEDIN_ORG_CALLBACK_PATH,
	LINKEDIN_ORG_SCOPES,
	linkedinAuthorizeUrl
} from '#lib/server/providers/index.js';
import { SESSION_COOKIE } from '#lib/server/auth.js';
import { bindOAuthState } from '#lib/server/oauth-state.js';
import { requireSession } from '#lib/server/require.js';

const PAGE_SECRET_NAMES = ['LINKEDIN_PAGE_CLIENT_ID', 'LINKEDIN_PAGE_CLIENT_SECRET'] as const;

export const POST: RequestHandler = async ({ request, locals, cookies }) => {
	try {
		const user = requireSession(locals.user, locals.authMethod);
		const body = (await request.json().catch(() => null)) as { target?: unknown } | null;
		const organization = body?.target === 'organization';
		const state = randomHex(16);
		const sessionId = cookies.get(SESSION_COOKIE) ?? `machine:${user.id}`;
		const bound = await bindOAuthState({
			secret: locals.env.AUTH_SECRET,
			pendingId: state,
			sessionId
		});
		if (organization) {
			// The Community Management API must be alone on its app, so the org
			// flow authorizes against a second app's pair, never the member's.
			const org = await resolveOptionalSecretValues(
				locals.db,
				locals.env,
				'linkedin',
				PAGE_SECRET_NAMES
			);
			if (!org)
				return fail(
					'LinkedIn Page posting needs the Community Management app: add its client id and secret under the LinkedIn app credentials',
					409,
					{
						code: 'platform_not_configured',
						platform: 'linkedin',
						secrets: [...PAGE_SECRET_NAMES]
					}
				);
			await locals.db.insert(oauthPending).values({
				id: state,
				userId: user.id,
				instanceUrl: 'linkedin_org',
				clientId: org.LINKEDIN_PAGE_CLIENT_ID,
				clientSecretEnc: await encryptSecret(
					org.LINKEDIN_PAGE_CLIENT_SECRET,
					locals.env.APP_ENCRYPTION_KEY
				),
				expiresAt: new Date(Date.now() + OAUTH_PENDING_TTL_MS),
				createdAt: new Date()
			});
			return ok({
				authorizeUrl: linkedinAuthorizeUrl(
					org.LINKEDIN_PAGE_CLIENT_ID,
					locals.env.APP_URL,
					bound,
					[...LINKEDIN_ORG_SCOPES],
					LINKEDIN_ORG_CALLBACK_PATH
				)
			});
		}
		const credentials = await resolvePlatformCredentials(locals.db, locals.env, 'linkedin');
		const clientId = credentials?.values.LINKEDIN_CLIENT_ID;
		const clientSecret = credentials?.values.LINKEDIN_CLIENT_SECRET;
		if (!clientId || !clientSecret) return platformNotConfigured('linkedin');
		await locals.db.insert(oauthPending).values({
			id: state,
			userId: user.id,
			instanceUrl: 'linkedin',
			clientId,
			clientSecretEnc: await encryptSecret(clientSecret, locals.env.APP_ENCRYPTION_KEY),
			expiresAt: new Date(Date.now() + OAUTH_PENDING_TTL_MS),
			createdAt: new Date()
		});
		return ok({
			authorizeUrl: linkedinAuthorizeUrl(clientId, locals.env.APP_URL, bound)
		});
	} catch (err) {
		return handleError(err);
	}
};
