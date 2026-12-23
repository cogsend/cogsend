import type { PlatformId } from '#lib/domain/platforms.js';
import { PROCESSING_MARK } from '#lib/domain/video-rules.js';
import type { PublicMediaVariant } from '../public-media';
export type { PlatformId } from '#lib/domain/platforms.js';
export { PLATFORM_IDS, isPlatformId } from '#lib/domain/platforms.js';
export { PROCESSING_MARK };

export interface MediaAttachment {
	storageKey?: string;
	bytes?: Uint8Array;
	size?: number;
	mime: string;
	alt?: string;
	width?: number;
	height?: number;
	/** What the server read from a video when it was stored (draft_media.meta_json). */
	video?: {
		durationMs?: number | null;
		videoCodec?: string | null;
		audioCodec?: string | null;
		fps?: number | null;
		faststart?: boolean | null;
	} | null;
	/** The chosen cover of a video, a JPEG in the media store. */
	coverKey?: string;
	/** A JPEG copy of a PNG or WebP image is stored beside it (jpegKey()). */
	hasJpegCopy?: boolean;
}

export function mediaByteLength(media: MediaAttachment): number {
	if (typeof media.size === 'number' && media.size >= 0) return media.size;
	if (media.bytes) return media.bytes.length;
	return 0;
}

export interface NormalizedPost {
	text: string;
	media?: MediaAttachment[];
	thread?: NormalizedPost[];
	options?: {
		visibility?: 'public' | 'unlisted' | 'private' | 'direct';
		spoilerText?: string;
		langs?: string[];
		poll?: {
			options: string[];
			expiresIn: number;
			multiple?: boolean;
			hideTotals?: boolean;
		};
		topicTag?: string;
		youtubeTitle?: string;
		youtubePrivacy?: 'public' | 'unlisted' | 'private';
	};
}

export interface ValidationIssue {
	field?: string;
	message: string;
	code?: string;
}

export interface PublishResult {
	/** The provider's id for the first segment. Optional on purpose: a 200 whose
	 *  body carries no id is still a published post, and the pipeline records it
	 *  by status rather than by this value. */
	remotePostId?: string;
	remoteUrl?: string;
	segmentIds?: string[];
	segmentCids?: string[];
}

export interface ConnectionCredentials {
	accessToken?: string;
	refreshToken?: string;
	expiresAt?: number;
	tokenType?: string;
	scopes?: string[];
	clientId?: string;
	clientSecret?: string;
	instanceUrl?: string;
	handle?: string;
	appPassword?: string;
	accessJwt?: string;
	refreshJwt?: string;
	did?: string;
	pdsHost?: string;
	/** LinkedIn OpenID sub; author is urn:li:person:{sub} */
	personUrn?: string;
	openIdSub?: string;
	/** Threads numeric user id (also the publish target) */
	threadsUserId?: string;
	threadsUsername?: string;
	/** Instagram professional account id (`/me` user_id), the publish target */
	igUserId?: string;
	igUsername?: string;
	/** X numeric user id */
	xUserId?: string;
	/** X handle without @ (for permalinks) */
	xUsername?: string;
	/** Zernio-backed accounts: the API key and the Zernio SocialAccount id. */
	zernioApiKey?: string;
	zernioAccountId?: string;
	/** Telegram Bot API token and canonical numeric chat id. */
	telegramBotToken?: string;
	telegramChatId?: string;
	telegramChatUsername?: string;
	/** Facebook Page id and never-expiring Page access token. */
	fbPageId?: string;
	fbPageAccessToken?: string;
	fbPageUsername?: string;
	/** YouTube channel id (OAuth tokens use standard accessToken/refreshToken). */
	youtubeChannelId?: string;
}

export interface ConnectionMeta {
	maxCharacters?: number;
	handle?: string;
	displayName?: string;
	avatarUrl?: string;
	did?: string;
	pdsHost?: string;
	personUrn?: string;
	/** LinkedIn company page: the organization URN a connection authors as. */
	organizationUrn?: string;
	threadsUserId?: string;
	igUserId?: string;
	/** Instagram: `Business` or `Media_Creator`, the only kinds that can post. */
	igAccountType?: string;
	xUserId?: string;
	/** X: the last `subscription_type` seen, and the operator's long-post switch. */
	xSubscription?: string;
	longPosts?: boolean;
	/** Bluesky: the operator's switch for posting links as their site only. */
	compactLinks?: boolean;
	provider?: 'zernio';
	/** Mastodon: the instance's video limits (`configuration.media_attachments`). */
	videoSizeLimit?: number;
	videoMatrixLimit?: number;
	videoFrameRateLimit?: number;
	zernioAccountId?: string;
	zernioProfileId?: string;
	telegramChatId?: string;
	telegramChatUsername?: string;
	fbPageId?: string;
	fbPageUsername?: string;
	youtubeChannelId?: string;
}

