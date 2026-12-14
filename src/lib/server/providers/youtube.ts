import { youtubeMediaProblems } from '#lib/domain/media-limits.js';
import {
	countGraphemes,
	YOUTUBE_MAX_CHARS,
	YOUTUBE_MAX_TITLE_CHARS,
	validateYoutubeText
} from '#lib/domain/validation/text.js';
import { singlePost } from './flatten';
import { providerFetch } from './timed-fetch';
import {
	ProviderError,
	summarizeUpstreamBody,
	unconfirmedPostError,
	type ConnectionCredentials,
	type ConnectionMeta,
	type FetchLike,
	type MediaAttachment,
	type NormalizedPost,
	type PlatformProvider,
	type PublishResult,
	type ValidationIssue
} from './types';
import { videoValidation } from './video';

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const YOUTUBE_API_BASE = 'https://www.googleapis.com/youtube/v3';
const YOUTUBE_UPLOAD_URL =
	'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status';

export const YOUTUBE_SCOPES = [
	'https://www.googleapis.com/auth/youtube.upload',
	'https://www.googleapis.com/auth/youtube.readonly'
] as const;

export type YoutubePrivacy = 'public' | 'unlisted' | 'private';

type YoutubePublishOpts = Parameters<PlatformProvider['publish']>[4];

interface GoogleErrorBody {
	error?:
		| string
		| {
				code?: number;
				message?: string;
				errors?: Array<{ reason?: string; message?: string }>;
		  };
	error_description?: string;
}

interface YoutubeChannelResponse {
	items?: Array<{
		id?: string;
		snippet?: {
			title?: string;
			customUrl?: string;
			thumbnails?: {
				high?: { url?: string };
				medium?: { url?: string };
				default?: { url?: string };
			};
		};
	}>;
}

function youtubeCallbackUri(appUrl: string): string {
	return `${appUrl.replace(/\/+$/, '')}/api/connections/youtube/callback`;
}

export function youtubeAuthorizeUrl(clientId: string, appUrl: string, state: string): string {
	const params = new URLSearchParams({
		client_id: clientId,
		redirect_uri: youtubeCallbackUri(appUrl),
		response_type: 'code',
		scope: YOUTUBE_SCOPES.join(' '),
		// Offline + consent guarantees a refresh_token even on reconnect.
		access_type: 'offline',
		prompt: 'consent',
		state
	});
	return `${GOOGLE_AUTH_URL}?${params.toString()}`;
}

