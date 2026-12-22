import { platformName } from '#lib/domain/platforms.js';

/**
 * The platforms whose client credentials belong to whoever runs the
 * deployment: LinkedIn issues them to an app owner, Meta to a Threads or an
 * Instagram app, X to a developer project. Only that person can create them, so a deployment
 * without them cannot connect the account at all.
 *
 * Mastodon is absent on purpose — it registers its app on the instance itself —
 * Bluesky takes an app password, and Telegram takes a BotFather token, so all
 * three are self-serve.
 */
export type OAuthPlatformId = 'linkedin' | 'threads' | 'instagram' | 'facebook' | 'youtube' | 'x';

export type PlatformSetup = {
	/** Worker secrets the connect route requires: it answers "not enabled"
	 * while any of them is missing. */
	secrets: readonly string[];
	/** Secrets the route reads only when present, with a working fallback. */
	optionalSecrets?: readonly string[];
	/** Callback path to register with the provider; the origin is the deployment's. */
	callbackPath: string;
	/** Further redirect URIs the deployment must register, each with the name the
	 *  setup text gives the app it belongs to and the console wording of the
	 *  redirect field that app's URI goes in. LinkedIn's company-page flow runs
	 *  on a second app whose callback path differs, so registering only
	 *  `callbackPath` on that app guarantees a redirect mismatch. */
	additionalCallbacks?: readonly { path: string; label: string; redirectField: string }[];
	/** Where the app is created, linked from the dialog so nobody has to guess
	 * which of a provider's several consoles is the right one. */
	consoleUrl: string;
	/** That console's name, for the link's label. */
	consoleName: string;
	/** What the console insists on before it issues credentials: a product, a
	 * use case, an app type. The step people skip, and then wonder why the
	 * client id is missing. */
	consoleRequirement: string;
	/** A further paragraph for the console step, rendered below the member
	 *  redirect URI (the Page app's rule belongs beside the Page app's URI) and
	 *  carried into the agent prompt. LinkedIn uses it for the rule that the
	 *  Community Management API must be alone on its app. */
	extraRequirement?: string;
	/** Step 2's requirement for the target='organization' agent prompt, when
	 *  the second app's product set differs: LinkedIn's Page app carries only
	 *  the Community Management API, so its prompt must not name the member
	 *  products the profile app adds. */
	orgConsoleRequirement?: string;
	/** The console field that takes the redirect URI, named the way the page
	 * names it — providers word this differently and the URI is compared
	 * character by character. */
	redirectField: string;
	/** This platform's section of the setup guide in docs/oauth-apps.md. */
	docsAnchor: string;
	/** What the provider charges or requires beyond setup. */
	note?: string;
};

/**
 * The callback the LinkedIn company-page flow lands on. It belongs to a second
 * app (the one whose only product is the Community Management API), so the
 * operator registers it beside the member callback. The provider imports this
 * constant to build the org authorize URL, so the registered URI and the one
 * the flow requests can never drift.
 */
export const LINKEDIN_ORG_CALLBACK_PATH = '/api/connections/linkedin/org/callback';

