import { FACEBOOK_MAX_IMAGE_BYTES, FACEBOOK_MAX_IMAGES } from '#lib/domain/media-limits.js';
import { FACEBOOK_MAX_CHARS, validateFacebookText } from '#lib/domain/validation/text.js';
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

type FacebookPublishOpts = Parameters<PlatformProvider['publish']>[4];

function isVideo(m: MediaAttachment): boolean {
	return (m.mime || '').toLowerCase().startsWith('video/');
}

const GRAPH_BASE = 'https://graph.facebook.com/v21.0';
const GRAPH_VIDEO_BASE = 'https://graph-video.facebook.com/v21.0';
const OAUTH_DIALOG_BASE = 'https://www.facebook.com/v21.0/dialog/oauth';

// /me/accounts hides Pages owned by a Meta business portfolio unless the token
// carries business_management.
export const FACEBOOK_SCOPES = [
	'business_management',
	'pages_show_list',
	'pages_read_engagement',
	'pages_manage_posts'
] as const;

export interface FacebookPageOption {
	id: string;
	name: string;
	username?: string;
	avatarUrl?: string;
	accessToken: string;
}

interface GraphErrorBody {
	error?: {
		message?: string;
		type?: string;
		code?: number;
		error_subcode?: number;
		is_transient?: boolean;
	};
}

interface GraphPageNode {
	id?: string;
	name?: string;
	username?: string;
	access_token?: string;
	picture?: { data?: { url?: string } };
}

function facebookCallbackUri(appUrl: string): string {
	return `${appUrl.replace(/\/+$/, '')}/api/connections/facebook/callback`;
}

export function facebookAuthorizeUrl(
	appId: string,
	appUrl: string,
	state: string,
	configId?: string | null
): string {
	const params = new URLSearchParams({
		client_id: appId,
		redirect_uri: facebookCallbackUri(appUrl),
		state,
		response_type: 'code'
	});
	// Meta: config_id "has replaced scope (which should not be used)", so a Login
	// for Business app takes its permissions from the configuration and sending
	// scope beside config_id can make the dialog reject the request. A classic
	// app has no configuration and keeps the scope parameter.
	const trimmedConfigId = configId?.trim();
	if (trimmedConfigId) {
		params.set('config_id', trimmedConfigId);
	} else {
		params.set('scope', FACEBOOK_SCOPES.join(','));
	}
	return `${OAUTH_DIALOG_BASE}?${params.toString()}`;
}

export function facebookPostUrl(pageId: string, postId: string): string {
	const parts = postId.split('_');
	if (parts.length === 2 && parts[1]) {
		return `https://www.facebook.com/${parts[0]}/posts/${parts[1]}`;
	}
	return `https://www.facebook.com/${pageId}/posts/${postId}`;
}

export function facebookVideoUrl(pageId: string, videoId: string): string {
	return `https://www.facebook.com/${pageId}/videos/${videoId}`;
}

function classifyFacebookError(
	action: string,
	status: number,
	parsed: GraphErrorBody | null,
	rawText: string
): ProviderError {
	const err = parsed?.error;
	const code = err?.code;
	const detail = err?.message || summarizeUpstreamBody(rawText) || `HTTP ${status}`;
	const marker = code ? ` [meta ${code}${err?.error_subcode ? `.${err.error_subcode}` : ''}]` : '';
	const message = `Facebook ${action} failed (${status}): ${detail}${marker}`;

	if (status === 401 || code === 190) {
		return new ProviderError(message, { status, code: 'auth', detail });
	}
	if (status === 403 || code === 200 || code === 10) {
		return new ProviderError(message, { status, code: 'forbidden', detail });
	}
	if (
		status === 429 ||
		code === 4 ||
		code === 17 ||
		code === 32 ||
		code === 613 ||
		code === 80001
	) {
		return new ProviderError(message, { status, code: 'rate_limited', detail });
	}
	// 389: Meta's fetcher could not pull a file_url, which passes like the
	// crawler failures Threads and Instagram see.
	if (status >= 500 || code === 1 || code === 2 || code === 389 || err?.is_transient === true) {
		return new ProviderError(message, { status, code: 'upstream', detail });
	}
	// Meta flags its passing failures `is_transient`; any other refusal repeats on every retry.
	return new ProviderError(message, { status, code: 'forbidden', detail });
}

