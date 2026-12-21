import { isZernioConnection } from '#lib/domain/zernio.js';
import { blueskyProvider } from './bluesky';
import { instagramProvider } from './instagram';
import { linkedinProvider } from './linkedin';
import { mastodonProvider } from './mastodon';
import { threadsProvider } from './threads';
export {
	instagramProvider,
	instagramAuthorizeUrl,
	instagramExchangeCode,
	instagramVerify,
	PERSONAL_ACCOUNT_MESSAGE
} from './instagram';
import { xProvider } from './x';
import { telegramProvider } from './telegram';
import { facebookProvider } from './facebook';
import { youtubeProvider } from './youtube';
import { zernioProviderFor } from './zernio';
import type { PlatformId, PlatformProvider } from './types';

const providers: Record<PlatformId, PlatformProvider> = {
	bluesky: blueskyProvider,
	mastodon: mastodonProvider,
	linkedin: linkedinProvider,
	threads: threadsProvider,
	instagram: instagramProvider,
	x: xProvider,
	telegram: telegramProvider,
	facebook: facebookProvider,
	youtube: youtubeProvider
};

export function getProvider(platform: PlatformId | string): PlatformProvider {
	const p = providers[platform as PlatformId];
	if (!p) throw new Error(`Unknown platform: ${platform}`);
	return p;
}

type ConnectionLike = { platform: string; metaJson?: string | null };

/** The provider a stored connection publishes through: the platform's own, or
 *  Zernio when the row carries the marker. */
export function providerFor(conn: ConnectionLike): PlatformProvider {
	if (isZernioConnection(conn.metaJson)) return zernioProviderFor(conn.platform as PlatformId);
	return getProvider(conn.platform);
}

/** Key for publishCallEstimate: Zernio costs the same whatever the platform. */
export function estimateKeyFor(conn: ConnectionLike): string {
	return isZernioConnection(conn.metaJson) ? 'zernio' : conn.platform;
}

export * from './types';
export { zernioProviderFor, buildZernioPostBody, ZERNIO_MAX_POLLS } from './zernio';
export { providerFetch, timedFetch } from './timed-fetch';
export { blueskyProvider, blueskyCreateSession } from './bluesky';
export {
	mastodonProvider,
	mastodonRegisterApp,
	mastodonAuthorizeUrl,
	mastodonVerifyCredentials,
	mastodonExchangeCode,
	sanitizeMastodonInstanceUrl
} from './mastodon';
export {
	linkedinProvider,
	linkedinAuthorizeUrl,
	linkedinExchangeCode,
	linkedinExchangeOrgCode,
	linkedinOrganizations,
	linkedinVerifyOrganization,
	LINKEDIN_ORG_SCOPES,
	LINKEDIN_ORG_CALLBACK_PATH,
	type LinkedinOrganizationOption,
	linkedinVerify,
	LINKEDIN_MAX_CHARS,
	LINKEDIN_MAX_IMAGES,
	LINKEDIN_MAX_IMAGE_BYTES
} from './linkedin';
export {
	threadsProvider,
	threadsAuthorizeUrl,
	threadsExchangeCode,
	threadsVerify,
	THREADS_MAX_CHARS
} from './threads';
export {
	xProvider,
	xAuthorizeUrl,
	xExchangeCode,
	xVerify,
	xPostUrl,
	generateCodeVerifier,
	codeChallenge,
	packXPendingSecret,
	unpackXPendingSecret,
	X_SCOPES,
	X_MAX_CHARS,
	X_MAX_IMAGES,
	X_MAX_IMAGE_BYTES
} from './x';
export {
	telegramProvider,
	telegramVerifyBotAndChat,
	telegramPostUrl,
	normalizeTelegramChatId,
	isValidTelegramBotToken,
	TELEGRAM_MAX_CHARS,
	TELEGRAM_MAX_CAPTION_CHARS
} from './telegram';
export {
	facebookProvider,
	facebookAuthorizeUrl,
	facebookExchangeCode,
	facebookVerifyPage,
	facebookPostUrl,
	facebookVideoUrl,
	FACEBOOK_SCOPES,
	type FacebookPageOption
} from './facebook';
export {
	youtubeProvider,
	youtubeAuthorizeUrl,
	youtubeExchangeCode,
	youtubeRefreshToken,
	youtubeVerify,
	youtubeVideoUrl,
	deriveYoutubeTitle,
	normalizeYoutubePrivacy,
	YOUTUBE_SCOPES,
	type YoutubePrivacy
} from './youtube';