export const PLATFORM_SETUP: Record<OAuthPlatformId, PlatformSetup> = {
	linkedin: {
		secrets: ['LINKEDIN_CLIENT_ID', 'LINKEDIN_CLIENT_SECRET'],
		optionalSecrets: ['LINKEDIN_PAGE_CLIENT_ID', 'LINKEDIN_PAGE_CLIENT_SECRET'],
		callbackPath: '/api/connections/linkedin/callback',
		// The company-page app authorizes on its own callback, so the operator
		// registers it beside the member callback. The provider imports this same
		// constant to build the org authorize URL, so the two cannot drift.
		additionalCallbacks: [
			{
				path: LINKEDIN_ORG_CALLBACK_PATH,
				label: 'the LinkedIn Page app',
				redirectField: 'the Auth tab → Authorized redirect URLs for your LinkedIn Page app'
			}
		],
		consoleUrl: 'https://www.linkedin.com/developers/apps',
		consoleName: 'LinkedIn Developer Portal',
		consoleRequirement:
			'Create the app, then add the Share on LinkedIn and Sign In with LinkedIn using OpenID Connect products: the first allows posting, the second returns the profile the account list shows.',
		extraRequirement:
			'LinkedIn Page posting needs an app with only the Community Management API product. LinkedIn requires that product to be alone in its own app.',
		orgConsoleRequirement:
			'Create the app, then add only the Community Management API product: LinkedIn requires that product to be alone in its own app, so it cannot share one with the profile app.',
		redirectField: 'the Auth tab → Authorized redirect URLs for your app',
		docsAnchor: 'linkedin',
		note: 'LinkedIn Page posting runs on the second app: LINKEDIN_PAGE_CLIENT_ID and LINKEDIN_PAGE_CLIENT_SECRET come from an app whose only product is the Community Management API.'
	},
	threads: {
		secrets: ['THREADS_APP_ID', 'THREADS_APP_SECRET'],
		callbackPath: '/api/connections/threads/callback',
		consoleUrl: 'https://developers.facebook.com/apps/',
		consoleName: 'Meta for Developers',
		consoleRequirement:
			'Create the app with the Access the Threads API use case, and while it is still in development add the account you connect as a Threads tester and accept the invite.',
		redirectField: 'the Threads use case → Redirect Callback URLs',
		docsAnchor: 'threads'
	},
	instagram: {
		secrets: ['INSTAGRAM_APP_ID', 'INSTAGRAM_APP_SECRET'],
		callbackPath: '/api/connections/instagram/callback',
		consoleUrl: 'https://developers.facebook.com/apps/',
		consoleName: 'Meta for Developers',
		consoleRequirement:
			'Create the app with the Manage messaging & content on Instagram use case (or add it to an existing app), add the instagram_business_basic and instagram_business_content_publish permissions, and while it is still in development add the account you connect as an Instagram tester and accept the invite. The Instagram app ID and secret under API setup with Instagram login are the ones to use, not the Meta app’s own.',
		redirectField:
			'the Instagram use case → API setup with Instagram login → Set up Instagram business login → Redirect URL',
		docsAnchor: 'instagram',
		note: 'Only Business and Creator accounts can post through the API.'
	},
	facebook: {
		secrets: ['FACEBOOK_APP_ID', 'FACEBOOK_APP_SECRET'],
		// Apps with Facebook Login for Business only grant the permissions of the
		// configuration named here; without it the dialog silently drops the
		// requested scopes and issues a basic-profile token.
		optionalSecrets: ['FACEBOOK_LOGIN_CONFIG_ID'],
		callbackPath: '/api/connections/facebook/callback',
		consoleUrl: 'https://developers.facebook.com/apps/',
		consoleName: 'Meta for Developers',
		consoleRequirement:
			'Create an app with the Manage everything on your Page use case (or add Facebook Login for Business), add the business_management, pages_show_list, pages_read_engagement and pages_manage_posts permissions, and add the redirect URI under Valid OAuth Redirect URIs. A Facebook Login for Business app also needs a configuration holding those permissions, whose id you set as FACEBOOK_LOGIN_CONFIG_ID; a classic Login app does not.',
		redirectField: 'Facebook Login → Settings → Valid OAuth Redirect URIs',
		docsAnchor: 'facebook',
		note: 'Connects a Facebook Page you manage (personal profiles cannot post through the API).'
	},
	youtube: {
		secrets: ['YOUTUBE_CLIENT_ID', 'YOUTUBE_CLIENT_SECRET'],
		callbackPath: '/api/connections/youtube/callback',
		consoleUrl: 'https://console.cloud.google.com/apis/credentials',
		consoleName: 'Google Cloud Console',
		consoleRequirement:
			'Enable the YouTube Data API v3, configure the OAuth consent screen (add yourself as a test user while in testing), then create an OAuth client ID of type Web application.',
		redirectField: 'Authorized redirect URIs',
		docsAnchor: 'youtube',
		note: 'Video only — vertical videos up to 3 minutes are published as Shorts.'
	},
	x: {
		// PKCE alone completes the exchange, so the secret is read (as HTTP
		// Basic auth) only for a confidential "Web App" client.
		secrets: ['X_CLIENT_ID'],
		optionalSecrets: ['X_CLIENT_SECRET'],
		callbackPath: '/api/connections/x/callback',
		consoleUrl: 'https://developer.x.com/en/portal/dashboard',
		consoleName: 'X Developer Portal',
		consoleRequirement:
			'Create a Project and an App, then set up User authentication with OAuth 2.0 and the app type Web App.',
		redirectField: 'User authentication settings → Callback URI / Redirect URL',
		docsAnchor: 'x',
		note: 'Posting uses pay-per-use API credits. X_CLIENT_SECRET is only needed for a confidential Web App client.'
	}
};

export type PlatformConfigured = Record<OAuthPlatformId, boolean>;

const SETUP_GUIDE_BASE = 'https://github.com/cogsend/cogsend/blob/main/docs/oauth-apps.md';

/** Setup guide for the platforms above, in the repository's docs. */
export const SETUP_GUIDE_URL = `${SETUP_GUIDE_BASE}#oauth-app-setup`;

/** That platform's own section of the guide: what the dialog links to, so a
 *  reader lands on its steps instead of the whole page. */
export function setupGuideUrl(id: OAuthPlatformId): string {
	return `${SETUP_GUIDE_BASE}#${PLATFORM_SETUP[id].docsAnchor}`;
}

export function isOAuthPlatform(id: string): id is OAuthPlatformId {
	return Object.hasOwn(PLATFORM_SETUP, id);
}