/**
 * `createsPost` marks a call that publishes. The Graph API takes no
 * idempotency key, so when such a call gets no clear answer the post may
 * already be on the Page, and an automatic retry would post it twice.
 */
async function graphRequest<T>(
	url: string,
	init: RequestInit,
	action: string,
	fetchImpl: FetchLike,
	createsPost = false
): Promise<T> {
	let res: Response;
	let text: string;
	try {
		res = await fetchImpl(url, init);
		text = await res.text();
	} catch (err) {
		if (createsPost) throw unconfirmedPostError('Facebook', err);
		throw err;
	}
	let parsed: (T & GraphErrorBody) | null;
	try {
		parsed = JSON.parse(text) as T & GraphErrorBody;
	} catch {
		parsed = null;
	}
	if (!res.ok || parsed?.error) {
		const failed = classifyFacebookError(action, res.status, parsed, text);
		// A 4xx carrying a Graph error is a refusal; only a server error or Meta's
		// "unknown error" leaves open whether the post went out.
		const outcomeUnknown =
			res.status >= 500 || parsed?.error?.code === 1 || parsed?.error?.code === 2;
		if (createsPost && failed.code === 'upstream' && outcomeUnknown) {
			throw unconfirmedPostError('Facebook', failed);
		}
		throw failed;
	}
	if (!parsed) {
		const unexpected = new ProviderError(`Facebook ${action} returned an unexpected response`, {
			status: res.status,
			code: 'upstream',
			detail: text.slice(0, 600)
		});
		if (createsPost) throw unconfirmedPostError('Facebook', unexpected);
		throw unexpected;
	}
	return parsed;
}

export async function facebookExchangeCode(input: {
	appId: string;
	appSecret: string;
	code: string;
	appUrl: string;
	fetchImpl?: FetchLike;
}): Promise<{ pages: FacebookPageOption[] }> {
	const fetchImpl = input.fetchImpl ?? providerFetch;
	const tokenParams = new URLSearchParams({
		client_id: input.appId,
		client_secret: input.appSecret,
		redirect_uri: facebookCallbackUri(input.appUrl),
		code: input.code
	});
	const shortLived = await graphRequest<{ access_token?: string }>(
		`${GRAPH_BASE}/oauth/access_token?${tokenParams.toString()}`,
		{ method: 'GET' },
		'token exchange',
		fetchImpl
	);
	if (!shortLived.access_token) {
		throw new ProviderError('Facebook token exchange returned no access token', {
			code: 'upstream'
		});
	}

	// Page tokens returned from /me/accounts with a long-lived user token do
	// not expire, so exchanging once here avoids 60-day reconnect prompts.
	const longParams = new URLSearchParams({
		grant_type: 'fb_exchange_token',
		client_id: input.appId,
		client_secret: input.appSecret,
		fb_exchange_token: shortLived.access_token
	});
	const longLived = await graphRequest<{ access_token?: string }>(
		`${GRAPH_BASE}/oauth/access_token?${longParams.toString()}`,
		{ method: 'GET' },
		'long-lived token exchange',
		fetchImpl
	);
	const userToken = longLived.access_token || shortLived.access_token;

	const accountsParams = new URLSearchParams({
		fields: 'id,name,username,picture.type(large){url},access_token',
		limit: '100'
	});
	const accounts = await graphRequest<{ data?: GraphPageNode[] }>(
		`${GRAPH_BASE}/me/accounts?${accountsParams.toString()}`,
		{ method: 'GET', headers: { Authorization: `Bearer ${userToken}` } },
		'list pages',
		fetchImpl
	);

	const pages: FacebookPageOption[] = [];
	for (const node of accounts.data ?? []) {
		if (!node.id || !node.name || !node.access_token) continue;
		pages.push({
			id: node.id,
			name: node.name,
			username: node.username || undefined,
			avatarUrl: node.picture?.data?.url || undefined,
			accessToken: node.access_token
		});
	}
	return { pages };
}

