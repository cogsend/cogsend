import { extractFirstUrl } from '#lib/domain/links.js';
import { validateLinkedinText } from '#lib/domain/validation/text.js';
import { fetchOgImage } from '../opengraph';
import { fetchLinkCard } from '../x-post-preview';
import { singlePost } from './flatten';
import type {
	ConnectionCredentials,
	ConnectionMeta,
	FetchLike,
	MediaAttachment,
	NormalizedPost,
	PlatformProvider,
	PublishResult,
	ValidationIssue
} from './types';
import {
	mediaByteLength,
	processingError,
	ProviderError,
	providerErrorForStatus,
	resumedVideoState,
	summarizeUpstreamBody,
	unconfirmedPostError
} from './types';
import {
	PART_UPLOAD_MS,
	pollVideo,
	readVideoSlice,
	requireMediaReader,
	storedVideoSize,
	videoValidation
} from './video';
import { LINKEDIN_MAX_IMAGE_BYTES, LINKEDIN_MAX_IMAGES } from '#lib/domain/media-limits.js';
import { LINKEDIN_ORG_CALLBACK_PATH } from '#lib/domain/platform-setup.js';
import { providerFetch } from './timed-fetch';

export const LINKEDIN_MAX_CHARS = 3000;
export { LINKEDIN_MAX_IMAGE_BYTES, LINKEDIN_MAX_IMAGES } from '#lib/domain/media-limits.js';
export const LINKEDIN_VIDEO_MIMES = ['video/mp4'];
// LinkedIn versions are YYYYMM and each is supported for at least a year from
// its release, so 202609 is good until at least September 2027. Bump it before
// then (changelog: learn.microsoft.com/linkedin/marketing/integrations/recent-changes).
export const LINKEDIN_VERSION = '202609';
const REFRESH_SKEW_MS = 7 * 24 * 60 * 60 * 1000;

// The Community Management API must be the only product on an app, so page
// posting runs on a second app and authorizes with organization scopes only.
// The member scopes (openid/profile/email/w_member_social) are what LinkedIn
// rejects pre-consent on an app that does not carry those products, so the two
// flows never share a scope set.
export const LINKEDIN_ORG_SCOPES = [
	'r_organization_social',
	'w_organization_social',
	'rw_organization_admin'
] as const;
// Sourced from the domain so the org authorize URL and the redirect URI the
// setup text tells the operator to register are literally the same constant.
export { LINKEDIN_ORG_CALLBACK_PATH };

function authorUrn(creds: ConnectionCredentials, meta?: ConnectionMeta): string {
	const organization = meta?.organizationUrn;
	if (organization)
		return organization.startsWith('urn:li:organization:')
			? organization
			: `urn:li:organization:${organization}`;
	const urn = creds.personUrn || meta?.personUrn;
	if (urn) return urn.startsWith('urn:li:person:') ? urn : `urn:li:person:${urn}`;
	const sub = creds.openIdSub;
	if (sub) return `urn:li:person:${sub}`;
	throw new ProviderError('LinkedIn credentials require personUrn (reconnect account)', {
		code: 'auth'
	});
}

/**
 * `commentary` is LinkedIn "little" text: `\ | { } @ [ ] ( ) < > # * _ ~` are
 * markup, and LinkedIn requires every one of them backslash-escaped even when
 * no mention or template is meant. Unescaped, a single `(` truncates the rest of
 * the post. See https://learn.microsoft.com/linkedin/marketing/community-management/shares/little-text-format
 *
 * A `#` that starts a word is the one exception: `#word` is little's own
 * hashtag element, so escaping it would turn every hashtag into plain text.
 */
export function escapeLittleText(text: string): string {
	return text.replace(/[\\|{}@[\]()<>#*_~]/g, (ch, offset: number) => {
		if (ch === '#') {
			const before = offset === 0 ? '' : text[offset - 1];
			const after = text[offset + 1] ?? '';
			if ((before === '' || /\s/.test(before)) && /[\p{L}\p{N}]/u.test(after)) return ch;
		}
		return `\\${ch}`;
	});
}

/** LinkedIn caps alt text at 4,086 characters; blank means none. */
const LINKEDIN_MAX_ALT_TEXT = 4086;

function linkedinAltText(m: MediaAttachment | undefined): string | undefined {
	const alt = m?.alt?.trim();
	return alt ? alt.slice(0, LINKEDIN_MAX_ALT_TEXT) : undefined;
}

async function loadBytes(m: MediaAttachment): Promise<Uint8Array> {
	if (m.bytes) return m.bytes;
	throw new Error('Media requires bytes');
}

// Best-effort public link: LinkedIn has no deterministic permalink API, but
// /feed/update/{urn} resolves for shares. May change if the post is edited.
export function linkedinPostUrl(urn: string): string | null {
	if (!urn) return null;
	return `https://www.linkedin.com/feed/update/${encodeURIComponent(urn)}/`;
}

function restHeaders(token: string): Record<string, string> {
	return {
		Authorization: `Bearer ${token}`,
		'LinkedIn-Version': LINKEDIN_VERSION,
		'X-Restli-Protocol-Version': '2.0.0',
		'Content-Type': 'application/json'
	};
}