export function youtubeVideoUrl(videoId: string): string {
	return `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
}

const YOUTUBE_ANGLE_BRACKETS = 'YouTube does not allow < or > in a title or description';

export function normalizeYoutubePrivacy(value: unknown): YoutubePrivacy {
	if (value === 'unlisted' || value === 'private') return value;
	return 'public';
}

/**
 * The longest whole-character prefix within `max` UTF-16 units: a plain slice
 * can split an emoji into a lone surrogate, which YouTube refuses.
 */
function cutTitle(title: string, max: number): string {
	if (title.length <= max) return title;
	let out = '';
	for (const { segment } of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(
		title
	)) {
		if (out.length + segment.length > max) break;
		out += segment;
	}
	return out.trimEnd();
}

export function deriveYoutubeTitle(text: string, explicitTitle?: string | null): string {
	const cleanExplicit = (explicitTitle ?? '').replace(/\s+/g, ' ').trim();
	if (cleanExplicit) return cutTitle(cleanExplicit, YOUTUBE_MAX_TITLE_CHARS);
	const firstLine =
		text
			.split(/\r?\n/)
			.map((l) => l.trim())
			.find(Boolean) ?? '';
	const collapsed = firstLine.replace(/\s+/g, ' ').trim();
	if (collapsed) return cutTitle(collapsed, YOUTUBE_MAX_TITLE_CHARS);
	return 'Untitled video';
}

function classifyYoutubeError(
	action: string,
	status: number,
	parsed: GoogleErrorBody | null,
	rawText: string
): ProviderError {
	let detail = summarizeUpstreamBody(rawText) || `HTTP ${status}`;
	let reasons: string[] = [];
	if (parsed) {
		if (typeof parsed.error === 'string') {
			detail = parsed.error_description
				? `${parsed.error}: ${parsed.error_description}`
				: parsed.error;
			reasons = [parsed.error];
		} else if (parsed.error && typeof parsed.error === 'object') {
			detail = parsed.error.message || detail;
			reasons = (parsed.error.errors ?? [])
				.map((e) => e.reason)
				.filter((r): r is string => Boolean(r));
		}
	}
	const message = `YouTube ${action} failed (${status}): ${detail}`;
	if (status === 401 || reasons.includes('invalid_grant') || reasons.includes('authError')) {
		return new ProviderError(message, { status, code: 'auth', detail });
	}
	if (
		status === 429 ||
		reasons.includes('quotaExceeded') ||
		reasons.includes('rateLimitExceeded') ||
		reasons.includes('userRateLimitExceeded')
	) {
		return new ProviderError(message, { status, code: 'rate_limited', detail });
	}
	if (status === 403) {
		return new ProviderError(message, { status, code: 'forbidden', detail });
	}
	if (status >= 500 || status === 408) {
		return new ProviderError(message, { status, code: 'upstream', detail });
	}
	// Any other refusal (a bad title, an upload limit) repeats on every retry.
	return new ProviderError(message, { status, code: 'forbidden', detail });
}

async function googleJson<T>(
	url: string,
	init: RequestInit,
	action: string,
	fetchImpl: FetchLike
): Promise<T> {
	const res = await fetchImpl(url, init);
	const text = await res.text();
	let parsed: (T & GoogleErrorBody) | null;
	try {
		parsed = JSON.parse(text) as T & GoogleErrorBody;
	} catch {
		parsed = null;
	}
	if (!res.ok) {
		throw classifyYoutubeError(action, res.status, parsed, text);
	}
	if (!parsed) {
		throw new ProviderError(`YouTube ${action} returned an unexpected response`, {
			status: res.status,
			code: 'upstream',
			detail: text
		});
	}
	return parsed;
}

async function fetchMyChannel(accessToken: string, fetchImpl: FetchLike) {
	const data = await googleJson<YoutubeChannelResponse>(
		`${YOUTUBE_API_BASE}/channels?part=snippet&mine=true`,
		{
			method: 'GET',
			headers: { Authorization: `Bearer ${accessToken}` }
		},
		'channel lookup',
		fetchImpl
	);
	const channel = data.items?.[0];
	if (!channel?.id) {
		throw new ProviderError(
			'No YouTube channel found on this Google account — create a YouTube channel first',
			{ status: 400 }
		);
	}
	const snippet = channel.snippet;
	const title = snippet?.title?.trim() || 'YouTube Channel';
	const customUrl = snippet?.customUrl?.trim();
	const handle = customUrl ? (customUrl.startsWith('@') ? customUrl : `@${customUrl}`) : title;
	const avatarUrl =
		snippet?.thumbnails?.high?.url ||
		snippet?.thumbnails?.medium?.url ||
		snippet?.thumbnails?.default?.url;
	return {
		channelId: channel.id,
		displayName: title,
		handle,
		avatarUrl
	};
}

export async function youtubeExchangeCode(input: {
	clientId: string;
	clientSecret: string;
	code: string;
	appUrl: string;
	fetchImpl?: FetchLike;
}) {
	const fetchImpl = input.fetchImpl ?? providerFetch;
	const tokenRes = await googleJson<{
		access_token?: string;
		refresh_token?: string;
		expires_in?: number;
		token_type?: string;
		scope?: string;
	}>(
		GOOGLE_TOKEN_URL,
		{
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				code: input.code,
				client_id: input.clientId,
				client_secret: input.clientSecret,
				redirect_uri: youtubeCallbackUri(input.appUrl),
				grant_type: 'authorization_code'
			}).toString()
		},
		'token exchange',
		fetchImpl
	);
	if (!tokenRes.access_token) {
		throw new ProviderError('YouTube token exchange returned no access token', {
			code: 'upstream'
		});
	}
	const expiresAt = tokenRes.expires_in ? Date.now() + tokenRes.expires_in * 1000 : undefined;
	const channel = await fetchMyChannel(tokenRes.access_token, fetchImpl);
	return {
		accessToken: tokenRes.access_token,
		refreshToken: tokenRes.refresh_token,
		expiresAt,
		tokenType: tokenRes.token_type || 'Bearer',
		scopes: tokenRes.scope ? tokenRes.scope.split(/\s+/) : [...YOUTUBE_SCOPES],
		channelId: channel.channelId,
		displayName: channel.displayName,
		handle: channel.handle,
		avatarUrl: channel.avatarUrl,
		maxCharacters: YOUTUBE_MAX_CHARS
	};
}

export async function youtubeRefreshToken(
	creds: ConnectionCredentials,
	fetchImpl: FetchLike = providerFetch
): Promise<ConnectionCredentials> {
	if (!creds.refreshToken || !creds.clientId || !creds.clientSecret) {
		return creds;
	}
	const expiresMs = typeof creds.expiresAt === 'number' ? creds.expiresAt : 0;
	if (expiresMs - Date.now() > 5 * 60_000) {
		return creds;
	}
	const tokenRes = await googleJson<{
		access_token?: string;
		expires_in?: number;
		token_type?: string;
	}>(
		GOOGLE_TOKEN_URL,
		{
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				client_id: creds.clientId,
				client_secret: creds.clientSecret,
				refresh_token: creds.refreshToken,
				grant_type: 'refresh_token'
			}).toString()
		},
		'token refresh',
		fetchImpl
	);
	if (!tokenRes.access_token) {
		throw new ProviderError('YouTube token refresh returned no access token', { code: 'auth' });
	}
	return {
		...creds,
		accessToken: tokenRes.access_token,
		tokenType: tokenRes.token_type || creds.tokenType || 'Bearer',
		expiresAt: tokenRes.expires_in ? Date.now() + tokenRes.expires_in * 1000 : undefined
	};
}

export async function youtubeVerify(
	creds: ConnectionCredentials,
	fetchImpl: FetchLike = providerFetch
) {
	if (!creds.accessToken) {
		throw new ProviderError('Missing YouTube access token — reconnect channel', { code: 'auth' });
	}
	return fetchMyChannel(creds.accessToken, fetchImpl);
}

function isVideo(m: MediaAttachment): boolean {
	return (m.mime || '').toLowerCase().startsWith('video/');
}

export const youtubeProvider: PlatformProvider = {
	id: 'youtube',
	capabilities: {
		maxImages: 0,
		maxImageBytes: 0,
		supportsCW: false,
		supportsVisibility: true,
		supportsThreads: false
	},
	async refreshIfNeeded(creds: ConnectionCredentials, fetchImpl: FetchLike = providerFetch) {
		return youtubeRefreshToken(creds, fetchImpl);
	},
	validate(content: NormalizedPost, meta?: ConnectionMeta): ValidationIssue[] {
		const issues: ValidationIssue[] = [];
		const flat = singlePost(content);
		const text = flat.text || '';
		const media = flat.media ?? [];

		const textCheck = validateYoutubeText(text, YOUTUBE_MAX_CHARS);
		if (!textCheck.ok && textCheck.message) {
			issues.push({ field: 'text', message: textCheck.message });
		}
		const title = content.options?.youtubeTitle?.trim();
		if (title && countGraphemes(title) > YOUTUBE_MAX_TITLE_CHARS) {
			issues.push({
				field: 'options',
				message: `YouTube title max ${YOUTUBE_MAX_TITLE_CHARS} characters`
			});
		}
		// YouTube refuses both characters in a title or description; without a
		// title of its own, the title is the description's first line.
		if (/[<>]/.test(text)) {
			issues.push({ field: 'text', message: YOUTUBE_ANGLE_BRACKETS });
		} else if (title && /[<>]/.test(title)) {
			issues.push({ field: 'options', message: YOUTUBE_ANGLE_BRACKETS });
		}

		for (const msg of youtubeMediaProblems(media)) {
			issues.push({ field: 'media', message: msg });
		}
		issues.push(...videoValidation('youtube', media, meta, 'media'));
		return issues;
	},
	async publish(
		content: NormalizedPost,
		creds: ConnectionCredentials,
		_meta?: ConnectionMeta,
		fetchImpl: FetchLike = providerFetch,
		opts?: YoutubePublishOpts
	): Promise<PublishResult> {
		if (!creds.accessToken) {
			throw new ProviderError('Missing YouTube credentials — reconnect channel', { code: 'auth' });
		}
		const flat = singlePost(content);
		const text = flat.text || '';
		const media = flat.media ?? [];
		const videos = media.filter(isVideo);
		if (videos.length !== 1 || media.length !== 1) {
			throw new ProviderError('YouTube requires exactly one video (no images)', { status: 400 });
		}
		const video = videos[0];
		if (!video.storageKey || !opts?.mediaReader) {
			throw new ProviderError('YouTube upload requires stored video reader', { status: 400 });
		}
		const opened = await opts.mediaReader.open(video.storageKey);
		if (!opened) {
			throw new ProviderError('Stored video file is missing', { status: 400 });
		}

		const title = deriveYoutubeTitle(text, content.options?.youtubeTitle);
		const privacyStatus = normalizeYoutubePrivacy(content.options?.youtubePrivacy);
		const mime = video.mime || 'video/mp4';

		const initRes = await fetchImpl(YOUTUBE_UPLOAD_URL, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${creds.accessToken}`,
				'Content-Type': 'application/json; charset=UTF-8',
				'X-Upload-Content-Type': mime,
				'X-Upload-Content-Length': String(opened.size)
			},
			body: JSON.stringify({
				snippet: {
					title,
					description: text
				},
				status: {
					privacyStatus
				}
			})
		});
		if (!initRes.ok) {
			const errText = await initRes.text();
			let parsed: GoogleErrorBody | null;
			try {
				parsed = JSON.parse(errText) as GoogleErrorBody;
			} catch {
				parsed = null;
			}
			throw classifyYoutubeError('upload init', initRes.status, parsed, errText);
		}
		const uploadUrl = initRes.headers.get('location');
		if (!uploadUrl) {
			throw new ProviderError('YouTube resumable upload did not return an upload URL', {
				code: 'upstream'
			});
		}

		let videoId: string | undefined;
		let failure: unknown;
		try {
			const uploaded = await googleJson<{ id?: string }>(
				uploadUrl,
				{
					method: 'PUT',
					headers: {
						'Content-Type': mime,
						'Content-Length': String(opened.size)
					},
					body: opened.body
				},
				'video upload',
				fetchImpl
			);
			videoId = uploaded.id;
			if (!videoId) failure = new Error('YouTube upload succeeded without returning a video ID');
		} catch (err) {
			// A refusal (bad metadata, quota) created nothing; anything else may have.
			if (err instanceof ProviderError && err.code !== 'upstream') throw err;
			failure = err;
		}
		if (!videoId) {
			const outcome = await uploadOutcome(uploadUrl, opened.size, fetchImpl);
			if (outcome === 'incomplete') throw failure;
			if (!outcome) throw unconfirmedPostError('YouTube', failure);
			videoId = outcome;
		}
		return {
			remotePostId: videoId,
			remoteUrl: youtubeVideoUrl(videoId)
		};
	}
};

/**
 * Ask the upload session how far the upload got, after a failure left it
 * unclear. A 308 with bytes still missing means no video exists, so a retry
 * (a new session) cannot post twice; a 200/201 means the video was created.
 * Anything else leaves it unknown (null).
 */
async function uploadOutcome(
	uploadUrl: string,
	size: number,
	fetchImpl: FetchLike
): Promise<string | 'incomplete' | null> {
	try {
		const res = await fetchImpl(uploadUrl, {
			method: 'PUT',
			headers: { 'Content-Range': `bytes */${size}` },
			body: ''
		});
		if (res.status === 308) {
			const received = /^bytes=0-(\d+)$/.exec(res.headers.get('range') ?? '');
			const all = received !== null && Number(received[1]) + 1 >= size;
			// Every byte arrived but the session has not answered yet: it may still finish.
			return all ? null : 'incomplete';
		}
		if (!res.ok) return null;
		const data = (await res.json().catch(() => null)) as { id?: unknown } | null;
		return typeof data?.id === 'string' && data.id ? data.id : null;
	} catch {
		return null;
	}
}