export async function facebookVerifyPage(input: {
	pageId: string;
	pageAccessToken: string;
	fetchImpl?: FetchLike;
}): Promise<{ id: string; name: string; username?: string; avatarUrl?: string }> {
	const fetchImpl = input.fetchImpl ?? providerFetch;
	const params = new URLSearchParams({
		fields: 'id,name,username,picture.type(large){url}'
	});
	const data = await graphRequest<GraphPageNode>(
		`${GRAPH_BASE}/${encodeURIComponent(input.pageId)}?${params.toString()}`,
		{ method: 'GET', headers: { Authorization: `Bearer ${input.pageAccessToken}` } },
		'verify page',
		fetchImpl
	);
	if (!data.id || !data.name) {
		throw new ProviderError('Facebook page verification returned incomplete profile', {
			code: 'upstream'
		});
	}
	return {
		id: data.id,
		name: data.name,
		username: data.username || undefined,
		avatarUrl: data.picture?.data?.url || undefined
	};
}

async function readMediaBlob(
	m: MediaAttachment,
	opts: FacebookPublishOpts
): Promise<{ blob: Blob; filename: string }> {
	if (!m.storageKey || !opts?.mediaReader) {
		throw new ProviderError('Facebook media upload requires stored media reader', { status: 400 });
	}
	const opened = await opts.mediaReader.open(m.storageKey);
	if (!opened) {
		throw new ProviderError('Stored media file is missing', { status: 400 });
	}
	const buf = await new Response(opened.body).arrayBuffer();
	const mime = m.mime || 'application/octet-stream';
	const ext = mime.split('/')[1]?.replace('jpeg', 'jpg') || 'bin';
	return {
		blob: new Blob([buf], { type: mime }),
		filename: `media.${ext}`
	};
}

async function uploadPhoto(input: {
	pageId: string;
	pageToken: string;
	media: MediaAttachment;
	published: boolean;
	caption?: string;
	fetchImpl: FetchLike;
	opts?: FacebookPublishOpts;
}): Promise<{ id: string; post_id?: string }> {
	const form = new FormData();
	form.set('published', input.published ? 'true' : 'false');
	if (input.caption) form.set('caption', input.caption);
	if (input.media.alt?.trim()) form.set('alt_text_custom', input.media.alt.trim());

	if (input.media.bytes) {
		const mime = input.media.mime || 'application/octet-stream';
		const bytes = input.media.bytes;
		form.set(
			'source',
			new Blob(
				[bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer],
				{
					type: mime
				}
			),
			`media.${mime.split('/')[1]?.replace('jpeg', 'jpg') || 'bin'}`
		);
	} else if (input.opts?.mediaReader && input.media.storageKey) {
		const { blob, filename } = await readMediaBlob(input.media, input.opts);
		form.set('source', blob, filename);
	} else if (input.opts?.mediaUrlFor && input.media.storageKey) {
		const url = await input.opts.mediaUrlFor(input.media.storageKey);
		form.set('url', url);
	} else {
		throw new ProviderError('Facebook photo upload requires media reader or public URL', {
			status: 400
		});
	}

	return graphRequest<{ id: string; post_id?: string }>(
		`${GRAPH_BASE}/${encodeURIComponent(input.pageId)}/photos`,
		{
			method: 'POST',
			headers: { Authorization: `Bearer ${input.pageToken}` },
			body: form
		},
		'photo upload',
		input.fetchImpl,
		input.published
	);
}