export type FetchLike = typeof fetch;

/**
 * A video the platform is still taking in or processing, picked up on a later
 * run instead of waited for: a large upload or a slow transcode outlasts one
 * request. `state` belongs to the provider (a container id, an upload offset);
 * publish.ts adds the timing.
 */
export interface PublishPending {
	segment: number;
	storageKey: string;
	state: Record<string, unknown>;
	/** When the first run started on this video, for the overall deadline. */
	startedAt: number;
}

export interface PublishResume {
	segmentIds: string[];
	segmentCids?: string[];
	remoteUrl?: string | null;
	pending?: PublishPending | null;
	/** The dead remote post this run replaces, from an empty checkpoint. */
	replaces?: string;
}

/**
 * Progress callback for publishes spanning several remote posts. Providers
 * report each segment as it lands so publish.ts can persist the ids; without
 * it a Worker abort mid-thread leaves no record, and the stale-claim reclaim
 * would publish from segment 0 again (duplicate live posts). Implementations
 * must never throw — a checkpoint is best effort by definition.
 */
export interface PublishCheckpoint {
	segmentIds: string[];
	segmentCids?: string[];
	remoteUrl?: string | null;
	/** With an empty list: the remote post that was found dead. */
	replaces?: string;
}

/** Reads a stored video in slices or as a stream; a video never fits in memory whole. */
export type MediaReader = Required<Pick<MediaStore, 'getRange' | 'size' | 'open'>>;

/**
 * Structured provider failure. `code` drives two decisions in publish.ts
 * that string-matching alone gets wrong:
 * - `auth` → the credential is dead: mark the connection expired.
 * - `forbidden` (HTTP 403) → the platform refused this action but the
 *   credential was accepted: do NOT expire the connection. Retrying
 *   unchanged content is pointless, so it is also non-retryable.
 * - `unconfirmed` → the post request went out and no clear answer came back,
 *   so it may be live. Non-retryable: see unconfirmedPostError.
 * - `processing` → a video is not ready yet: park and resume, see processingError.
 * Unknown/legacy errors fall back to the previous regex classification.
 */
export type ProviderErrorCode =
	'auth' | 'forbidden' | 'rate_limited' | 'network' | 'upstream' | 'unconfirmed' | 'processing';

export class ProviderError extends Error {
	readonly status?: number;
	readonly code?: ProviderErrorCode;
	readonly retryable: boolean;
	/**
	 * Capped upstream response body for diagnosis (never the user-facing
	 * message). publish.ts persists it on the attempt so support can see
	 * codes/subcodes the 300-char message slice cuts off.
	 */
	readonly detail?: string;
	/** What the failure proved about the account, merged into its metaJson. */
	readonly metaPatch?: Record<string, unknown>;
	/** `processing`: where to pick up, and how soon to look again. */
	readonly pending?: ParkedVideo;
	readonly retryAfterMs?: number;
	/** Drop any previously parked pending video state when this error is retried. */
	readonly dropPending?: boolean;

	constructor(
		message: string,
		opts: {
			status?: number;
			code?: ProviderErrorCode;
			detail?: string;
			metaPatch?: Record<string, unknown>;
			pending?: ParkedVideo;
			retryAfterMs?: number;
			dropPending?: boolean;
		} = {}
	) {
		super(message);
		this.name = 'ProviderError';
		this.status = opts.status;
		this.code = opts.code;
		this.detail = opts.detail;
		this.metaPatch = opts.metaPatch;
		this.pending = opts.pending;
		this.retryAfterMs = opts.retryAfterMs;
		this.dropPending = opts.dropPending;
		this.retryable =
			opts.code === 'rate_limited' ||
			opts.code === 'network' ||
			opts.code === 'upstream' ||
			opts.code === 'processing';
	}
}

