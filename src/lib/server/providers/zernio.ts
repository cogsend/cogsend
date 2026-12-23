import { toZernioPlatform, zernioRequestId } from '#lib/domain/zernio.js';
import { platformName, supportsThreads } from '#lib/domain/platforms.js';
import {
	createPost,
	getPost,
	findPost,
	zernioApiError,
	type ZernioPlatformEntry,
	type ZernioPost
} from '../zernio';
import { getProvider } from './index';
import { validateBlueskyPost } from './bluesky';
import { deriveYoutubeTitle, normalizeYoutubePrivacy } from './youtube';
import type { PublicMediaVariant } from '../public-media';
import { bytesToHex, utf8Bytes } from '#lib/domain/bytes.js';
import { providerFetch } from './timed-fetch';
import {
	ProviderError,
	PublishPartialError,
	type FetchLike,
	type MediaAttachment,
	type NormalizedPost,
	type PlatformId,
	type PlatformProvider,
	type PublishResult
} from './types';

interface CreateOptions {
	apiKey: string;
	accountId: string;
	body: Record<string, unknown>;
	targetKey: string;
	contentHash: string;
	replaces?: string;
	fetchImpl: FetchLike;
}

function isDead(post: ZernioPost, accountId: string): boolean {
	const status = entryFor(post, accountId)?.status ?? post.status;
	return status === 'failed' || status === 'cancelled';
}

/**
 * Zernio's duplicate refusal names the post it already has. The target's key on
 * that post proves it is an earlier attempt of this target; any other post is a
 * real duplicate. Posts made through API v1 carry the key in their metadata.
 */
async function adoptDuplicate(err: unknown, opts: CreateOptions): Promise<string> {
	if (!(err instanceof ProviderError)) throw err;
	const postId = zernioApiError(err.detail).details?.existingPostId;
	if (!postId) throw err;
	const existing = await getPost({ apiKey: opts.apiKey, postId, fetchImpl: opts.fetchImpl });
	const ours =
		existing.externalId?.startsWith(`${opts.targetKey}.`) ||
		existing.metadata?.cogsendRequestId === opts.targetKey;
	if (!ours) throw err;
	return postId;
}

/**
 * A post given up on can still be live: retried in Zernio, or only unreadable
 * for a while. It stands in for a new one only with the same content, which a
 * post made through API v1 cannot tell. A draft in Zernio never goes out.
 */
async function wasRevived(postId: string, opts: CreateOptions): Promise<boolean> {
	try {
		const post = await getPost({ apiKey: opts.apiKey, postId, fetchImpl: opts.fetchImpl });
		const sameContent =
			!post.externalId || post.externalId.startsWith(`${opts.targetKey}.${opts.contentHash}`);
		return sameContent && post.status !== 'draft' && !isDead(post, opts.accountId);
	} catch (err) {
		if (err instanceof ProviderError && err.status === 404) return false;
		throw err;
	}
}

/**
 * A retry after a lost answer carries the same request id, so Zernio answers it
 * with the first post instead of making a second one. An edited post, or one
 * that replaces a dead post, is a new request and gets an id of its own.
 */
async function createOrAdopt(opts: CreateOptions): Promise<string> {
	const { apiKey, targetKey, contentHash, replaces, fetchImpl } = opts;
	if (replaces && (await wasRevived(replaces, opts))) return replaces;
	const requestId = [targetKey, contentHash, replaces].filter(Boolean).join('.');
	const body = { ...opts.body, externalId: requestId };
	try {
		return (await createPost({ apiKey, body, idempotencyKey: requestId, fetchImpl })).id;
	} catch (err) {
		const code = err instanceof ProviderError ? zernioApiError(err.detail).code : undefined;
		if (code !== 'idempotency_key_reused') return adoptDuplicate(err, opts);
		// Media links are signed again on every attempt, so Zernio sees another
		// body under the same id. Finding no post means the first request may
		// still be running: only a later attempt can tell.
		const first = await findPost({ apiKey, externalId: requestId, fetchImpl });
		if (!first) throw err;
		return first.id;
	}
}

export const ZERNIO_POLL_INTERVAL_MS = 3_000;
export const ZERNIO_MAX_POLLS = 8;

type MediaUrlFor = (storageKey: string, variant?: PublicMediaVariant) => Promise<string> | string;