export const facebookProvider: PlatformProvider = {
	id: 'facebook',
	capabilities: {
		maxImages: FACEBOOK_MAX_IMAGES,
		maxImageBytes: FACEBOOK_MAX_IMAGE_BYTES,
		supportsCW: false,
		supportsVisibility: false,
		supportsThreads: false
	},
	validate(content: NormalizedPost, meta?: ConnectionMeta): ValidationIssue[] {
		const issues: ValidationIssue[] = [];
		const flat = singlePost(content);
		const text = flat.text || '';
		const media = flat.media ?? [];

		if (!text.trim() && media.length === 0) {
			issues.push({ field: 'text', message: 'Post cannot be empty' });
		}
		const textCheck = validateFacebookText(text, FACEBOOK_MAX_CHARS);
		if (!textCheck.ok && textCheck.message) {
			issues.push({ field: 'text', message: textCheck.message });
		}

		issues.push(...videoValidation('facebook', media, meta, 'media'));

		const images = media.filter((m) => !isVideo(m));
		if (images.length > FACEBOOK_MAX_IMAGES) {
			issues.push({
				field: 'media',
				message: `Facebook allows up to ${FACEBOOK_MAX_IMAGES} images per post`
			});
		}
		for (const img of images) {
			if (img.size && img.size > FACEBOOK_MAX_IMAGE_BYTES) {
				issues.push({ field: 'media', message: 'Facebook image must be 10 MB or smaller' });
				break;
			}
		}

		return issues;
	},
	async publish(
		content: NormalizedPost,
		creds: ConnectionCredentials,
		meta?: ConnectionMeta,
		fetchImpl: FetchLike = providerFetch,
		opts?: FacebookPublishOpts
	): Promise<PublishResult> {
		const pageToken = creds.fbPageAccessToken ?? creds.accessToken;
		const pageId = creds.fbPageId ?? meta?.fbPageId;
		if (!pageToken || !pageId) {
			throw new ProviderError('Missing Facebook Page credentials — reconnect the account', {
				code: 'auth'
			});
		}

		const flat = singlePost(content);
		const text = flat.text || '';
		const media = flat.media ?? [];
		const videos = media.filter(isVideo);
		const images = media.filter((m) => !isVideo(m));

		if (videos.length === 1) {
			const video = videos[0];
			// Prefer file_url so Meta pulls the video directly from R2 instead of
			// buffering up to 300 MB in Worker memory.
			if (opts?.mediaUrlFor && video.storageKey) {
				const fileUrl = await opts.mediaUrlFor(video.storageKey);
				const params = new URLSearchParams({ file_url: fileUrl });
				if (text.trim()) params.set('description', text);
				const data = await graphRequest<{ id: string }>(
					`${GRAPH_VIDEO_BASE}/${encodeURIComponent(pageId)}/videos`,
					{
						method: 'POST',
						headers: {
							Authorization: `Bearer ${pageToken}`,
							'Content-Type': 'application/x-www-form-urlencoded'
						},
						body: params.toString()
					},
					'video publish',
					fetchImpl,
					true
				);
				return {
					remotePostId: data.id,
					remoteUrl: facebookVideoUrl(pageId, data.id)
				};
			}
			const { blob, filename } = await readMediaBlob(video, opts);
			const form = new FormData();
			form.set('source', blob, filename);
			if (text.trim()) form.set('description', text);
			const data = await graphRequest<{ id: string }>(
				`${GRAPH_VIDEO_BASE}/${encodeURIComponent(pageId)}/videos`,
				{
					method: 'POST',
					headers: { Authorization: `Bearer ${pageToken}` },
					body: form
				},
				'video publish',
				fetchImpl,
				true
			);
			return {
				remotePostId: data.id,
				remoteUrl: facebookVideoUrl(pageId, data.id)
			};
		}

		if (images.length === 1) {
			const data = await uploadPhoto({
				pageId,
				pageToken,
				media: images[0],
				published: true,
				caption: text.trim() ? text : undefined,
				fetchImpl,
				opts
			});
			const remotePostId = data.post_id || data.id;
			return {
				remotePostId,
				remoteUrl: facebookPostUrl(pageId, remotePostId)
			};
		}

		if (images.length > 1) {
			const photoIds: string[] = [];
			for (const img of images) {
				const uploaded = await uploadPhoto({
					pageId,
					pageToken,
					media: img,
					published: false,
					fetchImpl,
					opts
				});
				photoIds.push(uploaded.id);
			}
			const params = new URLSearchParams();
			if (text.trim()) params.set('message', text);
			params.set('attached_media', JSON.stringify(photoIds.map((id) => ({ media_fbid: id }))));
			const data = await graphRequest<{ id: string }>(
				`${GRAPH_BASE}/${encodeURIComponent(pageId)}/feed`,
				{
					method: 'POST',
					headers: {
						Authorization: `Bearer ${pageToken}`,
						'Content-Type': 'application/x-www-form-urlencoded'
					},
					body: params.toString()
				},
				'multi-photo publish',
				fetchImpl,
				true
			);
			return {
				remotePostId: data.id,
				remoteUrl: facebookPostUrl(pageId, data.id)
			};
		}

		const params = new URLSearchParams({ message: text });
		const data = await graphRequest<{ id: string }>(
			`${GRAPH_BASE}/${encodeURIComponent(pageId)}/feed`,
			{
				method: 'POST',
				headers: {
					Authorization: `Bearer ${pageToken}`,
					'Content-Type': 'application/x-www-form-urlencoded'
				},
				body: params.toString()
			},
			'publish',
			fetchImpl,
			true
		);
		return {
			remotePostId: data.id,
			remoteUrl: facebookPostUrl(pageId, data.id)
		};
	}
};