export type ParkedVideo = Pick<PublishPending, 'segment' | 'storageKey' | 'state'>;

/**
 * Park a video the platform has not finished with. The run ends, the target is
 * due again after `retryAfterMs`, and the next run resumes from `state` without
 * counting the wait as a failed attempt (publish.ts). Segments already posted
 * travel separately, in the checkpoint.
 */
export function processingError(
	platformLabel: string,
	pending: ParkedVideo,
	retryAfterMs = 30_000
): ProviderError {
	return new ProviderError(
		`${platformLabel} ${PROCESSING_MARK} — it publishes on its own in a minute or two`,
		{ code: 'processing', pending, retryAfterMs }
	);
}

/** The provider state a resume carries for this segment's video, or null to start it fresh. */
export function resumedVideoState(
	resume: PublishResume | undefined,
	segment: number,
	storageKey: string | undefined
): Record<string, unknown> | null {
	const pending = resume?.pending;
	if (!pending || pending.segment !== segment || pending.storageKey !== storageKey) return null;
	return pending.state;
}

/** In every unconfirmed-post message; publish.ts reads it to keep the row from retrying. */
export const UNCONFIRMED_POST_MARK = 'may have been published';

/**
 * The request that creates a post failed without an answer (timeout, dropped
 * connection) or with a server error, so the platform may have published it.
 * X, LinkedIn, Threads, Instagram, Telegram and Facebook take no idempotency
 * key, and a retried YouTube upload is a new video, so a retry cannot be
 * recognised as the same post: retrying on its own would risk a duplicate,
 * and the person has to look first.
 * The wording avoids the words humanizedCause and the auth matchers react to,
 * so it reaches the reader as written.
 */
export function unconfirmedPostError(platformLabel: string, cause: unknown): ProviderError {
	return new ProviderError(
		`${platformLabel} did not confirm the post in time, so it ${UNCONFIRMED_POST_MARK}. Check ${platformLabel} before you retry.`,
		{ code: 'unconfirmed', detail: cause instanceof Error ? cause.message : String(cause) }
	);
}

const MAX_RETRY_AFTER_MS = 60 * 60_000;

/**
 * Cap an upstream error body for user-facing messages. Proxies (Fastly,
 * Cloudflare, nginx) answer 5xx API calls with HTML pages; slicing those to
 * 300 chars leaks raw `<!DOCTYPE html>` into the UI, so collapse HTML down to
 * its `<title>` (or a plain marker when there is none).
 */
export function summarizeUpstreamBody(body: string, contentType?: string | null): string {
	const ct = (contentType || '').toLowerCase();
	// A <title> sits near the top; the lazy title match is quadratic on a long
	// body full of unclosed tags, which a hostile instance can send.
	const trimmed = body.trimStart().slice(0, 16_384);
	const isHtml =
		ct.includes('text/html') ||
		ct.includes('application/xhtml') ||
		/^<!doctype\s+html\b/i.test(trimmed) ||
		/^<html[\s>]/i.test(trimmed);
	if (!isHtml) return body.slice(0, 300);
	const titleMatch = trimmed.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
	const title = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : '';
	return title ? title.slice(0, 120) : 'HTML error page';
}

/**
 * Parse an HTTP `Retry-After` header (delta-seconds or HTTP-date) into ms.
 * Clamped to [1s, 1h] so a bogus upstream value cannot park a post for days.
 */
export function parseRetryAfterMs(
	header: string | null | undefined,
	nowMs = Date.now()
): number | undefined {
	if (!header) return undefined;
	const trimmed = header.trim();
	if (!trimmed) return undefined;
	let ms: number;
	if (/^\d+$/.test(trimmed)) {
		ms = Number(trimmed) * 1000;
	} else {
		const dateMs = Date.parse(trimmed);
		if (Number.isNaN(dateMs)) return undefined;
		ms = dateMs - nowMs;
	}
	if (!Number.isFinite(ms) || ms <= 0) return undefined;
	return Math.min(Math.max(ms, 1_000), MAX_RETRY_AFTER_MS);
}

/**
 * Classify an upstream HTTP failure. 401 means the credential was rejected
 * (auth). 403 means the credential was accepted but the action refused
 * (policy/permission — must not expire the connection). 429 is rate
 * limiting. Anything else stays unclassified so legacy handling applies.
 */
