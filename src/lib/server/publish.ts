import { and, desc, eq, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { isLocalAppUrl } from '#lib/domain/app-url.js';
import { safeHttpUrl } from '#lib/domain/links.js';
import { blueskyMentionHandles, MAX_MENTION_LOOKUPS } from '#lib/domain/bluesky-links.js';
import { LEASE_REFRESH_MS, STALE_CLAIM_MS } from '#lib/domain/due-jobs.js';
import type { PublishResult } from '#lib/server/providers/types.js';
import {
	isThreadsAuthFailure,
	isThreadsMediaFetchFailure,
	parseThreadsMetaMarker
} from '#lib/domain/threads-error.js';
import { decodeImageDimensions } from './image-dimensions';
import { coverKey, type StoredImageMeta, type StoredVideoMeta } from './media';
import { parsePollConfig } from '#lib/domain/poll.js';
import { parseThreadsTopic } from '#lib/domain/threads-topic.js';
import { signPublicMediaUrl, type PublicMediaVariant } from './public-media';
import { resolvePublishSegments } from '#lib/domain/thread-segments.js';
import { targetRecordKey } from '#lib/domain/tid.js';
import { decryptJson, encryptJson } from './crypto';
import { chunkIds, first, newId, parseJson, type AppDb } from './db/client';
import {
	connections,
	draftMedia,
	drafts,
	draftVariants,
	publishAttempts,
	publishTargets
} from './db/schema';
import type { AppEnv } from './env';
import {
	classifyProviderError,
	estimateKeyFor,
	providerFor,
	ProviderError,
	PublishPartialError,
	PROCESSING_MARK,
	UNCONFIRMED_POST_MARK,
	ZERNIO_MAX_POLLS,
	type ConnectionCredentials,
	type ConnectionMeta,
	type FetchLike,
	type MediaAttachment,
	type MediaReader,
	type PublishCheckpoint,
	type PublishPending,
	type PublishResume,
	type MediaStore,
	type NormalizedPost
} from './providers';
import { providerFetch } from './providers/timed-fetch';
import { countingFetch, type SubrequestBudget } from './budget';

/** Scheduler stops auto-retrying a target after this many claims; manual retry stays available. */
export const MAX_PUBLISH_ATTEMPTS = 5;

/** A video still processing after this long is given up on, so a platform
 *  that never finishes cannot keep a target parked for ever. */
export const VIDEO_PROCESSING_DEADLINE_MS = 45 * 60_000;

// Stepped backoff for retryable failures: 1m, 3m, 10m, 30m (~44m total across
// five attempts). Fast on the first retry for transient blips, wide enough on
// later attempts to ride out a 20–30 minute upstream 503 outage without
// spending all five attempts in 15 minutes.
const RETRY_DELAYS_MS = [60_000, 3 * 60_000, 10 * 60_000, 30 * 60_000];

export function retryDelayMs(attempt: number): number {
	const index = Math.min(Math.max(0, attempt - 1), RETRY_DELAYS_MS.length - 1);
	return RETRY_DELAYS_MS[index];
}

/**
 * Should this failure expire the connection? Typed 403 (forbidden) must
 * NOT: the credential was accepted but the action was refused
 * (policy/permission). Legacy regex keeps 401-shape matching for untyped
 * errors; 403/forbidden were deliberately removed from it. Meta permission
 * failures arrive as HTTP 400, so status-based matching never sees them —
 * isThreadsPermissionFailure covers that Threads-scoped shape below.
 */
export function isThreadsPermissionFailure(message: string): boolean {
	return isThreadsAuthFailure(message);
}

/**
 * A Threads failure carrying a parsed `[meta code[.subcode]]` marker is
 * ground truth: only codes 190/200 mean the credential died. This matters
 * because unrelated Threads content errors contain auth-looking words —
 * 4279004 says the carousel children are "invalid, non-existent or
 * expired", and the generic "expired" regex used to mark a perfectly good
 * account expired. Markerless messages keep the legacy regex rules.
 */
export function isAuthFailure(err: unknown, message: string): boolean {
	const classified = classifyProviderError(err);
	if (classified.code === 'auth') return true;
	if (classified.code !== undefined) return false;
	// Container processing failures are content/transient errors, never
	// credential ones: the word "expired" in an EXPIRED container status must
	// not expire a healthy account.
	if (/^Threads media container /i.test(message)) return false;
	if (parseThreadsMetaMarker(message)) return isThreadsAuthFailure(message);
	return (
		/401|unauthorized|invalid credentials|expired/i.test(message) ||
		isThreadsPermissionFailure(message)
	);
}

/**
 * The post breaks one of the platform's rules, found before anything is sent.
 * Only an edit changes that, so retrying on a timer would spend every attempt
 * on the same refusal.
 */
class ContentRuleError extends Error {}

/**
 * Should this failure auto-retry with backoff? Structured codes decide when
 * present; otherwise legacy message matching applies unchanged (so an
 * unclassified 500 stays retryable exactly as before).
 */
export function isFailureRetryable(err: unknown, message: string): boolean {
	if (err instanceof ContentRuleError) return false;
	const classified = classifyProviderError(err);
	if (classified.code) return classified.retryable === true;
	return isRetryableError(message);
}

/**
 * Retryable failures stay claimable — the target is rescheduled with backoff
 * by markFailed below, so a scheduler tick finishes it without the user
 * clicking Retry. Only non-retryable failures (auth, content limits, policy)
 * park as `failed`. An exhausted attempt budget also parks (caller decides).
 */
export function statusAfterFailedPublish(opts: {
	retryable: boolean;
	scheduledFor?: Date | string | null;
	now?: Date;
}): 'scheduled' | 'failed' {
	return opts.retryable ? 'scheduled' : 'failed';
}

export async function buildNormalizedPost(
	db: AppDb,
	draftId: string,
	platform: string
): Promise<NormalizedPost> {
	const draft = await first(db.select().from(drafts).where(eq(drafts.id, draftId)));
	if (!draft) throw new Error('Draft not found');
	const variants = await db.select().from(draftVariants).where(eq(draftVariants.draftId, draftId));
	const media = await db.select().from(draftMedia).where(eq(draftMedia.draftId, draftId));
	media.sort((a, b) => a.sortOrder - b.sortOrder);

	const variant = variants.find((v) => v.platform === platform);
	const body = variant?.body ?? draft.baseBody;
	const options = parseJson<Record<string, unknown>>(variant?.optionsJson, {});

	const toAttachment = (m: (typeof media)[number]) => {
		const video = isVideoMedia(m) ? parseJson<StoredVideoMeta | null>(m.metaJson, null) : null;
		const image = video ? null : parseJson<StoredImageMeta>(m.metaJson, {});
		return {
			storageKey: m.storageKey,
			mime: m.mime,
			size: m.size,
			alt: m.altText || undefined,
			width: m.width ?? undefined,
			height: m.height ?? undefined,
			...(video ? { video, coverKey: video.cover ? coverKey(m.storageKey) : undefined } : {}),
			...(image?.jpeg ? { hasJpegCopy: true } : {})
		};
	};

	const mediaForSegment = (segmentIndex: number) =>
		media.filter((m) => (m.segmentIndex ?? 0) === segmentIndex).map(toAttachment);
	const segmentHasMedia = (segmentIndex: number) =>
		media.some((m) => (m.segmentIndex ?? 0) === segmentIndex);

	const postOptions: NonNullable<NormalizedPost['options']> = {
		visibility:
			options.visibility === 'unlisted' ||
			options.visibility === 'private' ||
			options.visibility === 'direct' ||
			options.visibility === 'public'
				? options.visibility
				: 'public',
		spoilerText: typeof options.spoilerText === 'string' ? options.spoilerText : undefined,
		langs: Array.isArray(options.langs) ? (options.langs as string[]) : undefined,
		poll: parsePollConfig(options.poll) ?? undefined,
		topicTag: parseThreadsTopic(options.topicTag) ?? undefined,
		youtubeTitle: typeof options.youtubeTitle === 'string' ? options.youtubeTitle : undefined,
		youtubePrivacy:
			options.youtubePrivacy === 'public' ||
			options.youtubePrivacy === 'unlisted' ||
			options.youtubePrivacy === 'private'
				? options.youtubePrivacy
				: undefined
	};

	const segmentsOpt = options.threadSegments as string[] | undefined;
	if (segmentsOpt && segmentsOpt.length > 1) {
		const thread = segmentsOpt.map((text, i) => {
			const segMedia = mediaForSegment(i);
			return { text, media: segMedia.length ? segMedia : undefined, options: postOptions };
		});
		return {
			text: segmentsOpt[0] || '',
			media: thread[0]?.media,
			thread,
			options: postOptions
		};
	}

	const resolved = resolvePublishSegments(body, segmentHasMedia);
	if (resolved.length > 1) {
		const thread = resolved.map(({ text, segmentIndex }) => {
			const segMedia = mediaForSegment(segmentIndex);
			return { text, media: segMedia.length ? segMedia : undefined, options: postOptions };
		});
		return {
			text: resolved[0].text,
			media: thread[0]?.media,
			thread,
			options: postOptions
		};
	}

	const only = resolved[0];
	const singleMedia = mediaForSegment(only.segmentIndex);
	return {
		text: only.text,
		media: singleMedia.length ? singleMedia : undefined,
		options: postOptions
	};
}

const isVideoMedia = (m: { mime?: string | null }): boolean =>
	(m.mime ?? '').toLowerCase().startsWith('video/');

async function hydrateMedia(content: NormalizedPost, store: MediaStore): Promise<NormalizedPost> {
	// Deduplicate by storageKey so segment 0 (shared by root `media` and
	// `thread[0].media`) is fetched once, and hydrate segments sequentially
	// rather than buffering an entire thread in parallel.
	const cache = new Map<string, Promise<MediaAttachment>>();
	const fillAttachment = async (m: MediaAttachment): Promise<MediaAttachment> => {
		if (isVideoMedia(m) || m.bytes || !m.storageKey) return m;
		const cached = cache.get(m.storageKey);
		if (cached) {
			const loaded = await cached;
			return {
				...m,
				bytes: loaded.bytes,
				width: m.width ?? loaded.width,
				height: m.height ?? loaded.height
			};
		}
		const pending = (async () => {
			let next = m;
			const bytes = await store.get(m.storageKey!);
			if (bytes) next = { ...next, bytes };
			// Backfill dims for rows uploaded before width/height were stored.
			if ((!next.width || !next.height) && next.bytes) {
				try {
					const dims = decodeImageDimensions(next.bytes);
					if (dims) next = { ...next, width: dims.width, height: dims.height };
				} catch {
					/* omit */
				}
			}
			return next;
		})();
		cache.set(m.storageKey, pending);
		return pending;
	};
	const fillPost = async (post: NormalizedPost): Promise<NormalizedPost> => {
		const media = post.media ? await Promise.all(post.media.map(fillAttachment)) : undefined;
		let thread: NormalizedPost[] | undefined;
		if (post.thread) {
			thread = [];
			for (const seg of post.thread) {
				thread.push(await fillPost(seg));
			}
		}
		return { ...post, media, thread };
	};
	return fillPost(content);
}

function segmentFingerprints(content: NormalizedPost): string[] {
	const segs = content.thread?.length ? content.thread : [content];
	return segs.map((seg) =>
		JSON.stringify([
			(seg.text ?? '').trim(),
			(seg.media ?? []).map((m) => [m.storageKey ?? '', m.alt ?? '', m.mime ?? ''])
		])
	);
}
/**
 * URL handed to providers that fetch media server-side (Threads). A
 * configured public media origin (an R2 custom domain behind Cloudflare
 * cache, for example) is served directly: no Worker hop and no signature to
 * mint, and the CDN absorbs Meta's repeated crawls. Keys carry 64 bits of
 * randomness, so unguessable URLs are the access control there — and those URLs
 * never expire, so a leaked one stays valid. Without it, fall back to the
 * short-lived signed Worker route.
 */
export function publicMediaUrlFor(
	env: AppEnv,
	storageKey: string,
	variant?: PublicMediaVariant
): Promise<string> | string {
	const base = httpsBaseUrl(env.MEDIA_PUBLIC_BASE_URL);
	// A JPEG copy lives in the bucket at `jpeg/<key>` and never changes. A cover
	// is rewritten in place when it is changed, so a cached copy at a public
	// origin could be the old one: covers always go through the uncached route.
	if (base && variant !== 'cover') {
		return `${base}/${variant ? `${variant}/` : ''}${encodeURIComponent(storageKey)}`;
	}
	return signPublicMediaUrl(env.APP_ENCRYPTION_KEY, env.APP_URL, storageKey, Date.now(), variant);
}

/** Normalized https origin, or null when unset/malformed (fall back). */
function httpsBaseUrl(raw: string | undefined): string | null {
	const value = raw?.trim().replace(/\/+$/, '');
	if (!value) return null;
	try {
		return new URL(value).protocol === 'https:' ? value : null;
	} catch {
		return null;
	}
}

/**
 * Roughly how many subrequests publishing this content will take from here:
 * the database writes around the publish, a storage read per attachment the
 * platform is sent as bytes, and the platform's own calls (uploads, status
 * polls, the post itself). An estimate, deliberately generous — it only decides
 * whether a second or later target in one request starts now or on the next
 * tick.
 */
export function publishCallEstimate(platform: string, content: NormalizedPost): number {
	const segments = content.thread && content.thread.length > 0 ? content.thread : [content];
	const media = segments.flatMap((s) => s.media ?? []);
	const images = media.filter((m) => !isVideoMedia(m));
	const videos = media.filter(isVideoMedia);
	const hasLink = (s: NormalizedPost) => /https?:\/\//i.test(s.text || '');
	// Claim, connection, attempt row, resume lookup, success, attempt summary
	// and draft status, a checkpoint per segment, and one more for whichever of
	// a credential write, a lease renewal or a connection-status fix happens.
	const database = 8 + segments.length;
	// One read per image, except where the platform is handed URLs instead
	// (PlatformProvider.mediaByUrl): then publish reads nothing from storage.
	let storage = images.length;
	// A video is resumable work: the provider parks it when the request runs
	// low (opts.callsLeft) and the next tick carries on, so it needs room to
	// start and to park, not room to finish.
	let platformCalls = 1 + videos.length * VIDEO_START_CALLS;
	switch (platform) {
		case 'x':
			for (const m of images) {
				const chunks = Math.max(1, Math.ceil((m.size ?? m.bytes?.length ?? 0) / 5_000_000));
				// init + appends + finalize + up to two alt-text calls, and status
				// polls for a GIF.
				platformCalls += 4 + chunks + ((m.mime || '').toLowerCase() === 'image/gif' ? 5 : 0);
			}
			platformCalls += segments.length;
			break;
		case 'mastodon':
			// Upload, plus a couple of polls while the instance processes it.
			platformCalls += images.length * 3 + segments.length;
			break;
		case 'bluesky':
			platformCalls += images.length + segments.length;
			// A link card: page fetch (and a redirect), image fetch, blob upload.
			platformCalls += segments.filter((s) => !(s.media ?? []).length && hasLink(s)).length * 4;
			// A lookup per account mentioned, up to the provider's cap.
			platformCalls += Math.min(
				MAX_MENTION_LOOKUPS,
				new Set(segments.flatMap((s) => blueskyMentionHandles(s.text || ''))).size
			);
			break;
		case 'linkedin':
			platformCalls += images.length * 2 + 1;
			if (!media.length && hasLink(content)) platformCalls += 5;
			break;
		case 'threads':
			// Container, a couple of status polls and the publish per post; a
			// carousel adds a container and polls per item; the permalink lookup
			// and the identity check run once.
			platformCalls += segments.length * 4 + images.length * 3 + 4;
			platformCalls -= videos.length * (VIDEO_START_CALLS - 3);
			storage = 0;
			break;
		case 'instagram':
			// One post: a container and a couple of status reads per item, then
			// the carousel container, its read, the publish and the permalink.
			platformCalls += images.length * 3 + 4;
			platformCalls -= videos.length * (VIDEO_START_CALLS - 3);
			storage = 0;
			break;
		case 'telegram':
			platformCalls += 1;
			break;
		case 'facebook':
			platformCalls += images.length > 1 ? images.length + 1 : 1;
			break;
		case 'youtube':
			platformCalls += 3;
			break;
		case 'zernio':
			// One create and the status polls; media travels as URLs, so there
			// are no uploads and no storage reads.
			platformCalls = 1 + ZERNIO_MAX_POLLS;
			storage = 0;
			break;
		default:
			platformCalls += segments.length * 3 + media.length * 3;
	}
	return database + storage + platformCalls;
}

/** Platform calls and slice reads a video needs before it can park. */
const VIDEO_START_CALLS = 12;

/**
 * How long a publish started by a browser request may spend on video uploads
 * and waits before it parks for the scheduler to finish. Closing or reloading
 * the tab ends the request, and Cloudflare cuts its work off 30s later; a run
 * cut off between writes leaves the post showing as Sending until its claim
 * goes stale. Parking well inside that hands the rest to the next tick.
 */
export const INLINE_PUBLISH_MS = 20_000;

/** Calls the caller still needs after a publish returns (reads for the
 *  response, the draft status, the failure digest on a tick). */
export const PUBLISH_RESERVE_CALLS = 6;

export async function publishTarget(
	db: AppDb,
	env: AppEnv,
	store: MediaStore,
	targetId: string,
	options: {
		fetchImpl?: FetchLike;
		now?: Date;
		/** Counts this request's subrequests; see #lib/server/budget. */
		budget?: SubrequestBudget | null;
		/** The first target of a request always runs, whatever the budget says:
		 *  deferring it would only defer it again on every tick. */
		mustTry?: boolean;
		/** Epoch ms after which a video stops waiting and parks; see INLINE_PUBLISH_MS. */
		deadline?: number;
		/** Fence queue consumers to the exact jobId that enqueued this message. */
		expectedJobId?: string;
	} = {}
): Promise<{
	status: string;
	remotePostId?: string;
	error?: string;
	skipped?: boolean;
	/** Not started: it might not finish inside this request's budget. The row
	 *  is untouched and still due, so the next tick publishes it. */
	deferred?: boolean;
}> {
	const now = options.now ?? new Date();
	const target = await first(
		db.select().from(publishTargets).where(eq(publishTargets.id, targetId))
	);
	if (!target) return { status: 'failed', error: 'Target not found' };
	// `published` is the authoritative signal, not the id: a provider that
	// answers 200 without an id (or a response we cannot parse) still published
	// the post, and reposting it because the id is missing is far worse than a
	// row without a permalink.
	if (target.status === 'published' || target.remotePostId) {
		return { status: 'published', remotePostId: target.remotePostId ?? undefined, skipped: true };
	}
	if (target.status === 'cancelled') {
		return { status: 'cancelled', error: 'Target cancelled' };
	}

	// Fail fast when the stored credential cannot possibly work (expired
	// token with no refresh path): mark the connection expired and park the
	// target WITHOUT burning an attempt. The WHERE excludes scheduled rows
	// so future schedules are never touched here.
	let knownPlatform: string | null = null;
	let knownEstimateKey: string | null = null;
	try {
		const preConn = await first(
			db.select().from(connections).where(eq(connections.id, target.connectionId))
		);
		if (preConn) {
			knownPlatform = preConn.platform;
			knownEstimateKey = estimateKeyFor(preConn);
			const provider = providerFor(preConn);
			const reason = provider.refreshImpossibleReason?.(
				await decryptJson<ConnectionCredentials>(
					preConn.credentialsEncrypted,
					env.APP_ENCRYPTION_KEY
				)
			);
			if (reason) {
				await db
					.update(connections)
					.set({ status: 'expired', updatedAt: now })
					.where(eq(connections.id, preConn.id));
				const parked = await db
					.update(publishTargets)
					.set({ status: 'failed', errorMessage: reason, jobId: null, updatedAt: now })
					.where(
						and(
							eq(publishTargets.id, targetId),
							isNull(publishTargets.remotePostId),
							or(
								eq(publishTargets.status, 'pending'),
								and(eq(publishTargets.status, 'scheduled'), lte(publishTargets.scheduledFor, now))
							)
						)
					)
					.returning({ id: publishTargets.id });
				// A concurrent claim may have moved the row (publishing /
				// published): only short-circuit when we actually parked it.
				if (parked.length) {
					await refreshDraftStatus(db, target.draftId);
					return { status: 'failed', error: reason };
				}
			}
		}
	} catch {
		// Any unexpected failure here (bad ciphertext, unknown platform)
		// falls through to the normal claim flow, which handles it.
	}

	// Built before the claim when there is a budget to check it against, so a
	// target that would not fit is left exactly as it was. Reused below.
	let prebuilt: NormalizedPost | null = null;
	if (options.budget && !options.mustTry && knownPlatform) {
		try {
			prebuilt = await buildNormalizedPost(db, target.draftId, knownPlatform);
			const needed =
				publishCallEstimate(knownEstimateKey ?? knownPlatform, prebuilt) + PUBLISH_RESERVE_CALLS;
			if (options.budget.remaining < needed) {
				return { status: target.status, skipped: true, deferred: true };
			}
		} catch {
			// Nothing to estimate from (a missing draft): the normal path
			// below reports that properly.
			prebuilt = null;
		}
	}

	const claimedGeneration = target.attemptCount + 1;
	const staleBefore = new Date(now.getTime() - STALE_CLAIM_MS);
	const claimed = await db
		.update(publishTargets)
		.set({
			status: 'publishing',
			attemptCount: claimedGeneration,
			updatedAt: now
		})
		.where(
			and(
				eq(publishTargets.id, targetId),
				eq(publishTargets.attemptCount, target.attemptCount),
				...(options.expectedJobId ? [eq(publishTargets.jobId, options.expectedJobId)] : []),
				// Never `failed`: every path that sends one again (Retry, Publish,
				// Schedule) resets it first, so only a late or repeated queue
				// message still points at it, and that would post it again.
				or(
					eq(publishTargets.status, 'pending'),
					and(eq(publishTargets.status, 'scheduled'), lte(publishTargets.scheduledFor, now)),
					// A run that died with attempts left; the tick fails one without.
					and(
						eq(publishTargets.status, 'publishing'),
						isNull(publishTargets.remotePostId),
						lte(publishTargets.updatedAt, staleBefore),
						lt(publishTargets.attemptCount, MAX_PUBLISH_ATTEMPTS)
					)
				)
			)
		)
		.returning({ id: publishTargets.id });

	if (!claimed.length) {
		const latest = await first(
			db.select().from(publishTargets).where(eq(publishTargets.id, targetId))
		);
		if (latest?.status === 'published' || latest?.remotePostId) {
			return {
				status: 'published',
				remotePostId: latest.remotePostId ?? undefined,
				skipped: true
			};
		}
		return { status: latest?.status ?? 'failed', skipped: true };
	}

	const conn = await first(
		db.select().from(connections).where(eq(connections.id, target.connectionId))
	);
	if (!conn) {
		await markFailed(db, targetId, target.draftId, null, 'Connection not found', claimedGeneration);
		return { status: 'failed', error: 'Connection not found' };
	}

	const attemptId = newId();
	await db.insert(publishAttempts).values({
		id: attemptId,
		publishTargetId: targetId,
		startedAt: new Date(),
		success: false
	});

	// Segment-level checkpoint: a Worker abort mid-thread leaves the target
	// claimed with no attempt summary, and the stale-claim reclaim would then
	// publish from segment 0 again (duplicate live posts). Persisting each
	// segment as it lands lets lastPartialResume pick up where it left off.
	// Best effort: a checkpoint write must never fail a live publish, and
	// markFailed overwrites the row with the authoritative partial summary.
	// Claim lease. The reclaim path treats a row whose updatedAt is older than
	// STALE_CLAIM_MS as dead, but only the claim ever wrote that timestamp: a
	// slow publish (multi-segment thread, several large uploads) could outlive
	// the window while still running, and an overlapping tick would then claim
	// the same row and post it twice. Renew while this publish is alive.
	// Throttled to LEASE_REFRESH_MS so a normal publish costs no extra writes.
	let leaseAt = Date.now();
	const renewLease = async () => {
		if (Date.now() - leaseAt < LEASE_REFRESH_MS) return;
		try {
			await db
				.update(publishTargets)
				.set({ updatedAt: new Date() })
				.where(
					and(
						eq(publishTargets.id, targetId),
						eq(publishTargets.status, 'publishing'),
						eq(publishTargets.attemptCount, claimedGeneration)
					)
				);
			leaseAt = Date.now();
		} catch {
			// Best effort: the success write is fenced on attemptCount, so a
			// missed renewal can only cost a redundant reclaim later.
		}
	};

	// A holder rather than a `let`: the assignment happens inside the callback,
	// which TypeScript's narrowing cannot see from the catch block below.
	const resumeState: {
		last: PublishCheckpoint | null;
		from: PublishResume | null;
		hashes: string[] | null;
	} = {
		last: null,
		from: null,
		hashes: null
	};
	const checkpoint = async (state: PublishCheckpoint) => {
		resumeState.last = state;
		await renewLease();
		try {
			await db
				.update(publishAttempts)
				.set({
					responseSummary: JSON.stringify({
						segmentIds: state.segmentIds,
						segmentCids: state.segmentCids,
						remoteUrl: state.remoteUrl ?? null,
						replaces: state.replaces,
						...(resumeState.hashes ? { segmentHashes: resumeState.hashes } : {}),
						checkpoint: true
					})
				})
				.where(eq(publishAttempts.id, attemptId));
		} catch {
			// If we cannot persist progress (e.g. budget exhausted), stop before
			// posting another segment whose id would be lost on reclaim.
			throw new PublishPartialError('Could not save thread progress — will retry shortly', {
				segmentIds: state.segmentIds,
				segmentCids: state.segmentCids,
				remoteUrl: state.remoteUrl ?? null
			});
		}
	};

	try {
		const creds = await decryptJson<ConnectionCredentials>(
			conn.credentialsEncrypted,
			env.APP_ENCRYPTION_KEY
		);
		const meta = parseJson<ConnectionMeta>(conn.metaJson, {});
		const provider = providerFor(conn);
		const built = prebuilt ?? (await buildNormalizedPost(db, target.draftId, conn.platform));
		const content = provider.mediaByUrl ? built : await hydrateMedia(built, store);

		const issues = provider.validate(content, {
			...meta,
			handle: meta.handle || conn.handle || undefined
		});
		if (issues.length) throw new ContentRuleError(issues.map((i) => i.message).join('; '));

		const baseFetch = options.fetchImpl ?? providerFetch;
		const fetchImpl = options.budget ? countingFetch(baseFetch, options.budget) : baseFetch;
		let workingCreds = creds;
		let currentCiphertext = conn.credentialsEncrypted;
		if (provider.refreshIfNeeded) {
			const refreshed = await refreshWithStoredRetry(
				db,
				env,
				conn.id,
				currentCiphertext,
				creds,
				(c) => provider.refreshIfNeeded!(c, fetchImpl)
			);
			workingCreds = refreshed.creds;
			currentCiphertext = refreshed.baseCiphertext;
			// Most publishes refresh nothing; writing the same credentials back
			// would spend a call of the request's budget for no change.
			if (JSON.stringify(workingCreds) !== JSON.stringify(refreshed.baseCreds)) {
				const nextCiphertext = await encryptJson(workingCreds, env.APP_ENCRYPTION_KEY);
				// CAS on the ciphertext we refreshed from so a slower writer
				// cannot clobber a newer rotated token.
				const updated = await db
					.update(connections)
					.set({
						credentialsEncrypted: nextCiphertext,
						updatedAt: new Date()
					})
					.where(
						and(
							eq(connections.id, conn.id),
							eq(connections.credentialsEncrypted, currentCiphertext)
						)
					)
					.returning({ id: connections.id });
				if (updated.length) currentCiphertext = nextCiphertext;
			}
		}

		// Identity healing: reconcile stored credentials with the live one
		// (Threads: the user id GET /me reports). Persisting makes the
		// correction permanent instead of re-deriving it on every retry, and
		// proves the token works — so a stale `expired` flag clears too.
		if (provider.alignCredentials) {
			const aligned = await provider.alignCredentials(workingCreds, meta, fetchImpl);
			if (aligned) {
				workingCreds = aligned;
				const nextCiphertext = await encryptJson(aligned, env.APP_ENCRYPTION_KEY);
				const updated = await db
					.update(connections)
					.set({
						credentialsEncrypted: nextCiphertext,
						status: 'active',
						updatedAt: new Date()
					})
					.where(
						and(
							eq(connections.id, conn.id),
							eq(connections.credentialsEncrypted, currentCiphertext)
						)
					)
					.returning({ id: connections.id });
				if (updated.length) currentCiphertext = nextCiphertext;
			}
		}

		const currentHashes = segmentFingerprints(content);
		resumeState.hashes = currentHashes;
		const rawResume = await lastPartialResume(db, targetId);
		if (rawResume) {
			const postedCount = rawResume.segmentIds.length;
			const shortened =
				postedCount > 0 &&
				Array.isArray(rawResume.segmentHashes) &&
				currentHashes.length <= postedCount &&
				currentHashes.length < rawResume.segmentHashes.length;
			const postedEdited =
				postedCount > 0 &&
				Array.isArray(rawResume.segmentHashes) &&
				rawResume.segmentIds.some((_, i) => rawResume.segmentHashes![i] !== currentHashes[i]);
			if (shortened || postedEdited) {
				resumeState.from = rawResume.pending
					? { segmentIds: [], pending: rawResume.pending }
					: null;
			} else {
				resumeState.from = {
					segmentIds: rawResume.segmentIds,
					segmentCids: rawResume.segmentCids,
					remoteUrl: rawResume.remoteUrl,
					replaces: rawResume.replaces,
					...(rawResume.pending ? { pending: rawResume.pending } : {})
				};
			}
		}
		const resumeFrom = resumeState.from;
		// The upload-heavy part of a publish lives inside provider.publish; make
		// sure the lease is current before handing over to it.
		await renewLease();
		// Keep the claim warm while the provider works. A single large upload can
		// outlive STALE_CLAIM_MS, and providers only checkpoint after a segment
		// lands — so without this the row looks abandoned mid-upload, an
		// overlapping tick reclaims it, and the post goes out twice.
		const heartbeat = setInterval(
			() => {
				void renewLease();
			},
			Math.max(30_000, Math.floor(LEASE_REFRESH_MS / 2))
		);
		let result: PublishResult;
		const credsSent = JSON.stringify(workingCreds);
		try {
			result = await provider.publish(
				content,
				workingCreds,
				{
					maxCharacters: meta.maxCharacters,
					handle: conn.handle || undefined,
					compactLinks: meta.compactLinks,
					// The org flow keeps the page identity here, not in the
					// credentials blob; without it a Page post has no author.
					organizationUrn: meta.organizationUrn
				},
				fetchImpl,
				{
					resume: resumeFrom ?? undefined,
					allowLocalHosts: isLocalAppUrl(env.APP_URL),
					mediaUrlFor: (storageKey: string, variant?: PublicMediaVariant) =>
						publicMediaUrlFor(env, storageKey, variant),
					mediaReader: mediaReaderFor(store),
					callsLeft: () => options.budget?.remaining ?? Infinity,
					timeLeft: () =>
						options.deadline === undefined ? Infinity : options.deadline - Date.now(),
					checkpoint,
					// Deliberately not attempt-scoped: the whole point is that a
					// retry of the same target and segment carries the same key, so
					// a provider that saw the first request recognises the second.
					idempotencyKey: (segmentIndex: number) => `${targetId}:${segmentIndex}`,
					recordKey: (segmentIndex: number) =>
						targetRecordKey(targetId, target.createdAt.getTime(), segmentIndex)
				}
			);
		} finally {
			clearInterval(heartbeat);
			// Bluesky refreshes an expired session mid-publish, which rotates its
			// refresh token: keep the new one, or the next publish presents a dead
			// token and has to sign in from scratch. Best effort, after the post.
			if (JSON.stringify(workingCreds) !== credsSent) {
				try {
					await db
						.update(connections)
						.set({
							credentialsEncrypted: await encryptJson(workingCreds, env.APP_ENCRYPTION_KEY),
							updatedAt: new Date()
						})
						.where(
							and(
								eq(connections.id, conn.id),
								eq(connections.credentialsEncrypted, currentCiphertext)
							)
						);
				} catch (err) {
					console.error('[publish] could not keep refreshed credentials', err);
				}
			}
		}

		const published = await db
			.update(publishTargets)
			.set({
				status: 'published',
				remotePostId: result.remotePostId,
				remoteUrl: safeHttpUrl(result.remoteUrl),
				errorMessage: null,
				jobId: null,
				updatedAt: now
			})
			.where(
				and(
					eq(publishTargets.id, targetId),
					eq(publishTargets.status, 'publishing'),
					eq(publishTargets.attemptCount, claimedGeneration)
				)
			)
			.returning({ id: publishTargets.id });

		await db
			.update(publishAttempts)
			.set({
				finishedAt: new Date(),
				success: true,
				responseSummary: JSON.stringify({
					remotePostId: result.remotePostId,
					segmentIds: result.segmentIds,
					segmentCids: result.segmentCids,
					preempted: published.length === 0
				})
			})
			.where(eq(publishAttempts.id, attemptId));

		if (!published.length) {
			return { status: 'preempted', skipped: true, remotePostId: result.remotePostId };
		}

		// The provider accepted the post: whatever a previous failure claimed,
		// this credential works. Clear a stale `expired`/`error` flag so the
		// account does not stay stuck behind a manual reconnect.
		if (conn.status !== 'active') {
			await db
				.update(connections)
				.set({ status: 'active', updatedAt: now })
				.where(eq(connections.id, conn.id));
		}

		await refreshDraftStatus(db, target.draftId);
		return { status: 'published', remotePostId: result.remotePostId };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		if (isAuthFailure(err, message)) {
			await db
				.update(connections)
				.set({ status: 'expired', updatedAt: new Date() })
				.where(eq(connections.id, target.connectionId));
		}
		const metaPatch =
			err instanceof ProviderError || err instanceof PublishPartialError
				? err.metaPatch
				: undefined;
		if (metaPatch) {
			await db
				.update(connections)
				.set({
					metaJson: JSON.stringify({ ...parseJson(conn.metaJson, {}), ...metaPatch }),
					updatedAt: new Date()
				})
				.where(eq(connections.id, conn.id));
		}
		const partial = err instanceof PublishPartialError ? err : null;
		const errorDetail =
			err instanceof ProviderError || err instanceof PublishPartialError
				? (err.detail ?? null)
				: null;
		const parked = parkedVideo(err, resumeState.from?.pending ?? null, now.getTime());
		const finalMessage = parked?.expired
			? `${message.split(` ${PROCESSING_MARK}`)[0]} took too long to process the video — Retry starts it again`
			: message;
		// The returned status is what callers report to the UI: `scheduled`
		// means "retrying automatically", `failed` means terminal.
		const nextStatus = await markFailed(
			db,
			targetId,
			target.draftId,
			attemptId,
			finalMessage,
			claimedGeneration,
			{
				scheduledFor: target.scheduledFor,
				retryable: parked?.expired ? false : isFailureRetryable(err, message),
				park: parked && !parked.expired ? parked : null,
				resume: resumeState.from,
				now,
				partial,
				errorDetail,
				// Whatever the provider last checkpointed survives a failure that is
				// not partial: a remote post created before the error (Zernio creates,
				// then polls) must be resumed, not created twice. An empty list is the
				// provider saying that post is dead, so the retry starts fresh.
				lastCheckpoint: resumeState.last,
				retryAfterMs:
					err instanceof ProviderError || err instanceof PublishPartialError
						? err.retryAfterMs
						: undefined,
				dropPending:
					err instanceof ProviderError || err instanceof PublishPartialError
						? Boolean(err.dropPending)
						: false,
				segmentHashes: resumeState.hashes
			}
		);
		return { status: nextStatus, error: finalMessage };
	}
}

/** The store's streaming reads, when it has them all (R2 and the test store do). */
function mediaReaderFor(store: MediaStore): MediaReader | undefined {
	if (!store.getRange || !store.size || !store.open) return undefined;
	return {
		getRange: store.getRange.bind(store),
		size: store.size.bind(store),
		open: store.open.bind(store)
	};
}

/**
 * A provider parked a video (code `processing`): when to look again, and the
 * pending state to resume from. The clock starts when this video was first
 * parked, so a different video, or a different segment, starts it afresh.
 */
function parkedVideo(
	err: unknown,
	prior: PublishPending | null,
	nowMs: number
): { pending: PublishPending; retryAt: Date; expired: boolean } | null {
	const source =
		err instanceof ProviderError && err.code === 'processing'
			? err
			: err instanceof PublishPartialError && err.pending
				? err
				: null;
	if (!source?.pending) return null;
	const same =
		prior &&
		prior.segment === source.pending.segment &&
		prior.storageKey === source.pending.storageKey;
	const startedAt = same ? prior.startedAt : nowMs;
	const wait = Math.min(Math.max(source.retryAfterMs ?? 30_000, 15_000), 10 * 60_000);
	return {
		pending: { ...source.pending, startedAt },
		retryAt: new Date(nowMs + wait),
		expired: nowMs - startedAt > VIDEO_PROCESSING_DEADLINE_MS
	};
}

/**
 * Refresh a credential, tolerating a refresh another publish just did.
 *
 * Some platforms rotate the refresh token on every use, so when two publishes
 * of one account refresh at the same moment, the slower one presents a token
 * that has just been replaced and is refused. The winner has already stored the
 * new credentials by then; reading them back and trying once more turns that
 * race into a success instead of an "expired" account. A refusal with nothing
 * newer stored is a real one and propagates.
 */
async function refreshWithStoredRetry(
	db: AppDb,
	env: AppEnv,
	connectionId: string,
	readCiphertext: string,
	creds: ConnectionCredentials,
	refresh: (creds: ConnectionCredentials) => Promise<ConnectionCredentials>
): Promise<{
	creds: ConnectionCredentials;
	baseCreds: ConnectionCredentials;
	baseCiphertext: string;
}> {
	try {
		return { creds: await refresh(creds), baseCreds: creds, baseCiphertext: readCiphertext };
	} catch (err) {
		if (classifyProviderError(err).code !== 'auth') throw err;
		const latest = await first(
			db
				.select({ credentialsEncrypted: connections.credentialsEncrypted })
				.from(connections)
				.where(eq(connections.id, connectionId))
		);
		if (!latest?.credentialsEncrypted || latest.credentialsEncrypted === readCiphertext) throw err;
		const latestCreds = await decryptJson<ConnectionCredentials>(
			latest.credentialsEncrypted,
			env.APP_ENCRYPTION_KEY
		);
		return {
			creds: await refresh(latestCreds),
			baseCreds: latestCreds,
			baseCiphertext: latest.credentialsEncrypted
		};
	}
}

async function lastPartialResume(
	db: AppDb,
	targetId: string
): Promise<(PublishResume & { segmentHashes?: string[] }) | null> {
	// Newest-first with a cap: resume only needs the latest summary bearing
	// segment ids, and attempt history grows without bound per target.
	const attempts = await db
		.select()
		.from(publishAttempts)
		.where(eq(publishAttempts.publishTargetId, targetId))
		.orderBy(desc(publishAttempts.startedAt))
		.limit(20);
	for (const attempt of attempts) {
		const summary = parseJson<{
			segmentIds?: string[];
			segmentCids?: string[];
			segmentHashes?: string[];
			remoteUrl?: string | null;
			remotePostId?: string;
			replaces?: string;
			pending?: PublishPending | null;
		}>(attempt.responseSummary, {});
		const segmentHashes = Array.isArray(summary.segmentHashes) ? summary.segmentHashes : undefined;
		// A parked video resumes even before any segment is posted, which is
		// what an empty list otherwise means.
		const pending = validPending(summary.pending);
		if (pending) {
			return {
				segmentIds: Array.isArray(summary.segmentIds) ? summary.segmentIds : [],
				segmentCids: summary.segmentCids,
				segmentHashes,
				remoteUrl: summary.remoteUrl ?? null,
				pending
			};
		}
		// An empty list is a statement, not an absence: the provider found the
		// remote post it was resuming dead and asked for a fresh start.
		if (Array.isArray(summary.segmentIds)) {
			if (!summary.segmentIds.length) {
				return typeof summary.replaces === 'string'
					? { segmentIds: [], replaces: summary.replaces }
					: null;
			}
			return {
				segmentIds: summary.segmentIds,
				segmentCids: summary.segmentCids,
				segmentHashes,
				remoteUrl: summary.remoteUrl ?? null
			};
		}
	}
	return null;
}

function validPending(value: unknown): PublishPending | null {
	if (!value || typeof value !== 'object') return null;
	const p = value as Partial<PublishPending>;
	if (
		typeof p.segment !== 'number' ||
		typeof p.storageKey !== 'string' ||
		typeof p.startedAt !== 'number' ||
		!p.state ||
		typeof p.state !== 'object'
	) {
		return null;
	}
	return { segment: p.segment, storageKey: p.storageKey, startedAt: p.startedAt, state: p.state };
}

async function markFailed(
	db: AppDb,
	targetId: string,
	draftId: string,
	attemptId: string | null,
	message: string,
	claimedGeneration: number,
	opts: {
		scheduledFor?: Date | string | null;
		retryable?: boolean;
		now?: Date;
		partial?: PublishPartialError | null;
		errorDetail?: string | null;
		lastCheckpoint?: PublishCheckpoint | null;
		/** A video still processing: look again at `retryAt`, from `pending`. */
		park?: { pending: PublishPending; retryAt: Date } | null;
		/** What this run resumed from, so a pending video it did not finish
		 *  survives a retryable failure. */
		resume?: PublishResume | null;
		/** The provider's own wait, such as Instagram's daily limit, when longer than the backoff. */
		retryAfterMs?: number;
		dropPending?: boolean;
		segmentHashes?: string[] | null;
	} = {}
): Promise<'scheduled' | 'failed' | 'published'> {
	const now = opts.now ?? new Date();
	const park = opts.park ?? null;
	// Waiting on a platform is not a failed attempt: a long video could
	// otherwise spend all five before it is ready.
	const nextStatus = park
		? 'scheduled'
		: claimedGeneration >= MAX_PUBLISH_ATTEMPTS
			? 'failed'
			: statusAfterFailedPublish({
					retryable: Boolean(opts.retryable),
					scheduledFor: opts.scheduledFor ?? null,
					now
				});
	// Backoff for manual failures and past-due schedules; a future schedule
	// keeps its own time. The scheduler tick claims `scheduled` rows once due,
	// so a retryable manual publish retries itself instead of parking.
	let retryAt: Date | undefined = park?.retryAt;
	if (nextStatus === 'scheduled' && !park) {
		const when = opts.scheduledFor
			? opts.scheduledFor instanceof Date
				? opts.scheduledFor.getTime()
				: new Date(opts.scheduledFor).getTime()
			: null;
		if (when == null || Number.isNaN(when) || when <= now.getTime() + 5000) {
			retryAt = new Date(
				now.getTime() + Math.max(retryDelayMs(claimedGeneration), opts.retryAfterMs ?? 0)
			);
		}
	}
	const failed = await db
		.update(publishTargets)
		.set({
			status: nextStatus,
			errorMessage: message,
			jobId: null,
			...(retryAt ? { scheduledFor: retryAt } : {}),
			// Handing the claim back is safe: every write of a run is also fenced
			// on status 'publishing', which a parked row has left.
			...(park ? { attemptCount: claimedGeneration - 1 } : {}),
			updatedAt: now
		})
		.where(
			and(
				eq(publishTargets.id, targetId),
				eq(publishTargets.status, 'publishing'),
				eq(publishTargets.attemptCount, claimedGeneration)
			)
		)
		.returning({ id: publishTargets.id });
	if (attemptId) {
		// errorDetail carries the capped upstream body (codes/subcodes the
		// user-facing message slice cuts off). Resume parsing only reads
		// segment keys, so the extra field is inert there.
		const summary: Record<string, unknown> = {};
		// A run that resumed a pending video and posted nothing new still owes
		// the next run those segments; otherwise an older attempt's pending
		// state would be read back after it was given up on.
		const carried =
			opts.partial ??
			opts.lastCheckpoint ??
			(park || opts.resume?.pending || opts.resume?.segmentIds?.length
				? (opts.resume ?? null)
				: null);
		if (carried) {
			summary.segmentIds = carried.segmentIds;
			summary.segmentCids = carried.segmentCids;
			summary.remoteUrl = carried.remoteUrl ?? null;
			if ('replaces' in carried) summary.replaces = carried.replaces;
			if (opts.segmentHashes) summary.segmentHashes = opts.segmentHashes;
		} else if (park) {
			summary.segmentIds = [];
		}
		const pending =
			park?.pending ??
			(!opts.dropPending &&
			nextStatus === 'scheduled' &&
			opts.resume?.pending &&
			opts.resume.pending.segment >= ((summary.segmentIds as string[] | undefined)?.length ?? 0)
				? opts.resume.pending
				: null);
		if (pending) summary.pending = pending;
		if (opts.errorDetail) summary.errorDetail = opts.errorDetail;
		await db
			.update(publishAttempts)
			.set({
				finishedAt: now,
				success: false,
				error: message,
				responseSummary: Object.keys(summary).length ? JSON.stringify(summary) : null
			})
			.where(eq(publishAttempts.id, attemptId));
	}
	if (!failed.length) {
		// The conditional UPDATE matched nothing: another claim (stale-claim
		// reclaim or a preempting publish) owns the row now. Report what the
		// row actually says instead of a status this attempt never persisted.
		const latest = await first(
			db
				.select({ status: publishTargets.status })
				.from(publishTargets)
				.where(eq(publishTargets.id, targetId))
		);
		return latest?.status === 'published' || latest?.status === 'scheduled'
			? latest.status
			: 'failed';
	}
	await refreshDraftStatus(db, draftId);
	return nextStatus;
}

/**
 * Correlated status expression: evaluated by the database at UPDATE time from
 * the target rows as they exist then, so a concurrent publish cannot be
 * clobbered by a stale in-memory snapshot. Shared by the single-draft and
 * bulk refreshers; the CASE mirrors the branch order this replaced.
 */
const DRAFT_STATUS_SQL = sql`(
	SELECT CASE
		WHEN a = 0 THEN 'draft'
		WHEN p = a THEN 'published'
		WHEN s > 0 AND p = 0 AND f = 0 THEN 'scheduled'
		WHEN p > 0 AND (f > 0 OR s > 0) THEN 'partial'
		WHEN f = a THEN 'failed'
		WHEN f > 0 THEN 'partial'
		WHEN s > 0 THEN 'scheduled'
		ELSE 'draft'
	END
	FROM (
		SELECT
			COUNT(CASE WHEN status <> 'cancelled' THEN 1 END) AS a,
			COUNT(CASE WHEN status = 'published' THEN 1 END) AS p,
			COUNT(CASE WHEN status = 'failed' THEN 1 END) AS f,
			COUNT(CASE WHEN status IN ('scheduled', 'pending', 'publishing') THEN 1 END) AS s
		FROM publish_targets
		WHERE draft_id = drafts.id
	)
)`;

export async function refreshDraftStatus(db: AppDb, draftId: string) {
	// One atomic statement. The previous read-then-write could interleave when
	// two destinations of the same draft published concurrently (manual
	// per-destination fan-out, queue consumers, or two isolates): the slower
	// writer could persist a status computed before the other target landed.
	// D1/libsql serialize statements, so the last statement always computes
	// from the final target rows.
	await db.run(
		sql`UPDATE drafts SET status = ${DRAFT_STATUS_SQL}, updated_at = ${Date.now()} WHERE id = ${draftId}`
	);
}

/** Keeps the IN(...) list under D1's 100 bound-parameters-per-query limit. */
export const DRAFT_STATUS_CHUNK = 90;

/**
 * Bulk refresh for flows that can touch many drafts at once (a disconnect
 * removes every target on one connection). Same atomic UPDATE, one statement
 * per chunk instead of one per draft — D1's Free plan allows only 50 queries
 * per invocation, so the per-draft loop could exhaust the budget.
 */
export async function refreshDraftStatuses(db: AppDb, draftIds: string[]) {
	const ids = [...new Set(draftIds)];
	for (const chunk of chunkIds(ids, DRAFT_STATUS_CHUNK)) {
		await db.run(
			sql`UPDATE drafts SET status = ${DRAFT_STATUS_SQL}, updated_at = ${Date.now()} WHERE ${inArray(drafts.id, chunk)}`
		);
	}
}

export function isRetryableError(message: string): boolean {
	const lower = message.toLowerCase();
	// The post may already be live (unconfirmedPostError). A thread stopped by
	// an error without a code reaches here by its message alone.
	if (lower.includes(UNCONFIRMED_POST_MARK)) return false;
	// A parked video is waited on, not failed (processingError); the rules in
	// #lib/domain/video-rules describe the file, which a retry does not change.
	if (lower.includes(PROCESSING_MARK)) return true;
	if (lower.includes('took too long to process the video')) return false;
	if (
		lower.includes('missing from storage') ||
		lower.includes('one video per post') ||
		lower.includes('cannot mix with images')
	)
		return false;
	if (
		/takes videos (up to|between)|needs a video of at least|frames a second|index at the start of the file|needs [a-z0-9. ]+ video — this one/.test(
			lower
		)
	)
		return false;
	if (lower.includes('grapheme') || lower.includes('characters on this')) return false;
	if (lower.includes('segment needs') || lower.includes('empty')) return false;
	if (lower.includes('max 4 images') || lower.includes('max 4 photos')) return false;
	// Any per-file size cap ("max 2MB per image", "max 15MB per GIF"). Matched
	// by shape rather than by number, so changing a cap cannot turn a
	// permanent refusal into a retry storm.
	if (/max \d+mb/.test(lower)) return false;
	if (/x max \d+/.test(lower) || lower.includes('max 1 cashtag')) return false;
	// The same long text to the same account fails the same way: see x.ts.
	if (lower.includes('x refused a post over 280')) return false;
	if (lower.includes('utf-8 bytes') || lower.includes('max 16mb')) return false;
	// The app's own host allowlist rejected the stored instance (Mastodon:
	// "Instance host not allowed", Bluesky: "PDS host not allowed"). That is
	// a permanent policy refusal — retrying cannot change it.
	if (lower.includes('host not allowed')) return false;
	if (
		lower.includes('linkedin') &&
		(lower.includes('does not support threads') || lower.includes('single post'))
	)
		return false;
	if (lower.includes('threads') && lower.includes('text-only')) return false;
	// Permission-shaped Threads 400s must not burn the scheduler's retry
	// budget: retrying the same credential cannot succeed. Manual retry stays
	// available, and succeeds right after a reconnect.
	if (isThreadsPermissionFailure(lower)) return false;
	// Meta's media crawler hiccups (subcode 2207052) are transient by nature —
	// the same bytes fetched fine seconds later — so they must stay retryable
	// (scheduler backoff for scheduled posts, manual Retry otherwise).
	if (isThreadsMediaFetchFailure(lower)) return true;
	// Other Threads 4xx container/publish failures are client errors — the
	// identical request cannot succeed on a timer. 429 is excluded on
	// purpose: rate limits must stay retryable. Manual retry stays available.
	if (/threads (container|publish) failed \(4(?!29)\d/.test(lower)) return false;
	if (lower.includes('linkedin') && (lower.includes('8mb') || lower.includes('webp'))) return false;
	if (lower.includes('max 5 links')) return false;
	if (lower.includes('credentials require')) return false;
	if (lower.includes('target not found') || lower.includes('target cancelled')) return false;
	if (lower.includes('already scheduled')) return false;
	if (/401|unauthorized|invalid credentials|forbidden|403/.test(lower)) return false;
	return true;
}