async function mediaItemFor(media: MediaAttachment, mediaUrlFor: MediaUrlFor, platform: string) {
	if (!media.storageKey) throw new Error('Zernio posts need stored media');
	const mime = (media.mime || '').toLowerCase();
	const type = mime.startsWith('video/') ? 'video' : mime === 'image/gif' ? 'gif' : 'image';
	// Instagram is sent the JPEG copy, as a direct connection is: the copy is
	// what the composer's Instagram check counted on.
	const jpeg = platform === 'instagram' && type === 'image' && mime !== 'image/jpeg';
	return {
		type,
		url: await mediaUrlFor(media.storageKey, jpeg ? 'jpeg' : undefined),
		mimeType: jpeg ? 'image/jpeg' : media.mime,
		...(media.alt ? { altText: media.alt } : {})
	};
}

export async function buildZernioPostBody(opts: {
	platform: PlatformId | string;
	accountId: string;
	content: NormalizedPost;
	mediaUrlFor?: MediaUrlFor;
}): Promise<Record<string, unknown>> {
	const zernioPlatform = toZernioPlatform(opts.platform);
	if (!zernioPlatform) throw new Error(`Zernio does not support ${platformName(opts.platform)}`);
	const segments =
		opts.content.thread && opts.content.thread.length > 0 ? opts.content.thread : [opts.content];
	const hasMedia = segments.some((s) => (s.media?.length ?? 0) > 0);
	if (hasMedia && !opts.mediaUrlFor) throw new Error('Zernio posts need a media signer');
	const items = async (media: MediaAttachment[] | undefined) =>
		Promise.all((media ?? []).map((m) => mediaItemFor(m, opts.mediaUrlFor!, opts.platform)));
	const target: Record<string, unknown> = { platform: zernioPlatform, accountId: opts.accountId };
	const topicTag = opts.platform === 'threads' ? opts.content.options?.topicTag : undefined;

	// LinkedIn and Instagram have no threads (the direct providers join the
	// segments too), and a single segment goes out flat everywhere.
	if (segments.length === 1 || !supportsThreads(opts.platform)) {
		const text = segments
			.map((s) => s.text || '')
			.filter(Boolean)
			.join('\n\n');
		const mediaItems = await items(segments.flatMap((s) => s.media ?? []));
		const youtubeData =
			opts.platform === 'youtube'
				? {
						title: deriveYoutubeTitle(text, opts.content.options?.youtubeTitle),
						visibility: normalizeYoutubePrivacy(opts.content.options?.youtubePrivacy)
					}
				: null;
		const platformOptions = topicTag ? { topicTag } : youtubeData ? youtubeData : null;
		return {
			content: text,
			...(mediaItems.length ? { mediaItems } : {}),
			platforms: [platformOptions ? { ...target, platformOptions } : target],
			publishNow: true
		};
	}

	const threadItems = [];
	for (const segment of segments) {
		threadItems.push({ content: segment.text || '', mediaItems: await items(segment.media) });
	}
	return {
		content: segments[0].text || '',
		// The topic labels the whole thread, so it sits beside the items, not in one.
		platforms: [
			{
				...target,
				platformOptions: { threadItems, ...(topicTag ? { topicTag } : {}) }
			}
		],
		publishNow: true
	};
}

/** Built with storage keys, not links: a link is signed anew on every attempt. */
async function contentHashOf(opts: {
	platform: PlatformId;
	accountId: string;
	content: NormalizedPost;
}): Promise<string> {
	const body = await buildZernioPostBody({
		...opts,
		mediaUrlFor: (storageKey, variant) => `${variant ?? ''}/${storageKey}`
	});
	const digest = await crypto.subtle.digest(
		'SHA-256',
		utf8Bytes(JSON.stringify(body)) as BufferSource
	);
	return bytesToHex(new Uint8Array(digest)).slice(0, 16);
}

function entryFor(post: ZernioPost, accountId: string): ZernioPlatformEntry | undefined {
	const entries = post.platforms ?? [];
	return entries.find((e) => e.accountId === accountId) ?? entries[0];
}

/**
 * Zernio already retried the platform before reporting `failed`, and it says
 * why in the entry's error category. A dead token expires the connection; a platform
 * rate limit or outage is worth another attempt (the caller empties the
 * checkpoint first, so that attempt creates a fresh post); anything else is
 * the content or the account, which a retry cannot fix.
 */
function failureError(platform: string, entry: ZernioPlatformEntry): ProviderError {
	const reason = entry.error?.message || 'no reason given';
	const message = `Zernio could not publish to ${platformName(platform)}: ${reason}`;
	const category = entry.error?.category;
	if (category === 'auth_expired') return new ProviderError(message, { code: 'auth' });
	if (category === 'platform_rate_limit') {
		return new ProviderError(message, { code: 'rate_limited' });
	}
	if (category === 'platform_error' || category === 'system_error') {
		return new ProviderError(message, { code: 'upstream' });
	}
	return new ProviderError(message, { code: 'forbidden' });
}

