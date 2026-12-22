<script lang="ts">
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import { ChevronDown, Plug, Plus, X } from '@lucide/svelte';
	import { fade, fly } from 'svelte/transition';
	import ConfirmDialog from '#lib/components/ConfirmDialog.svelte';
	import CopyButton from '#lib/components/CopyButton.svelte';
	import AccountAvatar from '#lib/components/AccountAvatar.svelte';
	import SocialIcon from '#lib/components/SocialIcon.svelte';
	import { accountLabel, displayHost, platformName, platformRank } from '#lib/domain/platforms.js';
	import { humanizeError } from '#lib/domain/human-error.js';
	import {
		PLATFORM_SETUP,
		callbackUri,
		emptyStateSentence,
		isOAuthPlatform,
		linkedinTabConfigured,
		needsSetup,
		platformSecretNames,
		secretsPutCommandFor,
		secretLabel,
		setupGuideUrl,
		type OAuthPlatformId
	} from '#lib/domain/platform-setup.js';
	import { buildAgentPrompt } from '#lib/domain/agent-prompt.js';
	import { sessionExpiredIfUnauthorized } from '#lib/components/session-expired.js';
	import { dialogFocus } from '#lib/components/dialog-focus.js';
	import { ZERNIO_API_KEYS_URL } from '#lib/domain/zernio.js';
	import { zernioLink } from '#lib/domain/zernio-links.js';
	import { isPaidXSubscription } from '#lib/domain/x-limits.js';

	let { data } = $props();

	type Connection = {
		id: string;
		platform: string;
		handle: string | null;
		displayName: string | null;
		avatarUrl?: string | null;
		instanceUrl: string | null;
		status: string;
		metaJson?: {
			provider?: string;
			zernioProfileId?: string;
			maxCharacters?: number;
			xSubscription?: string;
			longPosts?: boolean;
			compactLinks?: boolean;
			organizationUrn?: string;
		} | null;
	};
	type ZernioAccount = {
		id: string;
		platform: string;
		profileId: string;
		handle: string | null;
		displayName: string | null;
		avatarUrl: string | null;
		needsReconnection: boolean;
		imported: boolean;
	};
	// Bluesky is imported, never connected from here: Zernio's hosted Bluesky
	// page cannot bring the visitor back with a usable result yet.
	const ZERNIO_PLATFORMS = [
		'x',
		'threads',
		'instagram',
		'facebook',
		'youtube',
		'linkedin'
	] as const;
	const isZernioPlatform = (p: string): p is (typeof ZERNIO_PLATFORMS)[number] =>
		(ZERNIO_PLATFORMS as readonly string[]).includes(p);
	const viaZernio = (account: Connection) => account.metaJson?.provider === 'zernio';

	/** What the long-post line says decided it: the operator, or X's report. */
	function longPostSource(account: Connection): string {
		const meta = account.metaJson ?? {};
		if (typeof meta.longPosts === 'boolean') return 'set by you';
		if (!meta.xSubscription) return 'plan not checked yet';
		if (!isPaidXSubscription(meta.xSubscription)) return 'X reports no paid plan';
		const plan = meta.xSubscription === 'PremiumPlus' ? 'Premium+' : meta.xSubscription;
		return `X reports ${plan}`;
	}

	// Same order load() applies after a refresh, so the first paint matches it.
	// svelte-ignore state_referenced_locally
	let connections = $state<Connection[]>(
		[...(data.connections ?? [])].sort(
			(a: Connection, b: Connection) => platformRank(a.platform) - platformRank(b.platform)
		)
	);
	// svelte-ignore state_referenced_locally
	let configured = $state<Record<OAuthPlatformId, boolean>>(
		data.configured ?? {
			linkedin: true,
			threads: true,
			instagram: true,
			facebook: true,
			youtube: true,
			x: true
		}
	);
	// Per-secret presence from the API. The panel names the missing half of a
	// half-configured platform instead of repeating "no credentials yet" for a
	// client id that is already uploaded.
	// svelte-ignore state_referenced_locally
	let secretPresence = $state<Record<string, boolean>>(data.secrets ?? {});
	// Per-secret presence in the Worker secrets specifically, so the dialog can
	// warn when a pair saved in the form is shadowed by env values that keep
	// winning.
	// svelte-ignore state_referenced_locally
	let envSecretPresence = $state<Record<string, boolean>>(data.envSecrets ?? {});
	// Where each platform's app credentials come from: Worker secrets, or the
	// form in the setup panel. Only the form's own can be changed from here.
	// svelte-ignore state_referenced_locally
	let credentialSources = $state<Record<OAuthPlatformId, 'env' | 'app' | null>>(
		data.sources ?? {
			linkedin: null,
			threads: null,
			instagram: null,
			facebook: null,
			youtube: null,
			x: null
		}
	);
	// svelte-ignore state_referenced_locally
	let savedClientIds = $state<Record<OAuthPlatformId, string | null>>(
		data.savedClientIds ?? {
			linkedin: null,
			threads: null,
			instagram: null,
			facebook: null,
			youtube: null,
			x: null
		}
	);
	// Whether each pair is complete in the dialog-stored blob, whichever source
	// wins: the Page tab shows its own stored state and Remove from this, not
	// from the member-based winner.
	// svelte-ignore state_referenced_locally
	let storedPairs = $state<Record<OAuthPlatformId, { required: boolean; optional: boolean }>>(
		data.storedPairs
	);
	let appForm = $state<Record<string, string>>({});
	let appFormBusy = $state(false);
	let appFormError = $state<string | null>(null);
	// Set after a save lands while Worker secrets cover the same names: the
	// values are stored but never resolved, and the dialog says so instead of
	// connecting with the env pair unnoticed.
	let appFormWarning = $state<string | null>(null);
	// Which LinkedIn app the open setup panel collects credentials for: the
	// active tab carries it, the profile tab the member app, the Page tab the
	// second app. Other platforms ignore it.
	let setupTab = $state<'profile' | 'page'>('profile');
	// Whether the credentials step (step 2) stands open. Svelte re-asserts a
	// bound open attribute on every re-render, so binding it to stored state
	// snapped the step shut whenever the LinkedIn tabs switched — the popup
	// jumping the owner reported. This state tracks the panel's own toggles
	// instead, so a re-render writes back the value the user left it at.
	let step2Open = $state(false);
	// The Worker-secrets step (step 3) keeps its open state the same way as step
	// 2, and shares it across the LinkedIn tabs: its visibility can differ per
	// tab (a tab whose pair is already set has nothing to put), so an unsynced
	// open state would resize the dialog when the tabs switch.
	let step3Open = $state(false);
	let handle = $state('');
	let appPassword = $state('');
	let telegramBotToken = $state('');
	let telegramChatId = $state('');
	let instanceUrl = $state('');
	let msg = $state<string | null>(null);
	// svelte-ignore state_referenced_locally
	let err = $state<string | null>(data.loadFailed ? 'Could not load accounts' : null);
	// The connect dialog says what went wrong inside it; the banner behind the
	// backdrop repeating it was the same news twice, half hidden.
	let dialogErr = $state<string | null>(null);
	function report(message: string) {
		if (showConnectDialog) dialogErr = message;
		else err = message;
	}
	function clearErrors() {
		err = null;
		dialogErr = null;
	}
	let loading = $state(false);
	// First-load flag: while true show skeleton rows instead of the
	// "No accounts yet" empty state (avoids flash on every visit).
	let initialLoading = $state(false);
	// Distinguishes "the list is empty" from "the list never arrived": the
	// former gets the connect prompt, the latter must not.
	// svelte-ignore state_referenced_locally
	let loadFailed = $state(Boolean(data.loadFailed));
	let verifying = $state<string | null>(null);
	let pendingDisconnect = $state<{ id: string; label: string } | null>(null);
	let disconnectBusy = $state(false);
	let showConnectDialog = $state(false);
	let modalForm = $state<
		'none' | 'bluesky' | 'mastodon' | 'telegram' | 'zernio' | 'facebook_pages' | 'linkedin_orgs'
	>('none');
	type FacebookPageChoice = {
		id: string;
		name: string;
		username: string | null;
		avatarUrl: string | null;
	};
	let fbPickPendingId = $state<string | null>(null);
	let fbPages = $state<FacebookPageChoice[]>([]);
	let fbSelectedPageIds = $state<string[]>([]);
	type LinkedinOrgChoice = {
		id: string;
		name: string;
		vanityName: string | null;
		avatarUrl: string | null;
	};
	let liPickPendingId = $state<string | null>(null);
	let liOrgs = $state<LinkedinOrgChoice[]>([]);
	let liSelectedOrgIds = $state<string[]>([]);
	// Set when the picked platform has no credentials on this deployment: the
	// dialog shows its setup steps instead of a request that can only fail.
	let setupPanel = $state<OAuthPlatformId | null>(null);
	// The deployment's own APP_URL, for the redirect URI the provider needs.
	// svelte-ignore state_referenced_locally
	let appUrl = $state(data.appUrl ?? '');
	// svelte-ignore state_referenced_locally
	const buttonInstall = data.install === 'button';
	let connectCloseBtn: HTMLButtonElement | null = $state(null);
	let zernioApiKey = $state('');
	let zernioProfiles = $state<Array<{ id: string; name: string }>>([]);
	let zernioAccounts = $state<ZernioAccount[] | null>(null);
	let zernioSelected = $state<string[]>([]);
	// svelte-ignore state_referenced_locally
	let zernioHasStoredKey = $state(connections.some(viaZernio));
	let zernioConnectPlatform = $state<(typeof ZERNIO_PLATFORMS)[number]>('x');
	let zernioConnectProfile = $state('');

	const availablePlatforms = [
		{
			id: 'x',
			name: 'X',
			description: 'Post with the X API (uses pay-per-use credits)',
			form: null
		},
		{
			id: 'threads',
			name: 'Threads',
			description: 'Connect your Threads account',
			form: null
		},
		{
			id: 'instagram',
			name: 'Instagram',
			description: 'Connect a Business or Creator account',
			form: null
		},
		{
			id: 'facebook',
			name: 'Facebook',
			description: 'Connect a Facebook Page you manage',
			form: null
		},
		{
			id: 'youtube',
			name: 'YouTube',
			description: 'Connect a channel for Shorts & videos',
			form: null
		},
		{
			id: 'linkedin',
			name: 'LinkedIn',
			description: 'Connect your profile or a LinkedIn Page',
			form: null
		},
		{
			id: 'mastodon',
			name: 'Mastodon',
			description: 'Connect via your instance',
			form: 'mastodon' as const
		},
		{
			id: 'bluesky',
			name: 'Bluesky',
			description: 'Connect with handle + app password',
			form: 'bluesky' as const
		},
		{
			id: 'telegram',
			name: 'Telegram',
			description: 'Connect a channel with a bot token',
			form: 'telegram' as const
		}
	];

	async function load() {
		if (connections.length === 0) initialLoading = true;
		loadFailed = false;
		err = null;
		try {
			const res = await fetch('/api/connections');
			if (sessionExpiredIfUnauthorized(res)) {
				loadFailed = true;
				return;
			}
			const payload = await res.json().catch(() => ({}));
			if (!res.ok) {
				loadFailed = true;
				err = humanizeError(payload.error || 'Could not load accounts');
				return;
			}
			connections = [...(payload.connections || [])].sort(
				(a: Connection, b: Connection) => platformRank(a.platform) - platformRank(b.platform)
			);
			zernioHasStoredKey = connections.some(viaZernio);
			if (typeof payload.appUrl === 'string') appUrl = payload.appUrl;
			if (payload.configured && typeof payload.configured === 'object') {
				configured = {
					linkedin: payload.configured.linkedin !== false,
					threads: payload.configured.threads !== false,
					instagram: payload.configured.instagram !== false,
					facebook: payload.configured.facebook !== false,
					youtube: payload.configured.youtube !== false,
					x: payload.configured.x !== false
				};
			}
			if (payload.secrets && typeof payload.secrets === 'object') {
				secretPresence = payload.secrets as Record<string, boolean>;
			}
			if (payload.sources && typeof payload.sources === 'object') {
				credentialSources = payload.sources;
			}
			if (payload.savedClientIds && typeof payload.savedClientIds === 'object') {
				savedClientIds = payload.savedClientIds;
			}
		} catch (e) {
			loadFailed = true;
			err = humanizeError(e instanceof Error ? e.message : 'Could not load accounts');
		} finally {
			initialLoading = false;
		}
	}

	async function connectBluesky(e: Event) {
		e.preventDefault();
		loading = true;
		clearErrors();
		msg = null;
		try {
			const res = await fetch('/api/connections/bluesky', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ handle, appPassword })
			});
			const payload = await res.json();
			if (!res.ok) throw new Error(payload.error || 'Failed');
			msg = `Connected Bluesky as ${payload.connection.handle}`;
			appPassword = '';
			closeConnectDialog();
			await load();
		} catch (e) {
			report(humanizeError(e instanceof Error ? e.message : 'Failed'));
		} finally {
			loading = false;
		}
	}

	async function connectTelegram(e: Event) {
		e.preventDefault();
		loading = true;
		clearErrors();
		msg = null;
		try {
			const res = await fetch('/api/connections/telegram', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ botToken: telegramBotToken, chatId: telegramChatId })
			});
			const payload = await res.json();
			if (!res.ok) throw new Error(payload.error || 'Failed');
			msg = `Connected Telegram as ${payload.connection.displayName || payload.connection.handle}`;
			telegramBotToken = '';
			closeConnectDialog();
			await load();
		} catch (e) {
			report(humanizeError(e instanceof Error ? e.message : 'Failed'));
		} finally {
			loading = false;
		}
	}

	async function connectOAuth(
		platform: 'mastodon' | OAuthPlatformId,
		body: Record<string, string>
	) {
		loading = true;
		clearErrors();
		try {
			const res = await fetch(`/api/connections/${platform}`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body)
			});
			const payload = await res.json().catch(() => ({}));
			if (!res.ok) {
				// The secrets can be missing even when `configured` said otherwise
				// (a deployment that lost them, or this page still loading). The
				// route answers with a code, so this opens the setup steps instead
				// of a red banner naming environment variables.
				if (payload.code === 'platform_not_configured' && isOAuthPlatform(platform)) {
					showSetupPanel(platform, body.target === 'organization' ? 'page' : 'profile');
					loading = false;
					return;
				}
				throw new Error(payload.error || 'Failed');
			}
			window.location.href = payload.authorizeUrl;
		} catch (e) {
			report(humanizeError(e instanceof Error ? e.message : 'Failed'));
			loading = false;
		}
	}

	async function connectMastodon(e: Event) {
		e.preventDefault();
		loading = true;
		clearErrors();
		await connectOAuth('mastodon', { instanceUrl });
	}

	async function loadZernioAccounts(e?: Event) {
		e?.preventDefault();
		loading = true;
		clearErrors();
		try {
			const res = await fetch('/api/connections/zernio/accounts', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(zernioApiKey ? { apiKey: zernioApiKey } : {})
			});
			const payload = await res.json().catch(() => ({}));
			if (!res.ok) throw new Error(payload.error || 'Could not reach Zernio');
			zernioProfiles = payload.profiles ?? [];
			zernioAccounts = payload.accounts ?? [];
			zernioHasStoredKey = payload.hasStoredKey === true || Boolean(zernioApiKey);
			zernioSelected = (zernioAccounts ?? []).filter((a) => !a.imported).map((a) => a.id);
			if (!zernioConnectProfile) zernioConnectProfile = zernioProfiles[0]?.id ?? '';
		} catch (e) {
			report(humanizeError(e instanceof Error ? e.message : 'Could not reach Zernio'));
		} finally {
			loading = false;
		}
	}

	async function importZernioAccounts() {
		loading = true;
		clearErrors();
		try {
			const res = await fetch('/api/connections/zernio/import', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					...(zernioApiKey ? { apiKey: zernioApiKey } : {}),
					accountIds: zernioSelected
				})
			});
			const payload = await res.json().catch(() => ({}));
			if (!res.ok) throw new Error(payload.error || 'Could not import');
			const n = (payload.connections ?? []).length;
			msg = `Imported ${n} account${n === 1 ? '' : 's'} from Zernio`;
			zernioApiKey = '';
			closeConnectDialog();
			await load();
		} catch (e) {
			report(humanizeError(e instanceof Error ? e.message : 'Could not import'));
		} finally {
			loading = false;
		}
	}

	async function connectThroughZernio(platform: string, profileId: string) {
		loading = true;
		clearErrors();
		try {
			const res = await fetch('/api/connections/zernio/connect', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					...(zernioApiKey ? { apiKey: zernioApiKey } : {}),
					platform,
					profileId
				})
			});
			const payload = await res.json().catch(() => ({}));
			if (!res.ok) throw new Error(payload.error || 'Could not start the connection');
			window.location.href = payload.authorizeUrl;
		} catch (e) {
			report(humanizeError(e instanceof Error ? e.message : 'Could not start the connection'));
			loading = false;
		}
	}

	function openZernioForm(platform?: OAuthPlatformId) {
		openConnectDialog();
		modalForm = 'zernio';
		zernioAccounts = null;
		if (platform && isZernioPlatform(platform)) zernioConnectPlatform = platform;
		if (zernioHasStoredKey) void loadZernioAccounts();
	}

	function toggleZernioAccount(id: string) {
		zernioSelected = zernioSelected.includes(id)
			? zernioSelected.filter((x) => x !== id)
			: [...zernioSelected, id];
	}

	function pickPlatform(id: string) {
		const found = availablePlatforms.find((p) => p.id === id);
		if (!found) return;
		if (found.form) {
			modalForm = found.form;
			return;
		}
		// The LinkedIn dialog is a two-tab hub (profile and Page), so its tile
		// opens the dialog even when the member pair is configured; every other
		// platform connects straight away once it has credentials.
		if (id === 'linkedin') {
			showSetupPanel('linkedin');
			return;
		}
		// A platform this deployment has no credentials for cannot be connected,
		// so say what it needs instead of requesting an authorize URL.
		if (needsSetup(id, configured)) {
			showSetupPanel(id as OAuthPlatformId);
			return;
		}
		if (isOAuthPlatform(id)) void connectOAuth(id, {});
	}

	function openConnectDialog() {
		// A new attempt supersedes whatever the last one reported.
		clearErrors();
		modalForm = 'none';
		setupPanel = null;
		showConnectDialog = true;
	}

	function showSetupPanel(platform: OAuthPlatformId, tab: 'profile' | 'page' = 'profile') {
		clearErrors();
		appForm = {};
		appFormError = null;
		appFormWarning = null;
		setupTab = tab;
		// Step 2 holds the tab's form and, once a pair is set, that tab's
		// Connect button — and the tabs themselves live inside it. A panel
		// with any pair set opens on the expanded step, so the ready tab is
		// reachable without unfolding the step first.
		step2Open =
			credentialSources[platform] === 'app' ||
			(platform === 'linkedin' &&
				(linkedinTabConfigured('profile', secretPresence) ||
					linkedinTabConfigured('page', secretPresence)));
		step3Open = false;
		modalForm = 'none';
		setupPanel = platform;
		showConnectDialog = true;
	}

	function switchSetupTab(tab: 'profile' | 'page') {
		setupTab = tab;
		appFormError = null;
		appFormWarning = null;
		// Step 3 lists the selected tab's missing names, so a tab whose pair is
		// already set shows nothing there. Collapsing an open step 3 when the
		// switch lands on such a tab keeps the shown step and the reserved area
		// at the same height — the dialog must not resize on a tab switch.
		const names =
			tab === 'page'
				? (PLATFORM_SETUP.linkedin.optionalSecrets ?? [])
				: PLATFORM_SETUP.linkedin.secrets;
		if (!names.some((name) => !secretPresence[name])) step3Open = false;
	}

	// Arrow keys move between the two tabs and focus the new one, as the
	// settings tablist does.
	function linkedinTabKey(event: KeyboardEvent) {
		const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
		if (!step) return;
		event.preventDefault();
		switchSetupTab(setupTab === 'profile' ? 'page' : 'profile');
		document.getElementById(`linkedin-tab-${setupTab}`)?.focus();
	}

	/** The presence map and sources the platform-apps route answers with. */
	function applyCredentialStatus(payload: {
		configured?: typeof configured;
		secrets?: Record<string, boolean>;
		envSecrets?: Record<string, boolean>;
		sources?: typeof credentialSources;
		storedPairs?: typeof storedPairs;
		savedClientIds?: typeof savedClientIds;
	}) {
		if (payload.configured) configured = payload.configured;
		if (payload.secrets) secretPresence = payload.secrets;
		if (payload.envSecrets) envSecretPresence = payload.envSecrets;
		if (payload.sources) credentialSources = payload.sources;
		if (payload.storedPairs) storedPairs = payload.storedPairs;
		if (payload.savedClientIds) savedClientIds = payload.savedClientIds;
	}

	async function saveAppCredentials(platform: OAuthPlatformId, e: Event) {
		e.preventDefault();
		appFormBusy = true;
		appFormError = null;
		appFormWarning = null;
		try {
			// The LinkedIn form collects the open tab's pair; other platforms
			// collect every name they read.
			const tabNames =
				platform === 'linkedin'
					? setupTab === 'page'
						? (PLATFORM_SETUP.linkedin.optionalSecrets ?? [])
						: PLATFORM_SETUP.linkedin.secrets
					: platformSecretNames(platform);
			const values: Record<string, string> = {};
			for (const name of tabNames) {
				const value = (appForm[name] ?? '').trim();
				if (value) values[name] = value;
			}
			const res = await fetch(`/api/settings/platform-apps/${platform}`, {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(values)
			});
			const payload = await res.json().catch(() => ({}));
			if (!res.ok) throw new Error(payload.error || 'Could not save the credentials');
			appForm = {};
			applyCredentialStatus(payload);
			// A pair saved while the full set sits in Worker secrets is stored
			// but never resolved: every resolution path needs the whole set
			// from env before it falls back to the stored blob. Stay on the tab
			// with the warning rather than connecting with the env pair
			// unnoticed. A partial env set does not shadow, so the saved pair
			// resolves and connecting proceeds.
			const shadowed = tabNames.every((name) => envSecretPresence[name]);
			if (shadowed) {
				appFormWarning = `Worker secrets already cover ${tabNames.join(' and ')} and keep winning, so the values you entered are stored but not used. Remove the Worker secrets to use them.`;
				return;
			}
			// Connect as the tab that saved: the Page tab connects the second
			// app, every other save connects as the member pair.
			const present = (payload.secrets ?? {}) as Record<string, boolean>;
			const requiredPresent = tabNames.every((name) => present[name]);
			setupPanel = null;
			if (requiredPresent) {
				await connectOAuth(
					platform,
					platform === 'linkedin' && setupTab === 'page' ? { target: 'organization' } : {}
				);
			}
		} catch (e) {
			appFormError = humanizeError(e instanceof Error ? e.message : 'Failed');
		} finally {
			appFormBusy = false;
		}
	}

	async function removeAppCredentials(platform: OAuthPlatformId) {
		appFormBusy = true;
		appFormError = null;
		try {
			// LinkedIn keeps both app pairs in one stored blob, so Remove names
			// the open tab's pair and leaves the other pair stored. Other
			// platforms have a single set and remove the whole row.
			const names =
				platform === 'linkedin'
					? setupTab === 'page'
						? (PLATFORM_SETUP.linkedin.optionalSecrets ?? [])
						: PLATFORM_SETUP.linkedin.secrets
					: undefined;
			const res = await fetch(`/api/settings/platform-apps/${platform}`, {
				method: 'DELETE',
				...(names
					? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ names }) }
					: {})
			});
			const payload = await res.json().catch(() => ({}));
			if (!res.ok) throw new Error(payload.error || 'Could not remove the credentials');
			applyCredentialStatus(payload);
		} catch (e) {
			appFormError = humanizeError(e instanceof Error ? e.message : 'Failed');
		} finally {
			appFormBusy = false;
		}
	}

	function clearDialogSecrets() {
		appPassword = '';
		telegramBotToken = '';
		zernioApiKey = '';
		appForm = {};
		appFormError = null;
	}

	function closeConnectDialog() {
		showConnectDialog = false;
		dialogErr = null;
		modalForm = 'none';
		setupPanel = null;
		fbPickPendingId = null;
		fbPages = [];
		fbSelectedPageIds = [];
		clearDialogSecrets();
	}

	function backToPlatforms() {
		modalForm = 'none';
		setupPanel = null;
		dialogErr = null;
		clearDialogSecrets();
	}

	async function confirmDisconnect() {
		if (!pendingDisconnect) return;
		disconnectBusy = true;
		err = null;
		try {
			const res = await fetch(`/api/connections/${pendingDisconnect.id}`, {
				method: 'DELETE'
			});
			const payload = await res.json().catch(() => ({}));
			if (!res.ok) {
				throw new Error(payload.error || 'Could not disconnect');
			}
			const removed = Number(payload.removed ?? 0);
			const archived = Number(payload.archived ?? 0);
			const details = [
				removed ? `${removed} scheduled post${removed === 1 ? '' : 's'} removed` : '',
				archived ? `${archived} published post${archived === 1 ? '' : 's'} kept` : ''
			].filter(Boolean);
			msg = `Disconnected ${pendingDisconnect.label}${details.length ? ` — ${details.join(' · ')}` : ''}`;
			await load();
		} catch (e) {
			err = humanizeError(e instanceof Error ? e.message : 'Could not disconnect');
		} finally {
			disconnectBusy = false;
			pendingDisconnect = null;
		}
	}

	// Re-enter the OAuth flow for a dead connection. Server callbacks upsert
	// by (user, platform, handle) and flip status back to active, so targets
	// stay attached to the same connection row. Bluesky is credential-based:
	// open its dialog prefilled instead.
	function reconnectAccount(account: Connection) {
		err = null;
		if (viaZernio(account)) {
			const profileId = account.metaJson?.zernioProfileId ?? '';
			if (account.platform === 'bluesky') {
				err = 'Reconnect Bluesky in Zernio, then press Check';
				return;
			}
			if (!isZernioPlatform(account.platform) || !profileId) {
				err = 'This account has no Zernio profile recorded — import it again';
				return;
			}
			void connectThroughZernio(account.platform, profileId);
			return;
		}
		if (account.platform === 'bluesky') {
			handle = account.handle ?? '';
			appPassword = '';
			openConnectDialog();
			modalForm = 'bluesky';
			return;
		}
		if (account.platform === 'telegram') {
			telegramChatId = account.handle ?? '';
			telegramBotToken = '';
			openConnectDialog();
			modalForm = 'telegram';
			return;
		}
		if (account.platform === 'mastodon') {
			if (!account.instanceUrl) {
				err = 'Missing instance URL — disconnect and connect again';
				return;
			}
			void connectOAuth('mastodon', { instanceUrl: account.instanceUrl });
			return;
		}
		if (account.platform === 'linkedin') {
			// A Page row reconnects through the org flow, which needs the Page
			// app's pair — the member pair can be absent or expired while the
			// Page one is set, and posting to the page must not start the
			// member flow or check the member pair.
			if (account.metaJson?.organizationUrn) {
				if (!linkedinTabConfigured('page', secretPresence)) {
					showSetupPanel('linkedin', 'page');
					return;
				}
				void connectOAuth('linkedin', { target: 'organization' });
				return;
			}
		}
		if (
			account.platform === 'linkedin' ||
			account.platform === 'threads' ||
			account.platform === 'instagram' ||
			account.platform === 'facebook' ||
			account.platform === 'youtube' ||
			account.platform === 'x'
		) {
			if (needsSetup(account.platform, configured)) {
				showSetupPanel(account.platform);
				return;
			}
			void connectOAuth(account.platform, {});
			return;
		}
		void verify(account.id);
	}

	async function verify(id: string, done = 'Account is active again') {
		verifying = id;
		err = null;
		try {
			const res = await fetch(`/api/connections/${id}/verify`, { method: 'POST' });
			const payload = await res.json();
			if (!res.ok) throw new Error(payload.error || 'Could not verify');
			msg = done;
			await load();
		} catch (e) {
			err = humanizeError(e instanceof Error ? e.message : 'Could not verify');
		} finally {
			verifying = null;
		}
	}

	let savingSwitch = $state<string | null>(null);

	/** One of an account's own switches: X's long posts or Bluesky's compact links. */
	async function setAccountSwitch(
		account: Connection,
		change: { longPosts: boolean | null } | { compactLinks: boolean },
		failure: string
	) {
		savingSwitch = account.id;
		err = null;
		try {
			const res = await fetch(`/api/connections/${account.id}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(change)
			});
			const payload = await res.json().catch(() => ({}));
			if (!res.ok) throw new Error(payload.error || failure);
			connections = connections.map((c) =>
				c.id === account.id ? { ...c, metaJson: payload.connection.metaJson } : c
			);
		} catch (e) {
			err = humanizeError(e instanceof Error ? e.message : failure);
		} finally {
			savingSwitch = null;
		}
	}

	/** `null` hands the decision back to what X reports. */
	const setLongPosts = (account: Connection, longPosts: boolean | null) =>
		setAccountSwitch(account, { longPosts }, 'Could not change long posts');

	const setCompactLinks = (account: Connection, compactLinks: boolean) =>
		setAccountSwitch(account, { compactLinks }, 'Could not change compact links');

	async function openFacebookPagePicker(pendingId: string) {
		loading = true;
		err = null;
		try {
			const res = await fetch(
				`/api/connections/facebook/pages?pending=${encodeURIComponent(pendingId)}`
			);
			const payload = await res.json().catch(() => ({}));
			if (!res.ok) {
				err = humanizeError(payload.error || 'Could not load Facebook Pages');
				return;
			}
			const list = Array.isArray(payload.pages) ? (payload.pages as FacebookPageChoice[]) : [];
			if (!list.length) {
				err = 'No Facebook Pages available to connect';
				return;
			}
			fbPickPendingId = pendingId;
			fbPages = list;
			fbSelectedPageIds = list.map((p) => p.id);
			openConnectDialog();
			modalForm = 'facebook_pages';
		} catch {
			err = 'Could not load Facebook Pages — try connecting again';
		} finally {
			loading = false;
		}
	}

	function toggleFbPage(id: string) {
		if (fbSelectedPageIds.includes(id)) {
			fbSelectedPageIds = fbSelectedPageIds.filter((x) => x !== id);
		} else {
			fbSelectedPageIds = [...fbSelectedPageIds, id];
		}
	}

	async function confirmFacebookPages(e: Event) {
		e.preventDefault();
		if (!fbPickPendingId || !fbSelectedPageIds.length) return;
		loading = true;
		dialogErr = null;
		try {
			const res = await fetch('/api/connections/facebook/pages', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ pendingId: fbPickPendingId, pageIds: fbSelectedPageIds })
			});
			const payload = await res.json().catch(() => ({}));
			if (!res.ok) {
				dialogErr = humanizeError(payload.error || 'Could not connect selected Pages');
				return;
			}
			const count = Number(payload.connected ?? fbSelectedPageIds.length);
			fbPickPendingId = null;
			fbPages = [];
			fbSelectedPageIds = [];
			closeConnectDialog();
			msg = count === 1 ? 'Connected Facebook Page' : `Connected ${count} Facebook Pages`;
			await load();
		} catch {
			dialogErr = 'Could not connect selected Pages — try again';
		} finally {
			loading = false;
		}
	}

	async function openLinkedinOrgPicker(pendingId: string) {
		loading = true;
		err = null;
		try {
			const res = await fetch(
				`/api/connections/linkedin/organizations?pending=${encodeURIComponent(pendingId)}`
			);
			const payload = await res.json().catch(() => ({}));
			if (!res.ok) {
				err = humanizeError(payload.error || 'Could not load your LinkedIn Pages');
				return;
			}
			const list = Array.isArray(payload.organizations)
				? (payload.organizations as LinkedinOrgChoice[])
				: [];
			if (!list.length) {
				err = 'No LinkedIn Pages available to connect';
				return;
			}
			liPickPendingId = pendingId;
			liOrgs = list;
			liSelectedOrgIds = list.map((o) => o.id);
			openConnectDialog();
			modalForm = 'linkedin_orgs';
		} catch {
			err = 'Could not load your LinkedIn Pages — try connecting again';
		} finally {
			loading = false;
		}
	}

	function toggleLiOrg(id: string) {
		if (liSelectedOrgIds.includes(id)) {
			liSelectedOrgIds = liSelectedOrgIds.filter((x) => x !== id);
		} else {
			liSelectedOrgIds = [...liSelectedOrgIds, id];
		}
	}

	async function confirmLinkedinOrgs(e: Event) {
		e.preventDefault();
		if (!liPickPendingId || !liSelectedOrgIds.length) return;
		loading = true;
		dialogErr = null;
		try {
			const res = await fetch('/api/connections/linkedin/organizations', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ pendingId: liPickPendingId, organizationIds: liSelectedOrgIds })
			});
			const payload = await res.json().catch(() => ({}));
			if (!res.ok) {
				dialogErr = humanizeError(payload.error || 'Could not connect selected LinkedIn Pages');
				return;
			}
			const count = Number(payload.connected ?? liSelectedOrgIds.length);
			liPickPendingId = null;
			liOrgs = [];
			liSelectedOrgIds = [];
			closeConnectDialog();
			msg = count === 1 ? 'Connected LinkedIn Page' : `Connected ${count} LinkedIn Pages`;
			await load();
		} catch {
			dialogErr = 'Could not connect selected LinkedIn Pages — try again';
		} finally {
			loading = false;
		}
	}

	// Posting to LinkedIn Pages runs on the org app's pair alone: the Page tab
	// stays reachable while the member pair is missing, because the server
	// resolves the two pairs independently.
	function orgPairReady() {
		return (
			Boolean(secretPresence.LINKEDIN_PAGE_CLIENT_ID) &&
			Boolean(secretPresence.LINKEDIN_PAGE_CLIENT_SECRET)
		);
	}

	onMount(() => {
		const params = page.url.searchParams;
		const connected = params.get('connected');
		const failure = params.get('error');
		const fbPick = params.get('fb_pick');
		const liPick = params.get('li_pick');
		if (connected) msg = `Connected ${platformName(connected)}`;
		// The server checked the message: one a callback signed, or fixed copy.
		if (failure) err = humanizeError(data.connectError ?? 'Could not connect that account');
		// Read once, then drop them from the address bar. The callback redirect
		// is a full page load, so a stale `?error=` used to be replayed on every
		// reload — an old failure sitting above a connection that has since
		// succeeded, which reads as "still broken" and cannot be dismissed.
		if (connected || failure || fbPick || liPick) {
			const url = new URL(page.url.href);
			url.search = '';
			history.replaceState(history.state, '', url);
		}
		if (fbPick) {
			void openFacebookPagePicker(fbPick);
		}
		if (liPick) {
			void openLinkedinOrgPicker(liPick);
		}
	});
</script>

{#snippet zernioCallout(platform: OAuthPlatformId)}
	<p
		class="rounded-xl border border-dashed border-stone-300 px-3 py-2.5 text-xs font-medium text-stone-600"
		data-testid="setup-zernio-callout"
	>
		Don't want to set up an app?
		<button
			type="button"
			onclick={() => openZernioForm(platform)}
			class="font-bold text-stone-900 underline"
			>Connect {platformName(platform)} through Zernio</button
		>
		instead.{platform === 'x' ? '' : ' Free plan available.'}
	</p>
{/snippet}

{#snippet accountSwitch(on: boolean, labelledby: string, busy: boolean, toggle: () => void)}
	<button
		type="button"
		role="switch"
		aria-checked={on}
		aria-labelledby={labelledby}
		disabled={busy}
		onclick={toggle}
		class="relative mt-0.5 inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out disabled:opacity-50 pointer-coarse:after:absolute pointer-coarse:after:-inset-3 pointer-coarse:after:content-[''] {on
			? 'bg-stone-900'
			: 'bg-stone-200'}"
	>
		<span
			class="pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out {on
				? 'translate-x-4'
				: 'translate-x-0'}"
		></span>
	</button>
{/snippet}

<div class="mx-auto flex w-full max-w-2xl flex-1 flex-col">
	<div class="mb-8 flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
		<h1 class="text-3xl font-extrabold tracking-tight text-stone-900">Accounts</h1>
		<button
			type="button"
			onclick={openConnectDialog}
			class="inline-flex items-center gap-2 self-start rounded-full bg-stone-900 px-5 py-2.5 text-[13px] font-bold text-white shadow-md transition-all hover:bg-stone-800 md:self-auto"
		>
			<Plus class="h-4 w-4" />
			<span>Connect account</span>
		</button>
	</div>

	{#if msg || err}
		<div
			class="mb-4 rounded-xl px-3 py-2 text-sm {err
				? 'bg-red-50 text-red-700'
				: 'bg-emerald-50 text-emerald-800'}"
			role="alert"
		>
			{err || msg}
		</div>
	{/if}

	<div
		class="overflow-hidden rounded-[2rem] border border-stone-200/80 bg-white shadow-[0_8px_30px_-12px_rgb(28_25_23/0.06)]"
	>
		{#if initialLoading && connections.length === 0}
			<div class="animate-pulse" aria-hidden="true">
				{#each [0, 1, 2] as i (i)}
					<div class="flex items-center gap-4 p-4 sm:px-6 sm:py-4">
						<div class="h-11 w-11 shrink-0 rounded-full bg-stone-100"></div>
						<div class="flex-1">
							<div class="h-4 w-32 rounded bg-stone-100"></div>
							<div class="mt-2 h-3 w-48 rounded bg-stone-100"></div>
						</div>
						<div class="h-5 w-16 rounded bg-stone-100"></div>
					</div>
				{/each}
			</div>
		{:else if loadFailed && connections.length === 0}
			<div class="flex flex-wrap items-center gap-3 p-6">
				<p class="min-w-0 flex-1 text-sm font-medium text-stone-500">
					Accounts could not be loaded. The message above says why — retry in a moment.
				</p>
				<button
					type="button"
					onclick={() => void load()}
					class="rounded-full border border-stone-300 bg-white px-4 py-1.5 text-[12px] font-bold text-stone-900 transition-colors hover:bg-stone-100"
				>
					Retry
				</button>
			</div>
		{:else if connections.length === 0}
			<div class="p-6">
				<p class="text-sm font-medium text-stone-500">{emptyStateSentence(configured)}</p>
				<button
					type="button"
					onclick={openConnectDialog}
					class="mt-4 inline-flex items-center gap-2 rounded-full bg-stone-900 px-5 py-2.5 text-[13px] font-bold text-white shadow-md transition-all hover:bg-stone-800"
				>
					<Plus class="h-4 w-4" />
					<span>Connect your first account</span>
				</button>
				<p class="mt-3 text-xs font-medium text-stone-500">
					Mastodon and Bluesky need no developer app.
				</p>
			</div>
		{:else}
			{#each connections as account, index (account.id)}
				{@const needsReconnect = account.status !== 'active'}
				{@const label =
					accountLabel(account.displayName, account.handle, account.instanceUrl) ||
					platformName(account.platform)}
				<div
					data-testid={`account-${account.id}`}
					class="flex items-start gap-4 p-4 transition-colors hover:bg-stone-50/50 sm:px-6 {index !==
					connections.length - 1
						? 'border-b border-stone-100'
						: ''}"
				>
					<AccountAvatar
						platform={account.platform}
						handle={account.handle}
						displayName={account.displayName}
						avatarUrl={account.avatarUrl}
						size={44}
						title={accountLabel(account.displayName, account.handle, account.instanceUrl) ||
							undefined}
					/>
					<div class="min-w-0 flex-1">
						<div class="flex items-start justify-between gap-3">
							<div class="min-w-0">
								<h3
									class="flex flex-wrap items-center gap-x-2 gap-y-1 text-[15px] leading-tight font-extrabold tracking-tight text-stone-900"
								>
									{platformName(account.platform)}
									{#if viaZernio(account)}
										<span
											class="rounded bg-stone-100 px-1.5 py-0.5 text-[10px] font-bold tracking-widest text-stone-500 uppercase"
											>via Zernio</span
										>
									{/if}
									{#if needsReconnect}
										<span
											class="rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-bold tracking-widest text-amber-700 uppercase"
											data-testid="account-status-{account.id}"
										>
											{account.status === 'expired' ? 'Expired' : 'Needs attention'}
										</span>
									{/if}
								</h3>
								<p
									class="mt-0.5 truncate text-[13px] font-medium text-stone-500"
									title={accountLabel(account.displayName, account.handle, account.instanceUrl) ||
										undefined}
								>
									{#if account.platform === 'linkedin' && account.displayName}
										{account.displayName}
									{:else}
										{accountLabel(account.displayName, account.handle)}
									{/if}
									{account.instanceUrl ? ` · ${displayHost(account.instanceUrl)}` : ''}
								</p>
							</div>
							<button
								type="button"
								onclick={() => (pendingDisconnect = { id: account.id, label })}
								class="shrink-0 rounded-full px-3 py-1.5 text-[12px] font-bold text-stone-500 transition-colors hover:bg-red-50 hover:text-red-600 pointer-coarse:min-h-11"
								aria-label={`Disconnect ${label}`}
							>
								Disconnect
							</button>
						</div>
						{#if needsReconnect}
							<div
								class="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-amber-200/60 bg-amber-50/60 px-3 py-2.5 text-[12px] font-medium text-amber-900"
							>
								<span class="w-full min-w-0 sm:w-auto sm:flex-1"
									>This account can't post until it is reconnected.</span
								>
								<button
									type="button"
									onclick={() => reconnectAccount(account)}
									disabled={verifying === account.id || loading}
									class="rounded-full bg-stone-900 px-3.5 py-1.5 text-[12px] font-bold text-white transition-colors hover:bg-stone-800 disabled:opacity-50 pointer-coarse:min-h-11"
									>Reconnect</button
								>
								<button
									type="button"
									onclick={() => verify(account.id)}
									disabled={verifying === account.id}
									class="font-bold text-stone-700 underline underline-offset-2 hover:text-stone-900 disabled:opacity-50 pointer-coarse:min-h-11 pointer-coarse:px-2"
									>{verifying === account.id ? 'Checking…' : 'Check'}</button
								>
							</div>
						{/if}
						{#if account.platform === 'x' && !viaZernio(account) && !needsReconnect}
							{@const long = (account.metaJson?.maxCharacters ?? 280) > 280}
							<div
								class="mt-3 flex items-start justify-between gap-4 rounded-xl bg-stone-50 px-3 py-2.5"
								data-testid="x-long-posts-{account.id}"
							>
								<div class="min-w-0 text-[12px] font-medium text-stone-500">
									<p
										id="x-long-posts-label-{account.id}"
										class="text-[13px] font-bold text-stone-900"
									>
										Long posts
									</p>
									<p>
										{long ? 'Up to 25,000 characters' : '280 characters'} · {longPostSource(
											account
										)}
									</p>
									<p class="mt-1 flex flex-wrap gap-x-3 gap-y-1">
										{#if typeof account.metaJson?.longPosts === 'boolean'}
											<button
												type="button"
												onclick={() => setLongPosts(account, null)}
												disabled={savingSwitch === account.id}
												class="font-bold text-stone-700 underline underline-offset-2 hover:text-stone-900 disabled:opacity-50"
												>Use what X reports</button
											>
										{/if}
										<button
											type="button"
											onclick={() => verify(account.id, 'Checked with X')}
											disabled={verifying === account.id}
											class="font-bold text-stone-700 underline underline-offset-2 hover:text-stone-900 disabled:opacity-50"
											>{verifying === account.id ? 'Checking…' : 'Check plan'}</button
										>
									</p>
								</div>
								{@render accountSwitch(
									long,
									`x-long-posts-label-${account.id}`,
									savingSwitch === account.id,
									() => setLongPosts(account, !long)
								)}
							</div>
						{/if}
						{#if account.platform === 'bluesky' && !viaZernio(account) && !needsReconnect}
							{@const compact = account.metaJson?.compactLinks === true}
							<div
								class="mt-3 flex items-start justify-between gap-4 rounded-xl bg-stone-50 px-3 py-2.5"
								data-testid="bluesky-compact-links-{account.id}"
							>
								<div class="min-w-0 text-[12px] font-medium text-stone-500">
									<p
										id="bluesky-compact-links-label-{account.id}"
										class="text-[13px] font-bold text-stone-900"
									>
										Compact links
									</p>
									<p>
										{compact
											? 'A long link shows only its site.'
											: 'A long link shows its site and the start of the address.'}
									</p>
								</div>
								{@render accountSwitch(
									compact,
									`bluesky-compact-links-label-${account.id}`,
									savingSwitch === account.id,
									() => setCompactLinks(account, !compact)
								)}
							</div>
						{/if}
					</div>
				</div>
			{/each}
		{/if}
	</div>
</div>

{#if showConnectDialog}
	<div
		class="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6"
		transition:fade={{ duration: 150 }}
		role="presentation"
	>
		<div
			class="absolute inset-0 bg-stone-900/20 backdrop-blur-sm"
			onclick={closeConnectDialog}
			aria-hidden="true"
		></div>

		<div
			role="dialog"
			aria-modal="true"
			aria-labelledby="connect-dialog-title"
			class="relative max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-[2rem] border border-stone-200/80 bg-white p-6 shadow-[0_16px_40px_-12px_rgb(28_25_23/0.15)] sm:p-8"
			transition:fly={{ y: 20, duration: 250, opacity: 0 }}
			use:dialogFocus={{
				onEscape: () => {
					if (!loading) closeConnectDialog();
				}
			}}
		>
			<div class="mb-8 flex items-start justify-between">
				<div>
					<h2
						id="connect-dialog-title"
						class="text-2xl font-extrabold tracking-tight text-stone-900"
					>
						Connect an account
					</h2>
					<p class="mt-1.5 text-[13px] font-medium text-stone-500">Pick the platform it is on.</p>
				</div>
				<button
					type="button"
					bind:this={connectCloseBtn}
					onclick={closeConnectDialog}
					class="ml-4 flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-stone-50 text-stone-500 transition-colors hover:bg-stone-100 hover:text-stone-900"
					aria-label="Close"
				>
					<X class="h-5 w-5" />
				</button>
			</div>

			{#if setupPanel}
				{#key setupPanel}
					{@const setup = PLATFORM_SETUP[setupPanel]}
					{@const secretNames = platformSecretNames(setupPanel)}
					{@const tabSecrets =
						setupPanel === 'linkedin'
							? setupTab === 'page'
								? (setup.optionalSecrets ?? [])
								: setup.secrets
							: secretNames}
					{@const missing = tabSecrets.filter((name) => !secretPresence[name])}
					{@const tabPairReady =
						setupPanel === 'linkedin' && linkedinTabConfigured(setupTab, secretPresence)}
					{@const alreadySet = tabSecrets.filter((name) => secretPresence[name])}
					{@const linkedinAnyMissing =
						setup.secrets.some((name) => !secretPresence[name]) ||
						(setup.optionalSecrets ?? []).some((name) => !secretPresence[name])}
					{@const redirectUri = callbackUri(setupPanel, appUrl || page.url.origin)}
					{@const origin = (appUrl || page.url.origin).replace(/\/+$/, '')}
					{@const command = secretsPutCommandFor(missing)}
					{@const savedHere = credentialSources[setupPanel] === 'app'}
					{@const pagePairStored = storedPairs[setupPanel]?.optional === true}
					{@const showRemove =
						setupPanel === 'linkedin' && setupTab === 'page' ? pagePairStored : savedHere}
					{@const agentPrompt = buildAgentPrompt(
						setupPanel,
						appUrl || page.url.origin,
						page.data.appName ?? 'CogSend',
						setupTab === 'page' ? 'organization' : 'member'
					)}
					{#snippet setupContent(panel: OAuthPlatformId)}
						<div class={panel === 'linkedin' ? 'min-h-[4.75rem]' : undefined}>
							<h3 class="text-[17px] font-extrabold tracking-tight text-stone-900">
								{#if panel === 'linkedin'}
									{setupTab === 'page'
										? orgPairReady()
											? 'LinkedIn Page app credentials'
											: "LinkedIn Page isn't enabled yet"
										: configured[panel]
											? 'LinkedIn app credentials'
											: "LinkedIn isn't enabled yet"}
								{:else}
									{savedHere
										? `${platformName(panel)} app credentials`
										: `${platformName(panel)} isn't enabled yet`}
								{/if}
							</h3>
							<p class="mt-4 text-xs font-medium text-stone-500">
								{#if panel === 'linkedin' && setupTab === 'page'}
									{#if tabSecrets.every((name) => envSecretPresence[name])}
										Set with Worker secrets on this instance. Remove them there to use credentials
										entered here.
									{:else if pagePairStored}
										Saved on this instance. Enter new ones to replace them, or remove them.
									{:else if orgPairReady()}
										One credential comes from Worker secrets and one is saved here. Enter both in
										one place so one source wins.
									{:else}
										LinkedIn Page needs an app of your own. Create it, then enter its credentials
										here.
									{/if}
								{:else if credentialSources[panel] === 'env'}
									Set with Worker secrets on this instance. Remove them there to use credentials
									entered here.
								{:else if savedHere}
									Saved on this instance{savedClientIds[panel]
										? ` (client ID ending ${savedClientIds[panel]})`
										: ''}. Enter new ones to replace them, or remove them.
								{:else if configured[panel]}
									One credential comes from Worker secrets and one is saved here. Enter both in one
									place so one source wins.
								{:else}
									{platformName(panel)} needs an app of your own. Create it, then enter its credentials
									here.
								{/if}
							</p>
						</div>
						{#if buttonInstall && !savedHere}
							{@render zernioCallout(panel)}
						{/if}
						<div
							class="divide-y divide-stone-200/80 overflow-hidden rounded-xl border border-stone-200/80"
						>
							<details class="group">
								<summary
									data-testid="setup-step-1"
									class="flex cursor-pointer list-none items-center gap-2.5 p-3 text-xs font-bold text-stone-900 hover:bg-stone-50 [&::-webkit-details-marker]:hidden"
								>
									<span
										class="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-stone-900 text-[10px] text-white"
										>1</span
									>
									Create the app
									<ChevronDown
										class="ml-auto h-4 w-4 shrink-0 text-stone-400 transition-transform group-open:rotate-180"
									/>
								</summary>
								<div class="space-y-2 px-3 pb-3 text-xs font-medium text-stone-600">
									<p>
										In the <a
											href={setup.consoleUrl}
											target="_blank"
											rel="noreferrer"
											class="font-bold text-stone-900 underline">{setup.consoleName}</a
										>. {setup.consoleRequirement}
									</p>
									<p>Register this redirect URI in {setup.redirectField}:</p>
									<div
										class="flex items-center gap-1 rounded-xl border border-stone-200/80 bg-stone-50 py-1 pr-1 pl-3"
									>
										<code
											class="min-w-0 flex-1 overflow-x-auto font-mono text-[11px] whitespace-nowrap text-stone-900 select-all"
											data-testid="setup-callback-uri">{redirectUri}</code
										>
										<CopyButton value={redirectUri} ariaLabel="Copy the redirect URI" />
									</div>
									{#if setup.extraRequirement}
										<p>{setup.extraRequirement}</p>
									{/if}
									{#if setup.additionalCallbacks?.length}
										<p class="pt-1">
											Register this redirect URI in
											{setup.additionalCallbacks[0].redirectField}:
										</p>
										{#each setup.additionalCallbacks as cb (cb.path)}
											<div
												class="flex items-center gap-1 rounded-xl border border-stone-200/80 bg-stone-50 py-1 pr-1 pl-3"
											>
												<code
													class="min-w-0 flex-1 overflow-x-auto font-mono text-[11px] whitespace-nowrap text-stone-900 select-all"
													data-testid="setup-callback-uri-extra">{origin}{cb.path}</code
												>
												<CopyButton
													value={`${origin}${cb.path}`}
													ariaLabel={`Copy the redirect URI for ${cb.label}`}
												/>
											</div>
										{/each}
									{/if}
									<p class="pt-1">
										Or let a browser agent such as Claude in Chrome do it: copy this prompt and
										paste it into the agent. It stops whenever a step needs you.
									</p>
									<div
										class="flex items-center gap-1 rounded-xl border border-stone-200/80 bg-stone-50 py-1 pr-1 pl-3"
									>
										<span class="min-w-0 flex-1 truncate text-[11px] font-bold text-stone-900"
											>Agent prompt for {platformName(panel)}</span
										>
										<CopyButton value={agentPrompt} ariaLabel="Copy the agent prompt" />
									</div>
								</div>
							</details>
							<details
								class="group"
								open={step2Open}
								ontoggle={(e) => (step2Open = e.currentTarget.open)}
							>
								<summary
									data-testid="setup-step-2"
									class="flex cursor-pointer list-none items-center gap-2.5 p-3 text-xs font-bold text-stone-900 hover:bg-stone-50 [&::-webkit-details-marker]:hidden"
								>
									<span
										class="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-stone-900 text-[10px] text-white"
										>2</span
									>
									Enter the app's credentials
									<ChevronDown
										class="ml-auto h-4 w-4 shrink-0 text-stone-400 transition-transform group-open:rotate-180"
									/>
								</summary>
								{#if panel === 'linkedin'}
									<div
										role="tablist"
										aria-label="LinkedIn app"
										class="mx-3 mb-3 grid grid-cols-2 gap-1 rounded-full bg-stone-100 p-1 sm:inline-grid"
									>
										<button
											type="button"
											role="tab"
											id="linkedin-tab-profile"
											aria-selected={setupTab === 'profile'}
											aria-controls="linkedin-tabpanel"
											tabindex={setupTab === 'profile' ? 0 : -1}
											onclick={() => switchSetupTab('profile')}
											onkeydown={linkedinTabKey}
											class="rounded-full px-1.5 py-1.5 text-[11px] font-bold whitespace-nowrap transition-colors sm:px-4 sm:text-[12px] {setupTab ===
											'profile'
												? 'bg-white text-stone-900 shadow-sm'
												: 'text-stone-500 hover:text-stone-900'}"
											data-testid="linkedin-tab-profile">LinkedIn Profile</button
										>
										<button
											type="button"
											role="tab"
											id="linkedin-tab-page"
											aria-selected={setupTab === 'page'}
											aria-controls="linkedin-tabpanel"
											tabindex={setupTab === 'page' ? 0 : -1}
											onclick={() => switchSetupTab('page')}
											onkeydown={linkedinTabKey}
											class="rounded-full px-1.5 py-1.5 text-[11px] font-bold whitespace-nowrap transition-colors sm:px-4 sm:text-[12px] {setupTab ===
											'page'
												? 'bg-white text-stone-900 shadow-sm'
												: 'text-stone-500 hover:text-stone-900'}"
											data-testid="linkedin-tab-page">LinkedIn Page</button
										>
									</div>
								{/if}
								<form
									class="space-y-2 px-3 pb-3"
									data-testid="setup-app-form"
									id={panel === 'linkedin' ? 'linkedin-tabpanel' : undefined}
									role={panel === 'linkedin' ? 'tabpanel' : undefined}
									aria-labelledby={panel === 'linkedin'
										? setupTab === 'profile'
											? 'linkedin-tab-profile'
											: 'linkedin-tab-page'
										: undefined}
									onsubmit={(e) => saveAppCredentials(panel, e)}
								>
									{#each tabSecrets as secret (secret)}
										{@const optional = setup.optionalSecrets?.includes(secret)}
										{@const linkedin = panel === 'linkedin'}
										<label class="block">
											<span class="text-[11px] font-bold text-stone-600"
												>{secretLabel(secret)}{optional && !linkedin ? ' (optional)' : ''}</span
											>
											<input
												type={secret.endsWith('_ID') ? 'text' : 'password'}
												autocomplete="off"
												spellcheck="false"
												required={linkedin || !optional}
												bind:value={appForm[secret]}
												class="mt-1 w-full rounded-xl border border-stone-200/80 bg-stone-50 px-3 py-2 font-mono text-xs text-stone-900 focus:border-stone-400 focus:bg-white focus:outline-none pointer-coarse:text-base"
											/>
										</label>
									{/each}
									<p class="text-[11px] font-medium text-stone-500">
										Stored encrypted on this instance, and never shown again.
									</p>
									{#if appFormError}
										<p class="text-xs font-bold text-red-600" role="alert">{appFormError}</p>
									{/if}
									{#if appFormWarning}
										<p class="text-xs font-bold text-amber-700" role="alert">
											{appFormWarning}
										</p>
									{/if}
									<div class="flex items-center gap-3">
										{#if tabPairReady}
											<!-- The tab's pair is already set (Worker secrets or the
											     stored blob), so connecting needs no typing: the connect
											     route resolves the same pair the form would save over. -->
											<button
												type="button"
												data-testid="setup-connect"
												onclick={() =>
													void connectOAuth(
														panel,
														setupTab === 'page' ? { target: 'organization' } : {}
													)}
												class="rounded-full bg-stone-900 px-4 py-2 text-xs font-bold text-white hover:bg-stone-800"
												>Connect</button
											>
										{/if}
										<button
											type="submit"
											disabled={appFormBusy}
											class="rounded-full bg-stone-900 px-4 py-2 text-xs font-bold text-white hover:bg-stone-800 disabled:opacity-50"
											>{appFormBusy ? 'Saving…' : 'Save and connect'}</button
										>
										{#if showRemove}
											<button
												type="button"
												disabled={appFormBusy}
												onclick={() => removeAppCredentials(panel)}
												class="text-xs font-bold text-stone-500 underline-offset-2 hover:text-red-700 hover:underline"
												>Remove</button
											>
										{/if}
									</div>
								</form>
							</details>
							<!-- Secrets need a checkout or the dashboard; a Deploy-button
							     install has the form above, which needs neither. With every
							     name already set there is nothing to put, and the command
							     would render with an empty name list. LinkedIn keeps the
							     area reserved while either tab has something to put: which
							     tab it is changes with the selected tab, and a step that
							     appears and disappears would resize the dialog on a tab
							     switch. With neither tab missing anything there is no
							     switch that can resize, so nothing renders. -->
							{#if !buttonInstall && (missing.length || (panel === 'linkedin' && linkedinAnyMissing))}
								<div class={panel === 'linkedin' ? 'min-h-[2.75rem]' : undefined}>
									{#if missing.length}
										<details
											class="group"
											open={step3Open}
											ontoggle={(e) => (step3Open = e.currentTarget.open)}
										>
											<summary
												data-testid="setup-step-3"
												class="flex cursor-pointer list-none items-center gap-2.5 p-3 text-xs font-bold text-stone-900 hover:bg-stone-50 [&::-webkit-details-marker]:hidden"
											>
												<span
													class="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-stone-900 text-[10px] text-white"
													>3</span
												>
												Or set them as Worker secrets
												<ChevronDown
													class="ml-auto h-4 w-4 shrink-0 text-stone-400 transition-transform group-open:rotate-180"
												/>
											</summary>
											<div
												class={panel === 'linkedin'
													? 'min-h-[13.5rem] space-y-2 px-3 pb-3 text-xs font-medium text-stone-600'
													: 'space-y-2 px-3 pb-3 text-xs font-medium text-stone-600'}
											>
												<p>
													Put {#each missing as secret, index (secret)}{index > 0
															? ' and '
															: ''}<code class="font-mono text-[11px] text-stone-900">{secret}</code
														>{/each} in
													<code class="font-mono text-[11px] text-stone-900">.dev.vars</code> — uncomment
													the line if it is already there, otherwise add it — then run
												</p>
												{#if alreadySet.length}
													<p>
														Already set on the Worker:
														{#each alreadySet as secret, index (secret)}{index > 0 ? ', ' : ''}<code
																class="font-mono text-[11px] text-stone-900">{secret}</code
															>{/each}.
													</p>
												{/if}
												<div
													class="flex items-center gap-1 rounded-xl border border-stone-200/80 bg-stone-50 py-1 pr-1 pl-3"
												>
													<code
														class="min-w-0 flex-1 overflow-x-auto font-mono text-[11px] whitespace-nowrap text-stone-900 select-all"
														data-testid="setup-command">{command}</code
													>
													<CopyButton value={command} ariaLabel="Copy the secrets command" />
												</div>
												<p class="text-[11px] text-stone-500">
													No checkout on this machine? Add them in the Cloudflare dashboard instead:
													Workers → your Worker → Settings → Variables and Secrets, then press
													Deploy.
												</p>
												<p class="text-[11px] text-stone-500">
													Then reload this page: secrets go live as soon as the command finishes,
													with no redeploy step. Worker secrets take precedence over credentials
													entered above.
												</p>
											</div>
										</details>
									{/if}
								</div>
							{/if}
						</div>
						{#if setup.note}
							<p class="text-xs font-medium text-stone-500">{setup.note}</p>
						{/if}
						<a
							href={setupGuideUrl(panel)}
							target="_blank"
							rel="noreferrer"
							class="inline-block text-[13px] font-bold text-stone-900 underline"
							>Full {platformName(panel)} steps</a
						>
						{#if !buttonInstall || savedHere}
							{@render zernioCallout(panel)}
						{/if}
					{/snippet}
					<div class="space-y-4" data-testid="platform-setup-panel">
						<button
							type="button"
							onclick={backToPlatforms}
							class="text-[13px] font-bold text-stone-500 hover:text-stone-900"
							>← All platforms</button
						>
						{@render setupContent(setupPanel)}
					</div>
				{/key}
			{:else if modalForm === 'none'}
				{#if dialogErr}
					<p class="mb-3 text-sm text-red-600" role="alert">{dialogErr}</p>
				{/if}
				<div class="grid gap-3">
					{#each availablePlatforms as platform (platform.id)}
						<button
							type="button"
							class="group flex items-center justify-between rounded-[1.5rem] border border-stone-200/80 bg-white p-4 text-left shadow-sm transition-all hover:border-stone-300 hover:shadow-md"
							onclick={() => pickPlatform(platform.id)}
						>
							<div class="flex items-center gap-4">
								<span
									class="flex h-12 w-12 items-center justify-center rounded-[1rem] bg-stone-100 font-bold text-stone-600 shadow-sm transition-colors group-hover:bg-stone-200/50 group-hover:text-stone-900"
								>
									{#if platform.id === 'zernio'}
										<Plug class="h-5 w-5" />
									{:else}
										<SocialIcon platform={platform.id} className="h-5 w-5" />
									{/if}
								</span>
								<div>
									<h3 class="text-[15px] font-extrabold tracking-tight text-stone-900">
										{platform.name}
									</h3>
									<p class="mt-0.5 text-[13px] font-medium text-stone-500">
										{platform.description}
									</p>
								</div>
							</div>
							{#if needsSetup(platform.id, configured)}
								<span
									class="shrink-0 rounded-full border border-stone-200 bg-stone-50 px-3 py-1 text-[11px] font-bold tracking-tight text-stone-500"
									data-testid="needs-setup-{platform.id}">Needs setup</span
								>
							{:else}
								<div
									class="flex h-8 w-8 items-center justify-center rounded-full border border-stone-200 bg-stone-50 text-stone-500 transition-all group-hover:border-stone-900 group-hover:bg-stone-900 group-hover:text-white"
								>
									<Plus class="h-4 w-4" />
								</div>
							{/if}
						</button>
					{/each}
				</div>
				{#if (Object.keys(credentialSources) as OAuthPlatformId[]).some((id) => credentialSources[id] === 'app')}
					<p class="mt-3 text-xs font-medium text-stone-500" data-testid="saved-app-credentials">
						App credentials saved here:
						{#each (Object.keys(credentialSources) as OAuthPlatformId[]).filter((id) => credentialSources[id] === 'app') as id, index (id)}{index >
							0
								? ', '
								: ' '}<button
								type="button"
								onclick={() => showSetupPanel(id)}
								class="font-bold text-stone-900 underline">{platformName(id)}</button
							>{/each}
					</p>
				{/if}
				<div class="my-5 flex items-center gap-3" aria-hidden="true">
					<span class="h-px flex-1 bg-stone-200"></span>
					<span class="text-[11px] font-bold tracking-widest text-stone-400 uppercase">or</span>
					<span class="h-px flex-1 bg-stone-200"></span>
				</div>
				<button
					type="button"
					class="group flex w-full items-center justify-between gap-3 rounded-[1.5rem] border border-dashed border-stone-300 bg-stone-50/60 p-4 text-left transition-all hover:border-stone-400 hover:bg-white"
					onclick={() => openZernioForm()}
					data-testid="zernio-card"
				>
					<div class="flex items-center gap-4">
						<span
							class="flex h-12 w-12 items-center justify-center rounded-[1rem] bg-white text-stone-600 shadow-sm transition-colors group-hover:text-stone-900"
						>
							<Plug class="h-5 w-5" />
						</span>
						<div>
							<h3 class="text-[15px] font-extrabold tracking-tight text-stone-900">
								Connect through Zernio
							</h3>
							<p class="mt-0.5 text-[13px] font-medium text-stone-500">No developer apps needed</p>
						</div>
					</div>
					<span
						class="shrink-0 rounded-full border border-emerald-200 bg-emerald-50 px-3 py-1 text-[11px] font-bold tracking-tight text-emerald-700"
						>Free plan</span
					>
				</button>
			{:else if modalForm === 'bluesky'}
				<form onsubmit={connectBluesky} class="space-y-3">
					<button
						type="button"
						onclick={backToPlatforms}
						class="text-[13px] font-bold text-stone-500 hover:text-stone-900"
						>← All platforms</button
					>
					<h3 class="text-[17px] font-extrabold tracking-tight text-stone-900">Bluesky</h3>
					<ol class="list-decimal space-y-1 pl-4 text-xs font-medium text-stone-500">
						<li>
							Open
							<a
								href="https://bsky.app/settings/app-passwords"
								target="_blank"
								rel="noreferrer"
								class="underline">bsky.app → Settings → App passwords</a
							>
						</li>
						<li>Create an app password. Never use your main password.</li>
						<li>Paste handle + the xxxx-xxxx-xxxx-xxxx code below.</li>
					</ol>
					<input
						type="text"
						placeholder="handle.bsky.social"
						aria-label="Bluesky handle"
						bind:value={handle}
						class="w-full rounded-xl border border-stone-200/80 bg-stone-50 px-3 py-2.5 text-sm font-bold text-stone-900 focus:border-stone-400 focus:bg-white focus:outline-none pointer-coarse:text-base"
						required
					/>
					<input
						type="password"
						placeholder="App password (xxxx-xxxx-xxxx-xxxx)"
						aria-label="Bluesky app password"
						bind:value={appPassword}
						class="w-full rounded-xl border border-stone-200/80 bg-stone-50 px-3 py-2.5 text-sm font-bold text-stone-900 focus:border-stone-400 focus:bg-white focus:outline-none pointer-coarse:text-base"
						required
						autocomplete="off"
					/>
					{#if dialogErr}
						<p class="text-sm text-red-600" role="alert">{dialogErr}</p>
					{/if}
					<button
						type="submit"
						disabled={loading}
						class="w-full rounded-full bg-stone-900 py-2.5 text-[13px] font-bold text-white transition-all hover:bg-stone-800 disabled:opacity-50"
						>{loading ? 'Connecting…' : 'Connect Bluesky'}</button
					>
				</form>
			{:else if modalForm === 'telegram'}
				<form onsubmit={connectTelegram} class="space-y-3">
					<button
						type="button"
						onclick={backToPlatforms}
						class="text-[13px] font-bold text-stone-500 hover:text-stone-900"
						>← All platforms</button
					>
					<h3 class="text-[17px] font-extrabold tracking-tight text-stone-900">Telegram</h3>
					<ol class="list-decimal space-y-1 pl-4 text-xs font-medium text-stone-500">
						<li>
							Message <a
								href="https://t.me/BotFather"
								target="_blank"
								rel="noreferrer"
								class="underline">@BotFather</a
							>
							on Telegram and run <code class="font-mono">/newbot</code> to get a bot token.
						</li>
						<li>Add the bot as an administrator of your channel with Post Messages permission.</li>
						<li>Paste the bot token and your channel @username (or numeric chat ID) below.</li>
					</ol>
					<input
						type="text"
						placeholder="@mychannel or -1001234567890"
						aria-label="Telegram channel or chat ID"
						bind:value={telegramChatId}
						class="w-full rounded-xl border border-stone-200/80 bg-stone-50 px-3 py-2.5 text-sm font-bold text-stone-900 focus:border-stone-400 focus:bg-white focus:outline-none pointer-coarse:text-base"
						required
					/>
					<input
						type="password"
						placeholder="Bot token (123456789:ABC…)"
						aria-label="Telegram bot token"
						bind:value={telegramBotToken}
						class="w-full rounded-xl border border-stone-200/80 bg-stone-50 px-3 py-2.5 text-sm font-bold text-stone-900 focus:border-stone-400 focus:bg-white focus:outline-none pointer-coarse:text-base"
						required
						autocomplete="off"
					/>
					{#if dialogErr}
						<p class="text-sm text-red-600" role="alert">{dialogErr}</p>
					{/if}
					<button
						type="submit"
						disabled={loading}
						class="w-full rounded-full bg-stone-900 py-2.5 text-[13px] font-bold text-white transition-all hover:bg-stone-800 disabled:opacity-50"
						>{loading ? 'Connecting…' : 'Connect Telegram'}</button
					>
				</form>
			{:else if modalForm === 'zernio'}
				<div class="space-y-4">
					<button
						type="button"
						onclick={backToPlatforms}
						class="text-[13px] font-bold text-stone-500 hover:text-stone-900"
						>← All platforms</button
					>
					<h3 class="text-[17px] font-extrabold tracking-tight text-stone-900">Zernio</h3>
					<p class="text-xs font-medium text-stone-500">
						Zernio publishes with its own approved apps, so X, Threads, Instagram and LinkedIn
						connect without a developer app of your own, and a Bluesky account already in Zernio can
						be imported. It has a free plan (X needs a card), and posts still live and schedule
						here.
						<a
							href={zernioLink({ placement: 'accounts-dialog' })}
							target="_blank"
							rel="noreferrer"
							class="underline">About Zernio</a
						>
					</p>
					<form onsubmit={loadZernioAccounts} class="space-y-3">
						<input
							type="password"
							placeholder={zernioHasStoredKey
								? 'API key (saved — leave blank to reuse)'
								: 'Zernio API key'}
							aria-label="Zernio API key"
							bind:value={zernioApiKey}
							class="w-full rounded-xl border border-stone-200/80 bg-stone-50 px-3 py-2.5 text-sm font-bold text-stone-900 focus:border-stone-400 focus:bg-white focus:outline-none pointer-coarse:text-base"
							required={!zernioHasStoredKey}
							autocomplete="off"
						/>
						<p class="text-[11px] font-medium text-stone-500">
							Create one at <a
								href={ZERNIO_API_KEYS_URL}
								target="_blank"
								rel="noreferrer"
								class="underline">zernio.com → API keys</a
							>. It needs the publishing and accounts groups; a read-only key cannot post.
						</p>
						{#if zernioAccounts === null}
							<button
								type="submit"
								disabled={loading}
								class="w-full rounded-full bg-stone-900 py-2.5 text-[13px] font-bold text-white transition-all hover:bg-stone-800 disabled:opacity-50"
								>{loading ? 'Loading…' : 'Show my Zernio accounts'}</button
							>
						{/if}
					</form>
					{#if zernioAccounts !== null}
						{#if zernioAccounts.length === 0}
							<p class="text-xs font-medium text-stone-500">
								No X, Threads, LinkedIn or Bluesky accounts on this key yet. Connect one below.
							</p>
						{:else}
							<ul
								class="divide-y divide-stone-200/80 overflow-hidden rounded-xl border border-stone-200/80"
							>
								{#each zernioAccounts as account (account.id)}
									<li class="flex items-center gap-3 p-3 text-sm">
										<input
											type="checkbox"
											id={`zernio-${account.id}`}
											checked={account.imported || zernioSelected.includes(account.id)}
											disabled={account.imported}
											onchange={() => toggleZernioAccount(account.id)}
											class="h-4 w-4"
										/>
										<label for={`zernio-${account.id}`} class="min-w-0 flex-1 cursor-pointer">
											<span class="font-bold text-stone-900">{platformName(account.platform)}</span>
											<span class="ml-2 text-stone-500"
												>{accountLabel(account.displayName, account.handle)}</span
											>
										</label>
										{#if account.imported}
											<span class="text-[10px] font-bold tracking-widest text-emerald-700 uppercase"
												>Imported</span
											>
										{:else if account.needsReconnection}
											<span class="text-[10px] font-bold tracking-widest text-amber-700 uppercase"
												>Needs reconnect</span
											>
										{/if}
									</li>
								{/each}
							</ul>
							<button
								type="button"
								onclick={importZernioAccounts}
								disabled={loading || zernioSelected.length === 0}
								class="w-full rounded-full bg-stone-900 py-2.5 text-[13px] font-bold text-white transition-all hover:bg-stone-800 disabled:opacity-50"
								>{loading
									? 'Importing…'
									: `Import ${zernioSelected.length} account${zernioSelected.length === 1 ? '' : 's'}`}</button
							>
						{/if}
						<div class="space-y-2 rounded-xl border border-stone-200/80 bg-stone-50 p-3">
							<p class="text-xs font-bold text-stone-900">Connect a new account through Zernio</p>
							<div class="flex flex-wrap gap-2">
								<select
									aria-label="Platform"
									bind:value={zernioConnectPlatform}
									class="rounded-lg border border-stone-200/80 bg-white px-2 py-1.5 text-xs font-bold text-stone-900 pointer-coarse:text-base"
								>
									{#each ZERNIO_PLATFORMS as id (id)}
										<option value={id}>{platformName(id)}</option>
									{/each}
								</select>
								<select
									aria-label="Zernio profile"
									bind:value={zernioConnectProfile}
									class="rounded-lg border border-stone-200/80 bg-white px-2 py-1.5 text-xs font-bold text-stone-900 pointer-coarse:text-base"
								>
									{#each zernioProfiles as profile (profile.id)}
										<option value={profile.id}>{profile.name}</option>
									{/each}
								</select>
								<button
									type="button"
									disabled={loading || !zernioConnectProfile}
									onclick={() => connectThroughZernio(zernioConnectPlatform, zernioConnectProfile)}
									class="rounded-full border border-stone-300 bg-white px-4 py-1.5 text-[12px] font-bold text-stone-900 transition-colors hover:bg-stone-100 disabled:opacity-50"
									>{loading ? 'Redirecting…' : 'Connect'}</button
								>
							</div>
							<p class="text-[11px] font-medium text-stone-500">
								You authorize on the platform, come back here, and the account is imported.
							</p>
						</div>
					{/if}
					{#if dialogErr}
						<p class="text-sm text-red-600" role="alert">{dialogErr}</p>
					{/if}
				</div>
			{:else if modalForm === 'facebook_pages'}
				<form onsubmit={confirmFacebookPages} class="space-y-3" data-testid="facebook-page-picker">
					<h3 class="text-[17px] font-extrabold tracking-tight text-stone-900">
						Choose Facebook Pages
					</h3>
					<p class="text-xs font-medium text-stone-500">
						Pick which Pages you want to post to from CogSend.
					</p>
					<div class="max-h-64 space-y-1.5 overflow-y-auto">
						{#each fbPages as p (p.id)}
							<label
								class="flex cursor-pointer items-center gap-3 rounded-xl border border-stone-200/80 bg-stone-50 px-3 py-2 text-left transition-colors hover:bg-stone-100"
							>
								<input
									type="checkbox"
									checked={fbSelectedPageIds.includes(p.id)}
									onchange={() => toggleFbPage(p.id)}
									class="h-4 w-4 rounded border-stone-300 text-stone-900 focus:ring-stone-400"
								/>
								<AccountAvatar
									platform="facebook"
									displayName={p.name}
									handle={p.username ? `@${p.username}` : p.name}
									avatarUrl={p.avatarUrl}
									size={32}
								/>
								<span class="min-w-0 flex-1">
									<span class="block truncate text-sm font-bold text-stone-900">{p.name}</span>
									{#if p.username}
										<span class="block truncate text-xs text-stone-500">@{p.username}</span>
									{/if}
								</span>
							</label>
						{/each}
					</div>
					{#if dialogErr}
						<p class="text-sm text-red-600" role="alert">{dialogErr}</p>
					{/if}
					<button
						type="submit"
						disabled={loading || fbSelectedPageIds.length === 0}
						class="w-full rounded-full bg-stone-900 py-2.5 text-[13px] font-bold text-white transition-all hover:bg-stone-800 disabled:opacity-50"
					>
						{loading
							? 'Connecting…'
							: fbSelectedPageIds.length === 1
								? 'Connect 1 Page'
								: `Connect ${fbSelectedPageIds.length} Pages`}
					</button>
				</form>
			{:else if modalForm === 'linkedin_orgs'}
				<form onsubmit={confirmLinkedinOrgs} class="space-y-3" data-testid="linkedin-org-picker">
					<h3 class="text-[17px] font-extrabold tracking-tight text-stone-900">
						Choose your LinkedIn Pages
					</h3>
					<p class="text-xs font-medium text-stone-500">
						Pick which of your LinkedIn Pages CogSend should post to.
					</p>
					<div class="max-h-64 space-y-1.5 overflow-y-auto">
						{#each liOrgs as o (o.id)}
							<label
								class="flex cursor-pointer items-center gap-3 rounded-xl border border-stone-200/80 bg-stone-50 px-3 py-2 text-left transition-colors hover:bg-stone-100"
							>
								<input
									type="checkbox"
									checked={liSelectedOrgIds.includes(o.id)}
									onchange={() => toggleLiOrg(o.id)}
									class="h-4 w-4 rounded border-stone-300 text-stone-900 focus:ring-stone-400"
								/>
								<AccountAvatar
									platform="linkedin"
									displayName={o.name}
									handle={o.vanityName ?? o.name}
									avatarUrl={o.avatarUrl}
									size={32}
								/>
								<span class="min-w-0 flex-1">
									<span class="block truncate text-sm font-bold text-stone-900">{o.name}</span>
									{#if o.vanityName}
										<span class="block truncate text-xs text-stone-500">{o.vanityName}</span>
									{/if}
								</span>
							</label>
						{/each}
					</div>
					{#if dialogErr}
						<p class="text-sm text-red-600" role="alert">{dialogErr}</p>
					{/if}
					<button
						type="submit"
						disabled={loading || liSelectedOrgIds.length === 0}
						class="w-full rounded-full bg-stone-900 py-2.5 text-[13px] font-bold text-white transition-all hover:bg-stone-800 disabled:opacity-50"
					>
						{loading
							? 'Connecting…'
							: liSelectedOrgIds.length === 1
								? 'Connect 1 LinkedIn Page'
								: `Connect ${liSelectedOrgIds.length} LinkedIn Pages`}
					</button>
				</form>
			{:else}
				<form onsubmit={connectMastodon} class="space-y-3">
					<button
						type="button"
						onclick={backToPlatforms}
						class="text-[13px] font-bold text-stone-500 hover:text-stone-900"
						>← All platforms</button
					>
					<h3 class="text-[17px] font-extrabold tracking-tight text-stone-900">Mastodon</h3>
					<p class="text-xs font-medium text-stone-500">
						Enter your instance (mastodon.social, hachyderm.io, …). You'll authorize on that site.
					</p>
					<input
						type="text"
						placeholder="https://mastodon.social"
						aria-label="Mastodon instance URL"
						bind:value={instanceUrl}
						class="w-full rounded-xl border border-stone-200/80 bg-stone-50 px-3 py-2.5 text-sm font-bold text-stone-900 focus:border-stone-400 focus:bg-white focus:outline-none pointer-coarse:text-base"
						required
					/>
					{#if dialogErr}
						<p class="text-sm text-red-600" role="alert">{dialogErr}</p>
					{/if}
					<button
						type="submit"
						disabled={loading}
						class="w-full rounded-full bg-stone-900 py-2.5 text-[13px] font-bold text-white transition-all hover:bg-stone-800 disabled:opacity-50"
						>{loading ? 'Redirecting…' : 'Connect Mastodon'}</button
					>
				</form>
			{/if}
		</div>
	</div>
{/if}

<ConfirmDialog
	open={pendingDisconnect !== null}
	idPrefix="disconnect-dialog"
	title={`Disconnect ${pendingDisconnect?.label ?? 'account'}?`}
	body="Scheduled posts are removed — any drafts still waiting come back to your Drafts tab. Published history stays in Posts, and reconnecting restores the same account."
	confirmLabel="Disconnect"
	busy={disconnectBusy}
	onConfirm={() => void confirmDisconnect()}
	onCancel={() => (pendingDisconnect = null)}
/>