// The Images API initializeUpload schema is owner-only (plus optional
// mediaLibraryMetadata). fileSizeBytes/uploadCaptions/uploadThumbnail belong
// to the Videos API — LinkedIn rejects them here with a 400 param validation
// error ("/fileSizeBytes :: unrecognized field found but not allowed").
async function initializeImageUpload(
	token: string,
	ownerUrn: string,
	fetchImpl: FetchLike
): Promise<{ uploadUrl: string; imageUrn: string }> {
	const res = await fetchImpl('https://api.linkedin.com/rest/images?action=initializeUpload', {
		method: 'POST',
		headers: restHeaders(token),
		body: JSON.stringify({
			initializeUploadRequest: {
				owner: ownerUrn
			}
		})
	});
	if (!res.ok)
		throw Object.assign(
			new Error(`LinkedIn image init failed (${res.status}): ${(await res.text()).slice(0, 300)}`),
			{ status: res.status }
		);
	const data = (await res.json()) as {
		value?: { uploadUrl?: string; image?: string };
	};
	const uploadUrl = data.value?.uploadUrl;
	const imageUrn = data.value?.image;
	if (!uploadUrl || !imageUrn) throw new Error('LinkedIn image init returned no uploadUrl/image');
	return { uploadUrl, imageUrn };
}

interface VideoInstruction {
	url: string;
	firstByte: number;
	lastByte: number;
}

// The init response names the instruction list `uploadUrls` or
// `uploadInstructions`, with string or {uploadUrl, firstByte, lastByte}
// entries depending on API version — accept every documented shape.
function normalizeVideoInstructions(value: unknown, fileSize: number): VideoInstruction[] {
	const list = (value as Record<string, unknown> | null) ?? {};
	if (typeof list.uploadUrl === 'string' && list.uploadUrl) {
		return [{ url: list.uploadUrl, firstByte: 0, lastByte: fileSize - 1 }];
	}
	const raw = (list.uploadUrls ?? list.uploadInstructions ?? []) as unknown[];
	const out: VideoInstruction[] = [];
	for (const entry of raw) {
		if (typeof entry === 'string' && entry) {
			out.push({ url: entry, firstByte: 0, lastByte: fileSize - 1 });
		} else if (entry && typeof entry === 'object') {
			const e = entry as Record<string, unknown>;
			const url =
				typeof e.uploadUrl === 'string' ? e.uploadUrl : typeof e.url === 'string' ? e.url : '';
			if (!url) continue;
			const first = typeof e.firstByte === 'number' ? e.firstByte : 0;
			const last = typeof e.lastByte === 'number' ? e.lastByte : fileSize - 1;
			out.push({ url, firstByte: first, lastByte: last });
		}
	}
	// Validate server-supplied ranges: sorted, in-bounds, gapless, full cover.
	// A gap/overlap would upload a corrupt file or slice OOB memory.
	out.sort((a, b) => a.firstByte - b.firstByte);
	let cursor = 0;
	for (const inst of out) {
		if (
			!Number.isInteger(inst.firstByte) ||
			!Number.isInteger(inst.lastByte) ||
			inst.firstByte < 0 ||
			inst.lastByte >= fileSize ||
			inst.lastByte < inst.firstByte ||
			inst.firstByte !== cursor
		) {
			throw new Error('LinkedIn video init returned invalid upload instructions');
		}
		cursor = inst.lastByte + 1;
	}
	if (out.length > 0 && cursor !== fileSize) {
		throw new Error('LinkedIn video init returned incomplete upload instructions');
	}
	return out;
}

interface VideoUploadState {
	videoUrn: string;
	uploadToken: string;
	instructions: VideoInstruction[];
	thumbnailUrl?: string;
	/** ETags of the parts sent so far, in order. */
	etags: string[];
	thumbnailSent?: boolean;
	finalized?: boolean;
}

function videoUploadState(value: Record<string, unknown> | null): VideoUploadState | null {
	if (!value) return null;
	const v = value as Partial<VideoUploadState>;
	if (
		typeof v.videoUrn !== 'string' ||
		typeof v.uploadToken !== 'string' ||
		!Array.isArray(v.instructions) ||
		!Array.isArray(v.etags)
	) {
		return null;
	}
	return v as VideoUploadState;
}

async function initializeVideoUpload(
	token: string,
	ownerUrn: string,
	fileSize: number,
	withThumbnail: boolean,
	fetchImpl: FetchLike
): Promise<VideoUploadState> {
	const res = await fetchImpl('https://api.linkedin.com/rest/videos?action=initializeUpload', {
		method: 'POST',
		headers: restHeaders(token),
		body: JSON.stringify({
			initializeUploadRequest: {
				owner: ownerUrn,
				fileSizeBytes: fileSize,
				uploadCaptions: false,
				uploadThumbnail: withThumbnail
			}
		})
	});
	if (!res.ok)
		throw Object.assign(
			new Error(`LinkedIn video init failed (${res.status}): ${(await res.text()).slice(0, 300)}`),
			{ status: res.status }
		);
	const data = (await res.json()) as {
		value?: {
			uploadUrl?: string;
			uploadUrls?: unknown;
			uploadInstructions?: unknown;
			uploadToken?: string;
			video?: string;
			thumbnailUploadUrl?: string;
		};
	};
	const value = data.value ?? {};
	const instructions = normalizeVideoInstructions(value, fileSize);
	const videoUrn = value.video ?? '';
	const uploadToken = value.uploadToken ?? '';
	if (!videoUrn || instructions.length === 0) {
		throw new Error('LinkedIn video init returned no upload instructions');
	}
	return {
		videoUrn,
		uploadToken,
		instructions,
		...(value.thumbnailUploadUrl ? { thumbnailUrl: value.thumbnailUploadUrl } : {}),
		etags: []
	};
}