function sleep(ms: number): Promise<void> {
	return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

const providers = new Map<PlatformId, PlatformProvider>();

export function zernioProviderFor(
	platform: PlatformId,
	opts: { pollIntervalMs?: number; maxPolls?: number } = {}
): PlatformProvider {
	const cached = opts.pollIntervalMs === undefined && opts.maxPolls === undefined;
	if (cached && providers.has(platform)) return providers.get(platform)!;
	const direct = getProvider(platform);
	const pollIntervalMs = opts.pollIntervalMs ?? ZERNIO_POLL_INTERVAL_MS;
	const maxPolls = opts.maxPolls ?? ZERNIO_MAX_POLLS;

	const provider: PlatformProvider = {
		id: platform,
		// Zernio is sent media URLs (mediaItemFor), never bytes.
		mediaByUrl: true,
		capabilities: direct.capabilities,
		validate: (content, meta) => {
			// Zernio is sent the text as typed and makes the links itself, so a
			// Bluesky link is posted, and counted, at full length.
			if (platform === 'bluesky') return validateBlueskyPost(content, meta, { links: 'full' });
			// Zernio's X route stops at 280 whatever the account's own plan.
			return direct.validate(
				content,
				platform === 'x' && meta ? { ...meta, maxCharacters: undefined } : meta
			);
		},

		async publish(
			content,
			creds,
			_meta,
			fetchImpl = providerFetch,
			publishOpts
		): Promise<PublishResult> {
			const { zernioApiKey: apiKey, zernioAccountId: accountId } = creds;
			if (!apiKey || !accountId) {
				throw new ProviderError('Zernio credentials require zernioApiKey and zernioAccountId', {
					code: 'auth'
				});
			}
			let postId = publishOpts?.resume?.segmentIds?.[0];
			if (!postId) {
				const body = await buildZernioPostBody({
					platform,
					accountId,
					content,
					mediaUrlFor: publishOpts?.mediaUrlFor
				});
				postId = await createOrAdopt({
					apiKey,
					accountId,
					body,
					targetKey: zernioRequestId(publishOpts?.idempotencyKey?.(0) ?? crypto.randomUUID()),
					contentHash: await contentHashOf({ platform, accountId, content }),
					replaces: publishOpts?.resume?.replaces,
					fetchImpl
				});
				await publishOpts?.checkpoint?.({ segmentIds: [postId], remoteUrl: null });
			}

			// The checkpoint is what a retry resumes from. Once the Zernio post is
			// dead (failed, cancelled, gone), leaving its id there would make every
			// later attempt poll the same corpse; an empty checkpoint tells
			// publish.ts to forget it, so the next attempt creates a fresh post.
			const deadId = postId;
			const forgetPost = () =>
				publishOpts?.checkpoint?.({ segmentIds: [], remoteUrl: null, replaces: deadId });
			for (let poll = 0; poll < maxPolls; poll++) {
				if (poll > 0) {
					if (publishOpts?.callsLeft && publishOpts.callsLeft() <= 4) break;
					if (publishOpts?.timeLeft && publishOpts.timeLeft() < pollIntervalMs + 2000) break;
					await sleep(pollIntervalMs);
				}
				let post: ZernioPost;
				try {
					post = await getPost({ apiKey, postId, fetchImpl });
				} catch (err) {
					if (err instanceof ProviderError && !err.retryable) await forgetPost();
					throw err;
				}
				const entry = entryFor(post, accountId);
				const status = entry?.status ?? post.status;
				if (status === 'published') {
					return {
						remotePostId: entry?.platformPostId || postId,
						remoteUrl: entry?.platformPostUrl ?? undefined,
						segmentIds: [postId]
					};
				}
				if (status === 'failed') {
					await forgetPost();
					throw failureError(platform, entry ?? { platform, accountId });
				}
				if (status === 'cancelled') {
					await forgetPost();
					throw new ProviderError(
						`Zernio cancelled this post before it reached ${platformName(platform)}`,
						{ code: 'forbidden' }
					);
				}
			}
			throw new PublishPartialError('Zernio is still publishing this post', {
				segmentIds: [postId],
				remoteUrl: null
			});
		}
	};
	if (cached) providers.set(platform, provider);
	return provider;
}