export function providerErrorForStatus(
	prefix: string,
	status: number,
	body: string,
	opts?: { contentType?: string | null; retryAfter?: string | null }
): ProviderError {
	const summary = summarizeUpstreamBody(body, opts?.contentType);
	const message = `${prefix} failed (${status}): ${summary}`;
	const retryAfterMs =
		status === 429 || status >= 500 ? parseRetryAfterMs(opts?.retryAfter) : undefined;
	if (status === 401) return new ProviderError(message, { status, code: 'auth' });
	if (status === 403) return new ProviderError(message, { status, code: 'forbidden' });
	if (status === 429)
		return new ProviderError(message, { status, code: 'rate_limited', retryAfterMs });
	return new ProviderError(message, { status, retryAfterMs });
}

/**
 * Read structured failure info off any thrown value. Legacy enriched errors
 * (`Object.assign(new Error(...), { status })`) classify by status; anything
 * else returns no code so callers fall back to message matching.
 */
export function classifyProviderError(err: unknown): {
	status?: number;
	code?: ProviderErrorCode;
	retryable?: boolean;
} {
	if (err instanceof ProviderError || (err instanceof PublishPartialError && err.code)) {
		return { status: err.status, code: err.code, retryable: err.retryable };
	}
	const status =
		typeof err === 'object' && err !== null && 'status' in err
			? (err as { status?: unknown }).status
			: undefined;
	if (typeof status !== 'number') return {};
	if (status === 401) return { status, code: 'auth', retryable: false };
	if (status === 403) return { status, code: 'forbidden', retryable: false };
	if (status === 429) return { status, code: 'rate_limited', retryable: true };
	return { status };
}

export class PublishPartialError extends Error {
	readonly segmentIds: string[];
	readonly segmentCids?: string[];
	readonly remoteUrl?: string | null;
	/** Carried over from the ProviderError that stopped the thread. */
	readonly metaPatch?: Record<string, unknown>;
	/** A later segment's video is still processing: park, as for a ProviderError. */
	readonly pending?: ParkedVideo;
	readonly retryAfterMs?: number;
	/** The stopping error's classification, so a part-posted thread retries,
	 *  expires its account and records detail exactly as that error would. */
	readonly status?: number;
	readonly code?: ProviderErrorCode;
	readonly retryable: boolean = false;
	readonly detail?: string;
	readonly dropPending?: boolean;

	constructor(
		message: string,
		opts: {
			segmentIds: string[];
			segmentCids?: string[];
			remoteUrl?: string | null;
			metaPatch?: Record<string, unknown>;
			/** The error that stopped the thread; a parked video carries over. */
			cause?: unknown;
		}
	) {
		super(message);
		this.name = 'PublishPartialError';
		this.segmentIds = opts.segmentIds;
		this.segmentCids = opts.segmentCids;
		this.metaPatch = opts.metaPatch;
		this.remoteUrl = opts.remoteUrl;
		if (opts.cause instanceof ProviderError) {
			if (opts.cause.code === 'processing') this.pending = opts.cause.pending;
			if (opts.cause.retryAfterMs !== undefined) this.retryAfterMs = opts.cause.retryAfterMs;
			this.status = opts.cause.status;
			this.code = opts.cause.code;
			this.retryable = opts.cause.retryable;
			this.detail = opts.cause.detail;
			this.dropPending = opts.cause.dropPending;
		}
	}
}