/**
 * An upload URL carries its own signature, not the member's token, so a 401
 * or 403 from it means the URL went stale, never that the account needs
 * reconnecting. The retry starts the upload again to get fresh URLs.
 */
async function presignedUploadError(prefix: string, res: Response): Promise<ProviderError> {
	const body = await res.text();
	const contentType = res.headers.get('content-type');
	if (res.status === 401 || res.status === 403) {
		return new ProviderError(
			`${prefix} failed (${res.status}): ${summarizeUpstreamBody(body, contentType)}`,
			{ status: res.status, code: 'upstream', dropPending: true }
		);
	}
	return providerErrorForStatus(prefix, res.status, body, {
		contentType,
		retryAfter: res.headers.get('retry-after')
	});
}

async function uploadVideoPart(
	slice: Uint8Array,
	url: string,
	mime: string,
	fetchImpl: FetchLike
): Promise<string> {
	const res = await fetchImpl(url, {
		method: 'PUT',
		headers: { 'Content-Type': mime },
		body: slice as unknown as BodyInit
	});
	if (!res.ok) throw await presignedUploadError('LinkedIn video part upload', res);
	// Headers.get is case-insensitive; a missing ETag means finalize would
	// fail opaquely — throw here with context instead of pushing ''.
	const etag = res.headers.get('ETag');
	if (!etag) throw new Error('LinkedIn video part upload returned no ETag');
	return etag.replace(/^"|"$/g, '');
}

async function finalizeVideoUpload(
	token: string,
	videoUrn: string,
	uploadToken: string,
	uploadedPartIds: string[],
	fetchImpl: FetchLike
): Promise<void> {
	const res = await fetchImpl('https://api.linkedin.com/rest/videos?action=finalizeUpload', {
		method: 'POST',
		headers: restHeaders(token),
		body: JSON.stringify({
			finalizeUploadRequest: {
				video: videoUrn,
				uploadToken,
				uploadedPartIds
			}
		})
	});
	if (!res.ok)
		throw Object.assign(
			new Error(
				`LinkedIn video finalize failed (${res.status}): ${(await res.text()).slice(0, 300)}`
			),
			{ status: res.status }
		);
}

/** AVAILABLE, PROCESSING, WAITING_UPLOAD or PROCESSING_FAILED; null when unreadable. */
async function videoStatus(
	token: string,
	videoUrn: string,
	fetchImpl: FetchLike
): Promise<string | null> {
	try {
		const res = await fetchImpl(
			`https://api.linkedin.com/rest/videos/${encodeURIComponent(videoUrn)}`,
			{ headers: restHeaders(token) }
		);
		if (!res.ok) return null;
		const data = (await res.json()) as { status?: unknown };
		return typeof data.status === 'string' ? data.status : null;
	} catch {
		return null;
	}
}

// Calls kept back for the status check, the post and publish.ts's own writes.
const VIDEO_RESERVE_CALLS = 8;
const VIDEO_STATUS_POLLS = 4;
const VIDEO_STATUS_POLL_MS = 3000;

/**
 * Upload, finalize and wait for a video, across as many runs as it takes:
 * each part is read from storage as it is sent (a 300 MB file never sits in
 * memory), and the run parks with the parts sent so far when the request is
 * about to run out of calls or LinkedIn is still processing.
 */
