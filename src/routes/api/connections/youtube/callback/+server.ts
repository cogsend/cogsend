import { decryptSecret } from '#lib/server/crypto.js';
import { createOAuthCallback } from '#lib/server/oauth-callback.js';
import { youtubeExchangeCode } from '#lib/server/providers/index.js';

export const GET = createOAuthCallback({
	platform: 'youtube',
	pendingMarker: 'youtube',
	accountIdKey: 'youtubeChannelId',
	async complete({ pending, code, env }) {
		const clientSecret = await decryptSecret(pending.clientSecretEnc, env.APP_ENCRYPTION_KEY);
		const exchanged = await youtubeExchangeCode({
			clientId: pending.clientId,
			clientSecret,
			code,
			appUrl: env.APP_URL
		});
		return {
			credentials: {
				accessToken: exchanged.accessToken,
				refreshToken: exchanged.refreshToken,
				expiresAt: exchanged.expiresAt,
				tokenType: exchanged.tokenType,
				scopes: exchanged.scopes,
				clientId: pending.clientId,
				clientSecret,
				youtubeChannelId: exchanged.channelId
			},
			displayName: exchanged.displayName,
			handle: exchanged.handle,
			avatarUrl: exchanged.avatarUrl,
			meta: {
				youtubeChannelId: exchanged.channelId,
				maxCharacters: exchanged.maxCharacters
			}
		};
	}
});