export interface PlatformProvider {
	id: PlatformId;
	/**
	 * The platform fetches attachments from `mediaUrlFor` URLs and is never
	 * handed the bytes, so publish does not read them from storage: on the
	 * Workers Free plan every read spends one of the request's 50 calls, and a
	 * carousel's images would otherwise all sit in isolate memory for nothing.
	 */
	mediaByUrl?: boolean;
	capabilities: {
		maxImages: number;
		maxImageBytes: number;
		supportsCW: boolean;
		supportsVisibility: boolean;
		supportsThreads: boolean;
	};
	validate(content: NormalizedPost, meta?: ConnectionMeta): ValidationIssue[];
	publish(
		content: NormalizedPost,
		creds: ConnectionCredentials,
		meta?: ConnectionMeta,
		fetchImpl?: FetchLike,
		opts?: {
			resume?: PublishResume;
			/** Allow localhost/private Mastodon hosts. True only for a local
			 *  instance — see #lib/domain/app-url. */
			allowLocalHosts?: boolean;
			/** A public URL for the stored object, or for the JPEG kept beside
			 *  it (`jpeg`: an image's JPEG copy; `cover`: a video's cover). */
			mediaUrlFor?: (storageKey: string, variant?: PublicMediaVariant) => Promise<string> | string;
			checkpoint?: (state: PublishCheckpoint) => Promise<void> | void;
			/** Videos are read through this; they are never in `media[].bytes`. */
			mediaReader?: MediaReader;
			/** Calls left in this request, so a long upload parks before it runs
			 *  out instead of failing half-way. Infinity without a budget. */
			callsLeft?: () => number;
			/** Milliseconds this run may still spend on uploads and waits before
			 *  it must park. A run started by a browser request is cut off 30s
			 *  after the tab goes away; Infinity in the scheduler. */
			timeLeft?: () => number;
			/** A stable key for (target, segment), so a retry after a lost
			 *  response is recognised by the platform instead of posting twice.
			 *  Providers that support it use it; the rest ignore it. */
			idempotencyKey?: (segmentIndex: number) => string;
			/** The same guarantee for AT Protocol, where it has to be a record
			 *  key of the collection's declared type (a TID for posts). */
			recordKey?: (segmentIndex: number) => string;
		}
	): Promise<PublishResult>;
	/**
	 * Optional credential healing before publish: reconcile stored identity
	 * with the live credential (Threads: the id GET /me reports). Returning
	 * creds makes publish.ts persist them so the correction sticks; null
	 * means nothing needed changing or the lookup was unavailable.
	 */
	alignCredentials?(
		creds: ConnectionCredentials,
		meta: ConnectionMeta | undefined,
		fetchImpl: FetchLike
	): Promise<ConnectionCredentials | null>;
	refreshIfNeeded?(
		creds: ConnectionCredentials,
		fetchImpl?: FetchLike
	): Promise<ConnectionCredentials>;
	/**
	 * Pure check for tokens that cannot possibly work: the access token is
	 * known-expired AND no refresh path exists (missing refresh token or
	 * OAuth client). Returns a human reconnect reason, or null when a
	 * publish attempt is still worthwhile. Providers without refreshable
	 * short-lived tokens (Mastodon, Bluesky) omit this.
	 */
	refreshImpossibleReason?(creds: ConnectionCredentials): string | null;
}

export interface MediaStore {
	get(storageKey: string): Promise<Uint8Array | null>;
	// Inclusive byte range for Range/206 serving. Optional for forward
	// compatibility: callers fall back to full get() when absent.
	getRange?(storageKey: string, start: number, end: number): Promise<Uint8Array | null>;
	// Total object size for Content-Range validation. Optional; callers fall
	// back to get().length when absent.
	size?(storageKey: string): Promise<number | null>;
	put(storageKey: string, bytes: Uint8Array, mime: string): Promise<void>;
	delete(storageKey: string): Promise<void>;
	// The object (or one inclusive byte range) as a stream plus the object's
	// total size, so serving a large file never holds it in isolate memory
	// (128MB limit vs 95MB videos). Optional: callers fall back to get/getRange.
	open?(
		storageKey: string,
		range?: { start: number; end: number }
	): Promise<{ body: ReadableStream; size: number } | null>;
	// Uploads in parts, for videos past the 100 MB a request may carry. Every
	// part but the last has the same size (R2 requires it); parts stream into
	// storage without passing through isolate memory.
	multipart?: {
		create(storageKey: string, mime: string): Promise<string>;
		uploadPart(
			storageKey: string,
			uploadId: string,
			partNumber: number,
			body: ReadableStream | Uint8Array
		): Promise<{ partNumber: number; etag: string }>;
		/** The completed object's size. */
		complete(
			storageKey: string,
			uploadId: string,
			parts: { partNumber: number; etag: string }[]
		): Promise<number>;
		abort(storageKey: string, uploadId: string): Promise<void>;
	};
	// Server-side copy, streamed. False when the source is gone.
	copy?(from: string, to: string): Promise<boolean>;
	// Bulk delete for the account wipe: R2 takes up to 1,000 keys in one call,
	// and each call is a subrequest (50 per invocation on Workers Free), so
	// deleting one at a time cannot finish a library of any size. Optional:
	// callers fall back to delete() per key.
	deleteMany?(storageKeys: string[]): Promise<void>;
}