async function readyVideo(
	video: MediaAttachment,
	token: string,
	owner: string,
	fetchImpl: FetchLike,
	opts: Parameters<PlatformProvider['publish']>[4]
): Promise<string> {
	if (!video.storageKey) throw new Error('LinkedIn video is missing its storage key');
	const storageKey = video.storageKey;
	const reader = requireMediaReader(opts?.mediaReader);
	const callsLeft = opts?.callsLeft ?? (() => Infinity);
	const timeLeft = opts?.timeLeft ?? (() => Infinity);
	let state = videoUploadState(resumedVideoState(opts?.resume, 0, storageKey));
	const park = (current: VideoUploadState, retryAfterMs: number): never => {
		throw processingError(
			'LinkedIn',
			{ segment: 0, storageKey, state: current as unknown as Record<string, unknown> },
			retryAfterMs
		);
	};
	if (!state) {
		const size = await storedVideoSize(reader, storageKey);
		state = await initializeVideoUpload(token, owner, size, Boolean(video.coverKey), fetchImpl);
	}
	while (state.etags.length < state.instructions.length) {
		// A part is a storage read and an upload.
		if (callsLeft() < VIDEO_RESERVE_CALLS + 2 || timeLeft() < PART_UPLOAD_MS) park(state, 15_000);
		const inst = state.instructions[state.etags.length];
		const slice = await readVideoSlice(reader, storageKey, inst.firstByte, inst.lastByte);
		const etag = await uploadVideoPart(slice, inst.url, video.mime, fetchImpl);
		state = { ...state, etags: [...state.etags, etag] };
	}
	if (!state.finalized) {
		// A chosen cover goes before finalize, or LinkedIn keeps its own frame;
		// a failed upload is not worth failing the post over.
		if (state.thumbnailUrl && video.coverKey && !state.thumbnailSent) {
			if (callsLeft() < VIDEO_RESERVE_CALLS + 3) park(state, 15_000);
			try {
				const coverSize = await reader.size(video.coverKey);
				const cover = coverSize ? await reader.getRange(video.coverKey, 0, coverSize - 1) : null;
				if (cover) {
					await fetchImpl(state.thumbnailUrl, {
						method: 'PUT',
						headers: { 'Content-Type': 'image/jpeg' },
						body: cover as unknown as BodyInit
					});
				}
			} catch {
				/* keep LinkedIn's frame */
			}
			state = { ...state, thumbnailSent: true };
		}
		if (callsLeft() < VIDEO_RESERVE_CALLS + 1) park(state, 15_000);
		await finalizeVideoUpload(token, state.videoUrn, state.uploadToken, state.etags, fetchImpl);
		state = { ...state, finalized: true };
	}
	const videoUrn = state.videoUrn;
	const ready = await pollVideo(
		{
			polls: VIDEO_STATUS_POLLS,
			delayMs: VIDEO_STATUS_POLL_MS,
			reserve: VIDEO_RESERVE_CALLS,
			callsLeft,
			timeLeft
		},
		async () => {
			const status = await videoStatus(token, videoUrn, fetchImpl);
			if (status === 'AVAILABLE') return videoUrn;
			if (status === 'PROCESSING_FAILED') {
				throw new ProviderError('LinkedIn could not process the video — attach it again', {
					code: 'forbidden'
				});
			}
			return null;
		}
	);
	return ready ?? park(state, 30_000);
}

async function putImageBytes(
	uploadUrl: string,
	bytes: Uint8Array,
	mime: string,
	fetchImpl: FetchLike
): Promise<void> {
	const res = await fetchImpl(uploadUrl, {
		method: 'PUT',
		headers: { 'Content-Type': mime },
		body: bytes as unknown as BodyInit
	});
	if (!res.ok) throw await presignedUploadError('LinkedIn image upload', res);
}

async function resolveArticleCard(
	text: string,
	owner: string,
	token: string,
	fetchImpl: FetchLike
): Promise<{ source: string; title: string; description: string; thumbnail?: string } | undefined> {
	// LinkedIn does NOT scrape URLs (docs). Text-only posts with a URL need an
	// explicit article; image/video posts must NOT attach one (content is one-of).
	const url = extractFirstUrl(text || '');
	if (!url) return undefined;
	let og;
	try {
		og = await fetchLinkCard(url, fetchImpl);
	} catch {
		return undefined;
	}
	const title = (og.title || og.siteName || url).slice(0, 200);
	const description = (og.description || og.title || url).slice(0, 1000);
	if (!title) return undefined;
	let thumbnail: string | undefined;
	if (og.image) {
		try {
			const img = await fetchOgImage(og.image, fetchImpl);
			// Images API: JPEG/PNG/GIF, max 8MB. WebP rejected — skip thumb, keep card.
			const okMime = img && ['image/jpeg', 'image/png', 'image/gif'].includes(img.mime);
			if (img && okMime && img.bytes.length <= LINKEDIN_MAX_IMAGE_BYTES) {
				const init = await initializeImageUpload(token, owner, fetchImpl);
				await putImageBytes(init.uploadUrl, img.bytes, img.mime, fetchImpl);
				thumbnail = init.imageUrn;
			}
		} catch {
			// Thumb optional.
		}
	}
	return { source: url, title, description, ...(thumbnail ? { thumbnail } : {}) };
}