export function setupFor(id: string): PlatformSetup | null {
	return isOAuthPlatform(id) ? PLATFORM_SETUP[id] : null;
}

/**
 * True when the platform exists but this deployment cannot connect it yet.
 * `configured` reports presence, not validity: a wrong id still counts as
 * configured, and the provider rejects it during the connect attempt.
 */
export function needsSetup(id: string, configured: PlatformConfigured): boolean {
	return isOAuthPlatform(id) && !configured[id];
}

/** Every secret name the platform reads: the required ones, plus the optional
 *  ones the dialog still offers. */
export function platformSecretNames(id: OAuthPlatformId): readonly string[] {
	const { secrets, optionalSecrets = [] } = PLATFORM_SETUP[id];
	return [...secrets, ...optionalSecrets];
}

/** What a form field for the secret is called, in the provider console's own
 *  words: `X_CLIENT_SECRET` is "Client secret", `THREADS_APP_ID` is "App ID".
 *  The LinkedIn tabs carry the profile/Page context, so the Page app's names
 *  drop the "page" segment and read like every other platform's fields. */
export function secretLabel(name: string): string {
	const words = name.split('_').slice(1).join(' ').toLowerCase();
	const label = words.replace(/^(?:org|page) /, '').replace(/\bid\b/, 'ID');
	return label.charAt(0).toUpperCase() + label.slice(1);
}

/** Every secret name any platform reads. The accounts API reports presence for
 *  these; a test keeps the list it sends in step with this one. */
export const PLATFORM_SECRET_NAMES: readonly string[] = (
	Object.keys(PLATFORM_SETUP) as OAuthPlatformId[]
).flatMap((id) => platformSecretNames(id));

/**
 * What this deployment is missing for the platform, in the order the platform
 * lists it. A fresh deployment gets the whole set; a half-configured one gets
 * only the missing half, which is the case that used to read "no credentials"
 * while one credential was already uploaded.
 */
export function missingSecrets(
	id: OAuthPlatformId,
	present: Record<string, boolean>
): readonly string[] {
	return platformSecretNames(id).filter((name) => !present[name]);
}

/** The required secrets all present. Derived from the same presence map the
 *  dialog reads, so a "Needs setup" chip and the missing-secret list cannot
 *  disagree about a platform. */
export function platformConfigured(id: OAuthPlatformId, present: Record<string, boolean>): boolean {
	return PLATFORM_SETUP[id].secrets.every((name) => present[name] === true);
}

/** A LinkedIn dialog tab whose own app pair is fully present, from either
 *  source (Worker secrets or the stored blob). The tab can connect straight
 *  away once its pair is set, and a Page-row reconnect checks the Page pair
 *  rather than the member one, because an instance that only posts to company
 *  pages never sets the member pair. */
export function linkedinTabConfigured(
	tab: 'profile' | 'page',
	present: Record<string, boolean>
): boolean {
	const { secrets, optionalSecrets = [] } = PLATFORM_SETUP.linkedin;
	const names = tab === 'page' ? optionalSecrets : secrets;
	return names.length > 0 && names.every((name) => present[name] === true);
}

/** The command for exactly these secret names, in the order given. The dialog
 *  builds it from the selected tab's missing names: LinkedIn has two apps, and
 *  one combined command would name a pair the open tab does not collect. */
export function secretsPutCommandFor(names: readonly string[]): string {
	return `npm run secrets:put ${names.join(' ')}`;
}

/** Must equal what the connect route sends the provider, so it takes the
 * deployment's APP_URL rather than the browser's current origin. */
export function callbackUri(id: OAuthPlatformId, appUrl: string): string {
	return `${appUrl.replace(/\/+$/, '')}${PLATFORM_SETUP[id].callbackPath}`;
}

/**
 * Self-serve platforms first, then the ones that may need server setup — the
 * order the accounts empty state lists them in.
 */
const CONNECT_ORDER = [
	'bluesky',
	'mastodon',
	'telegram',
	'linkedin',
	'threads',
	'instagram',
	'facebook',
	'youtube',
	'x'
] as const;

/** "Bluesky", "Bluesky or Mastodon", "Bluesky, Mastodon, or LinkedIn". */
export function joinPlatformNames(names: readonly string[]): string {
	if (names.length <= 1) return names[0] ?? '';
	if (names.length === 2) return `${names[0]} or ${names[1]}`;
	return `${names.slice(0, -1).join(', ')}, or ${names[names.length - 1]}`;
}

export function connectableNames(configured: PlatformConfigured): string[] {
	return CONNECT_ORDER.filter((id) => !needsSetup(id, configured)).map((id) => platformName(id));
}

/** Promises only what the visitor can actually do from here. */
export function emptyStateSentence(configured: PlatformConfigured): string {
	const names = connectableNames(configured);
	if (!names.length) return 'No accounts yet.';
	return `No accounts yet. Connect ${joinPlatformNames(names)} to start posting.`;
}