export const linkedinProvider: PlatformProvider = {
	id: 'linkedin',
	capabilities: {
		maxImages: LINKEDIN_MAX_IMAGES,
		maxImageBytes: LINKEDIN_MAX_IMAGE_BYTES,
		supportsCW: false,
		supportsVisibility: false,
		supportsThreads: false
	},

	validate(content: NormalizedPost, meta?: ConnectionMeta): ValidationIssue[] {
		const issues: ValidationIssue[] = [];
		// Validate the flattened single post: LinkedIn combines every thread
		// segment into one post, so limits apply to the joined text and the
		// combined media rather than per segment.
		const { text, media } = singlePost(content);
		if (!text && media.length === 0) {
			issues.push({ field: 'text', message: 'Segment needs text or media', code: 'empty' });
		}
		const check = validateLinkedinText(text, LINKEDIN_MAX_CHARS);
		if (!check.ok) {
			issues.push({ field: 'text', message: check.message || 'Text too long', code: 'max_length' });
		}
		const videos = media.filter((m) => (m.mime || '').toLowerCase().startsWith('video/'));
		const images = media.filter((m) => !(m.mime || '').toLowerCase().startsWith('video/'));
		if (images.length > LINKEDIN_MAX_IMAGES) {
			issues.push({
				field: 'media',
				message: `LinkedIn allows max ${LINKEDIN_MAX_IMAGES} images`,
				code: 'max_images'
			});
		}
		if (videos.length > 1) {
			issues.push({
				field: 'media',
				message: 'LinkedIn allows one video per post',
				code: 'max_videos'
			});
		}
		if (videos.length > 0 && images.length > 0) {
			issues.push({
				field: 'media',
				message: 'LinkedIn video posts cannot include images',
				code: 'video_with_images'
			});
		}
		for (const m of videos) {
			if (!LINKEDIN_VIDEO_MIMES.includes((m.mime || '').toLowerCase())) {
				issues.push({ field: 'media', message: 'LinkedIn video must be MP4', code: 'mime' });
			}
		}
		if (videos.length === 1 && images.length === 0) {
			issues.push(...videoValidation('linkedin', media, meta, 'media'));
		}
		for (const m of images) {
			if (mediaByteLength(m) > LINKEDIN_MAX_IMAGE_BYTES) {
				issues.push({
					field: 'media',
					message: 'LinkedIn allows max 8MB per image',
					code: 'max_image_bytes'
				});
			}
			if (m.mime === 'image/webp') {
				issues.push({
					field: 'media',
					message: 'LinkedIn does not accept WebP — use JPEG, PNG, or GIF',
					code: 'mime'
				});
			}
		}
		return issues;
	},

	async publish(content, creds, meta, fetchImpl = providerFetch, opts): Promise<PublishResult> {
		// A checkpoint from an earlier attempt means the post went out (below);
		// only recording it failed. Posting again would publish it twice.
		const resumed = opts?.resume?.segmentIds;
		if (resumed?.length) {
			return {
				remotePostId: resumed[0] || undefined,
				remoteUrl: opts?.resume?.remoteUrl || undefined
			};
		}
		if (!creds.accessToken)
			throw new ProviderError('LinkedIn credentials require accessToken (reconnect)', {
				code: 'auth'
			});
		const owner = authorUrn(creds, meta);
		const { text, media } = singlePost(content);
		if (!text && media.length === 0) throw new Error('Segment needs text or media');

		const token = creds.accessToken;
		const videos = media.filter((m) => (m.mime || '').toLowerCase().startsWith('video/'));
		const images = media.filter((m) => !(m.mime || '').toLowerCase().startsWith('video/'));
		if (images.length > LINKEDIN_MAX_IMAGES)
			throw new Error(`LinkedIn allows max ${LINKEDIN_MAX_IMAGES} images`);
		if (videos.length > 1) throw new Error('LinkedIn allows one video per post');
		if (videos.length > 0 && images.length > 0) {
			throw new Error('LinkedIn video posts cannot include images');
		}
		let videoUrn: string | null = null;
		if (videos.length === 1) {
			const video = videos[0];
			if (!LINKEDIN_VIDEO_MIMES.includes((video.mime || '').toLowerCase())) {
				throw new Error('LinkedIn video must be MP4');
			}
			videoUrn = await readyVideo(video, token, owner, fetchImpl, opts);
		}
		const imageUrns: string[] = [];
		for (const m of images) {
			const bytes = await loadBytes(m);
			if (bytes.length > LINKEDIN_MAX_IMAGE_BYTES)
				throw new Error('LinkedIn allows max 8MB per image');
			const { uploadUrl, imageUrn } = await initializeImageUpload(token, owner, fetchImpl);
			await putImageBytes(uploadUrl, bytes, m.mime, fetchImpl);
			imageUrns.push(imageUrn);
		}

		const body: Record<string, unknown> = {
			author: owner,
			commentary: escapeLittleText(text),
			visibility: 'PUBLIC',
			distribution: {
				feedDistribution: 'MAIN_FEED',
				targetEntities: [],
				thirdPartyDistributionChannels: []
			},
			lifecycleState: 'PUBLISHED',
			isReshareDisabledByAuthor: false
		};
		if (videoUrn) {
			body.content = { media: { id: videoUrn } };
		} else if (imageUrns.length === 1) {
			body.content = { media: { id: imageUrns[0], altText: linkedinAltText(images[0]) } };
		} else if (imageUrns.length > 1) {
			body.content = {
				multiImage: {
					images: imageUrns.map((id, i) => ({ id, altText: linkedinAltText(images[i]) }))
				}
			};
		} else {
			// No media: attach article card so the link unfurls with OG image.
			try {
				const article = await resolveArticleCard(text, owner, token, fetchImpl);
				if (article) body.content = { article };
			} catch {
				// Card optional — text-only post still publishes.
			}
		}

		let res: Response;
		try {
			res = await fetchImpl('https://api.linkedin.com/rest/posts', {
				method: 'POST',
				headers: restHeaders(token),
				body: JSON.stringify(body)
			});
		} catch (err) {
			throw unconfirmedPostError('LinkedIn', err);
		}
		if (!res.ok) {
			const failed = Object.assign(
				new Error(`LinkedIn post failed (${res.status}): ${(await res.text()).slice(0, 300)}`),
				{ status: res.status }
			);
			// A server error says nothing about how far the post got.
			throw res.status >= 500 ? unconfirmedPostError('LinkedIn', failed) : failed;
		}
		const restId = res.headers.get('x-restli-id') || res.headers.get('X-Restli-Id');
		const data = (await res.json().catch(() => ({}))) as { id?: unknown; urn?: unknown };
		const candidate = restId || data.id || data.urn;
		const urn = typeof candidate === 'string' && candidate.trim() ? candidate : null;
		if (!urn) {
			// The post went out; only its id is missing. Recording the timestamp
			// as the id (which this used to do) invents a value that looks real
			// and can never match the platform, so leave it empty and say so.
			console.error('[linkedin] post accepted without an id; no permalink will be recorded');
		}
		const remoteUrl = urn ? (linkedinPostUrl(urn) ?? undefined) : undefined;
		// Recorded the moment the post exists: if the write that marks the row
		// published is lost, the next attempt resumes from here (above).
		await opts?.checkpoint?.({ segmentIds: [urn ?? ''], remoteUrl: remoteUrl ?? null });
		return { remotePostId: urn ?? undefined, remoteUrl };
	},

	refreshImpossibleReason(creds): string | null {
		if (creds.refreshToken && creds.clientId && creds.clientSecret) return null;
		// Refresh tokens are only issued to approved Marketing Developer Platform
		// apps, so most connections have none and live on a 60-day access token.
		// That token keeps working until it expires: only a token that has
		// actually run out makes a publish pointless.
		if (!creds.expiresAt || creds.expiresAt > Date.now()) return null;
		return 'LinkedIn token expired and cannot be refreshed — reconnect';
	},

	async refreshIfNeeded(creds, fetchImpl = providerFetch): Promise<ConnectionCredentials> {
		if (!creds.refreshToken || !creds.clientId || !creds.clientSecret) return creds;
		if (creds.expiresAt && creds.expiresAt - Date.now() > REFRESH_SKEW_MS) return creds;
		const body = new URLSearchParams({
			grant_type: 'refresh_token',
			refresh_token: creds.refreshToken,
			client_id: creds.clientId,
			client_secret: creds.clientSecret
		});
		const res = await fetchImpl('https://www.linkedin.com/oauth/v2/accessToken', {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body
		});
		if (!res.ok) {
			// Auth rejection (revoked/rotated refresh token): fail loud with 401
			// so publish marks the connection expired. Transients (429/5xx)
			// return creds so the attempt proceeds with the current token.
			if (res.status === 400 || res.status === 401 || res.status === 403) {
				throw new ProviderError(`LinkedIn token refresh rejected (${res.status}) — reconnect`, {
					status: 401,
					code: 'auth'
				});
			}
			return creds;
		}
		const data = (await res.json()) as {
			access_token?: string;
			refresh_token?: string;
			expires_in?: number;
		};
		if (!data.access_token) {
			throw new ProviderError('LinkedIn token refresh returned no token — reconnect', {
				status: 401,
				code: 'auth'
			});
		}
		return {
			...creds,
			accessToken: data.access_token,
			refreshToken: data.refresh_token || creds.refreshToken,
			expiresAt: data.expires_in ? Date.now() + data.expires_in * 1000 : creds.expiresAt
		};
	}
};

// --- OAuth helpers ---

export function linkedinAuthorizeUrl(
	clientId: string,
	appUrl: string,
	state: string,
	scopes = ['openid', 'profile', 'email', 'w_member_social'],
	callbackPath = '/api/connections/linkedin/callback'
): string {
	const redirect = `${appUrl.replace(/\/$/, '')}${callbackPath}`;
	const params = new URLSearchParams({
		response_type: 'code',
		client_id: clientId,
		redirect_uri: redirect,
		scope: scopes.join(' '),
		state
	});
	return `https://www.linkedin.com/oauth/v2/authorization?${params.toString()}`;
}

export async function linkedinExchangeCode(
	args: {
		clientId: string;
		clientSecret: string;
		code: string;
		appUrl: string;
	},
	fetchImpl: FetchLike = providerFetch
): Promise<ConnectionCredentials & ConnectionMeta> {
	const redirect = `${args.appUrl.replace(/\/$/, '')}/api/connections/linkedin/callback`;
	const body = new URLSearchParams({
		grant_type: 'authorization_code',
		code: args.code,
		client_id: args.clientId,
		client_secret: args.clientSecret,
		redirect_uri: redirect
	});
	const tokRes = await fetchImpl('https://www.linkedin.com/oauth/v2/accessToken', {
		method: 'POST',
		headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
		body
	});
	if (!tokRes.ok)
		throw Object.assign(
			new Error(
				`LinkedIn token exchange failed (${tokRes.status}): ${(await tokRes.text()).slice(0, 300)}`
			),
			{ status: tokRes.status }
		);
	const tok = (await tokRes.json()) as {
		access_token: string;
		refresh_token?: string;
		expires_in?: number;
		scope?: string;
	};

	const meRes = await fetchImpl('https://api.linkedin.com/v2/userinfo', {
		headers: { Authorization: `Bearer ${tok.access_token}` }
	});
	if (!meRes.ok)
		throw Object.assign(
			new Error(
				`LinkedIn userinfo failed (${meRes.status}): ${(await meRes.text()).slice(0, 300)}`
			),
			{ status: meRes.status }
		);
	const me = (await meRes.json()) as {
		sub?: string;
		name?: string;
		email?: string;
		picture?: string;
	};
	if (!me.sub) throw new Error('LinkedIn userinfo returned no sub');
	const personUrn = `urn:li:person:${me.sub}`;

	return {
		accessToken: tok.access_token,
		refreshToken: tok.refresh_token,
		expiresAt: tok.expires_in ? Date.now() + tok.expires_in * 1000 : undefined,
		tokenType: 'Bearer',
		// Comma-separated in LinkedIn's response despite the space-delimited request.
		scopes: tok.scope ? tok.scope.split(/[ ,]+/).filter(Boolean) : undefined,
		clientId: args.clientId,
		clientSecret: args.clientSecret,
		personUrn,
		openIdSub: me.sub,
		handle: me.email || me.name || me.sub,
		displayName: me.name || me.email || 'LinkedIn',
		avatarUrl: me.picture,
		maxCharacters: LINKEDIN_MAX_CHARS
	};
}

export async function linkedinVerify(
	creds: ConnectionCredentials,
	fetchImpl: FetchLike = providerFetch
): Promise<{ displayName?: string; avatarUrl?: string; handle?: string }> {
	if (!creds.accessToken) throw new Error('Missing accessToken');
	const res = await fetchImpl('https://api.linkedin.com/v2/userinfo', {
		headers: { Authorization: `Bearer ${creds.accessToken}` }
	});
	if (!res.ok)
		throw Object.assign(new Error(`LinkedIn verify failed (${res.status})`), {
			status: res.status
		});
	const me = (await res.json()) as {
		name?: string;
		email?: string;
		picture?: string;
		sub?: string;
	};
	return { displayName: me.name, avatarUrl: me.picture, handle: me.email || me.name || me.sub };
}

/** One company page the connecting member administers, ready to connect. */
export interface LinkedinOrganizationOption {
	id: string;
	name: string;
	vanityName?: string;
	authorUrn: string;
	/** The logoV2 digitalmediaAsset URN. Stable, unlike the Images API's
	 *  expiring downloadUrl; resolve it at render with linkedinResolveLogoUrls. */
	avatarUrn?: string;
	/** False when the profile lookup failed or carried no name, so `name` is
	 *  the placeholder. A reconnect must not overwrite a stored name and
	 *  handle with it, the same way an absent logo must not erase a stored
	 *  URN. Absent means "not recorded", which the upsert reads as fetched. */
	nameFetched?: boolean;
}

/**
 * The org app carries no OpenID Connect product, so there is no userinfo call
 * here: the connection is labeled by the organization the ACLs return, not by
 * the member. Requesting identity scopes this app cannot grant is exactly what
 * makes LinkedIn reject the authorize before any consent.
 */
export async function linkedinExchangeOrgCode(
	args: {
		clientId: string;
		clientSecret: string;
		code: string;
		appUrl: string;
	},
	fetchImpl: FetchLike = providerFetch
): Promise<{
	accessToken: string;
	refreshToken?: string;
	expiresAt?: number;
	tokenType?: string;
	scopes?: string[];
}> {
	const redirect = `${args.appUrl.replace(/\/$/, '')}${LINKEDIN_ORG_CALLBACK_PATH}`;
	const body = new URLSearchParams({
		grant_type: 'authorization_code',
		code: args.code,
		client_id: args.clientId,
		client_secret: args.clientSecret,
		redirect_uri: redirect
	});
	const res = await fetchImpl('https://www.linkedin.com/oauth/v2/accessToken', {
		method: 'POST',
		headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
		body
	});
	if (!res.ok)
		throw Object.assign(
			new Error(
				`LinkedIn token exchange failed (${res.status}): ${(await res.text()).slice(0, 300)}`
			),
			{ status: res.status }
		);
	const tok = (await res.json()) as {
		access_token?: string;
		refresh_token?: string;
		expires_in?: number;
		scope?: string;
	};
	if (!tok.access_token) throw new Error('LinkedIn token exchange returned no access token');
	// Posting needs the write scope, and a token without it only fails later at
	// publish with a cryptic error. Fail here, while the operator is still at the
	// consent screen, with what to fix. Only when LinkedIn actually reports
	// scopes — some token responses omit the field, and there is nothing to
	// check. The response field arrives comma-separated even though the
	// authorize request is space-delimited, so split on both separators.
	const granted = tok.scope ? tok.scope.split(/[ ,]+/).filter(Boolean) : undefined;
	if (granted && !granted.includes('w_organization_social'))
		throw new Error(
			'The LinkedIn Page app did not grant the posting scope (w_organization_social). Re-authorize and accept the page permissions.'
		);
	return {
		accessToken: tok.access_token,
		refreshToken: tok.refresh_token,
		expiresAt: tok.expires_in ? Date.now() + tok.expires_in * 1000 : undefined,
		tokenType: 'Bearer',
		scopes: granted
	};
}

/**
 * The company pages whose ADMINISTRATOR role the member holds, with each page's
 * own name. A page whose profile lookup fails still lists, by URN: the ACL is
 * what decides access, the name is decoration.
 */
export async function linkedinOrganizations(
	token: string,
	fetchImpl: FetchLike = providerFetch
): Promise<LinkedinOrganizationOption[]> {
	const res = await fetchImpl(
		'https://api.linkedin.com/rest/organizationAcls?q=roleAssignee&role=ADMINISTRATOR&state=APPROVED&count=100',
		{ headers: restHeaders(token) }
	);
	if (!res.ok)
		throw Object.assign(
			new Error(
				`LinkedIn organization lookup failed (${res.status}): ${(await res.text()).slice(0, 300)}`
			),
			{ status: res.status }
		);
	const data = (await res.json()) as {
		elements?: Array<{ organization?: string; organizationTarget?: string }>;
	};
	// The roleAssignee finder documents the page URN under `organization`;
	// `organizationTarget` appears in some other ACL shapes and can name a brand
	// or sister URN, so it is only the fallback. Anything that is not an
	// organization URN is not connectable, so skip it rather than guess.
	const entries = (data.elements ?? [])
		.map((element) => {
			const urn = element.organization ?? element.organizationTarget;
			if (!urn?.startsWith('urn:li:organization:')) return null;
			const id = urn.split(':').pop();
			return id ? { id, urn } : null;
		})
		.filter((entry): entry is { id: string; urn: string } => entry !== null);
	// Fetch every page's profile in parallel so a member administering many pages
	// does not stretch the callback request. Each lookup fails soft to the URN-only
	// listing: the ACL is what decides access, the name is decoration.
	return Promise.all(
		entries.map(async ({ id, urn }): Promise<LinkedinOrganizationOption> => {
			let name = 'LinkedIn organization';
			let nameFetched = false;
			let vanityName: string | undefined;
			let avatarUrn: string | undefined;
			try {
				const profile = await fetchImpl(
					`https://api.linkedin.com/rest/organizations/${encodeURIComponent(id)}`,
					{
						headers: restHeaders(token)
					}
				);
				if (profile.ok) {
					const org = (await profile.json()) as {
						localizedName?: string;
						vanityName?: string;
						logoV2?: { cropped?: string; original?: string };
					};
					if (org.localizedName) {
						name = org.localizedName;
						nameFetched = true;
					}
					if (org.vanityName) vanityName = org.vanityName;
					const logo = org.logoV2?.cropped || org.logoV2?.original;
					if (typeof logo === 'string' && logo.startsWith('urn:li:')) avatarUrn = logo;
				}
			} catch {
				/* keep the URN-only listing */
			}
			return {
				id,
				name,
				nameFetched,
				...(vanityName ? { vanityName } : {}),
				authorUrn: urn,
				...(avatarUrn ? { avatarUrn } : {})
			};
		})
	);
}

/**
 * Page-posting verify: the org token carries no identity scopes, so the
 * member userinfo call would 403. The page's own profile is the proof the
 * token still reaches the organization.
 */
export async function linkedinVerifyOrganization(
	token: string,
	organizationId: string,
	fetchImpl: FetchLike = providerFetch
): Promise<{ name?: string; vanityName?: string; avatarUrn?: string }> {
	const res = await fetchImpl(
		`https://api.linkedin.com/rest/organizations/${encodeURIComponent(organizationId)}`,
		{ headers: restHeaders(token) }
	);
	if (!res.ok)
		throw Object.assign(new Error(`LinkedIn organization verify failed (${res.status})`), {
			status: res.status
		});
	const org = (await res.json()) as {
		localizedName?: string;
		vanityName?: string;
		logoV2?: { cropped?: string; original?: string };
	};
	const logo = org.logoV2?.cropped || org.logoV2?.original;
	return {
		name: org.localizedName,
		vanityName: org.vanityName,
		...(typeof logo === 'string' && logo.startsWith('urn:li:') ? { avatarUrn: logo } : {})
	};
}

/**
 * Resolve stored logoV2 asset URNs to display URLs. The Images API rejects
 * `urn:li:digitalmediaAsset:` keys outright, but the same id under
 * `urn:li:image:` resolves in one batched call to a stable media.licdn.com
 * CDN URL (verified live 2026-12-22). Fails soft to an empty map: an icon
 * is never worth a failed page load.
 */
export async function linkedinResolveLogoUrls(
	urns: Iterable<string>,
	token: string,
	fetchImpl: FetchLike = providerFetch
): Promise<Map<string, string>> {
	const unique = [...new Set(urns)].filter((u) => typeof u === 'string' && u.startsWith('urn:'));
	const resolved = new Map<string, string>();
	if (!unique.length) return resolved;
	// Stored URNs are digitalmediaAsset keys; an image-shaped URN (if one is
	// ever stored) passes through instead of colliding with a re-typed twin.
	const byImageUrn = new Map(
		unique.map((u) => [
			u.startsWith('urn:li:image:') ? u : u.replace(/^urn:li:[^:]+:/, 'urn:li:image:'),
			u
		])
	);
	try {
		const res = await fetchImpl(
			`https://api.linkedin.com/rest/images?ids=List(${[...byImageUrn.keys()]
				.map((u) => encodeURIComponent(u))
				.join(',')})`,
			{ headers: restHeaders(token) }
		);
		if (!res.ok) return resolved;
		const body = (await res.json()) as { results?: Record<string, { downloadUrl?: string }> };
		for (const [imageUrn, originalUrn] of byImageUrn) {
			const url = body.results?.[imageUrn]?.downloadUrl;
			if (url) resolved.set(originalUrn, url);
		}
	} catch {
		/* fail soft: the avatar renders as the initials fallback */
	}
	return resolved;
}
