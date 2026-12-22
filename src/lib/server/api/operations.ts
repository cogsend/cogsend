import {
	and,
	desc,
	eq,
	gt,
	inArray,
	isNotNull,
	isNull,
	lte,
	notExists,
	notInArray,
	or,
	type InferSelectModel
} from 'drizzle-orm';
import {
	countGraphemes,
	mastodonWeightedLength,
	validateBlueskyText,
	validateLinkedinText,
	validateMastodonText,
	validateInstagramText,
	validateFacebookText,
	validateYoutubeText,
	YOUTUBE_MAX_TITLE_CHARS,
	validateTelegramText,
	validateThreadsText,
	validateXText
} from '#lib/domain/validation/text.js';
import { getProvider, isPlatformId, type PlatformId } from '#lib/server/providers/index.js';
import {
	connections,
	drafts,
	draftMedia,
	draftVariants,
	publishTargets
} from '#lib/server/db/schema.js';
import { batchQueries, chunkIds, first, newId, parseJson } from '#lib/server/db/client.js';
import { serializeDraft, serializeMedia, serializeVariant } from '#lib/server/serialize.js';
import {
	MAX_VARIANT_OPTIONS_LENGTH,
	parseDraftBody,
	parseDraftTitle,
	parseSegmentBody,
	parseThreadSegments
} from '#lib/domain/validation/draft-fields.js';
import {
	normalizeSelectedConnectionIds,
	normalizeConnectionIds,
	connectionIdsOverflow,
	runAtError
} from '#lib/domain/request-limits.js';
import {
	classifyConnections,
	ensureTargets,
	refuseInFlightOrPublished,
	draftEditBlock,
	draftHasInFlightPublish
} from '#lib/server/publish-plan.js';
import {
	buildNormalizedPost,
	INLINE_PUBLISH_MS,
	refreshDraftStatus,
	publishTarget
} from '#lib/server/publish.js';
import { humanizedCause } from '#lib/domain/human-error.js';
import type { SubrequestBudget } from '#lib/server/budget.js';
import { validatePollConfig } from '#lib/domain/poll.js';
import { validateThreadsTopic } from '#lib/domain/threads-topic.js';
import {
	assertSafeStorageKey,
	deleteMediaObjects,
	makeStoredJpegCopy,
	type ImageResizer,
	type StoredImageMeta
} from '#lib/server/media.js';
import {
	cardRoomCheck,
	cleanAltText,
	keysUsedOnlyBy,
	parseSegmentIndex
} from '#lib/server/draft-media.js';
import { hasGoneOut, shareLifetimeMs, sharePath, SHARE_MAX_DAYS } from '#lib/domain/draft-share.js';
import { parseTimeZone } from '#lib/domain/time-zone.js';
import {
	createShare,
	currentShare,
	revokeShare,
	type ShareLink
} from '#lib/server/draft-shares.js';
import { loadInsights } from '#lib/server/insights-report.js';
import {
	LIBRARY_PAGE_LIMIT,
	LIBRARY_PAGE_MAX_LIMIT,
	listMediaLibrary,
	newestUseOf,
	parseLibraryCursor
} from '#lib/server/media-library.js';
import { STALE_CLAIM_MS } from '#lib/domain/due-jobs.js';
import { ApiOperationError } from '#lib/server/api/operation-error.js';
import {
	DRAFTS_LIST_LIMIT,
	DRAFTS_LIST_MAX_LIMIT,
	cursorOf,
	draftPageFilter,
	loadQueueList,
	type ListPageOptions
} from '#lib/server/post-list.js';
import { listConnections as loadConnectionList } from '#lib/server/connection-list.js';
import { loadOwnedDraft } from '#lib/server/draft-record.js';

/**
 * Said for an id that is not one of the user's accounts and for an account that
 * is not active. It names the fix without "need reconnect", which the
 * browser's error copy would turn into "password or token expired".
 */
const UNCONNECTED_ACCOUNTS =
	"One or more accounts aren't connected or no longer exist — reconnect or uncheck them";

export type OperationContext = Pick<App.Locals, 'db' | 'env' | 'media'> & {
	bindings?: object;
	budget?: SubrequestBudget;
	waitUntil?: (promise: Promise<unknown>) => void;
};
function invalid(message: string, status = 400, details?: Record<string, unknown>): never {
	throw new ApiOperationError(message, status, details);
}

const MAX_VALIDATE_LENGTH = 200_000;

export function validatePost(input: {
	text?: unknown;
	platform?: unknown;
	maxCharacters?: unknown;
}) {
	const text = String(input.text || '');
	// Five validators run over this: an unbounded body is free CPU for any read-only key.
	if (text.length > MAX_VALIDATE_LENGTH)
		invalid(`text must be ${MAX_VALIDATE_LENGTH} characters or fewer`, 413);
	const platform = input.platform as PlatformId | undefined;
	const maxCharacters = input.maxCharacters as number | undefined;
	const bluesky = validateBlueskyText(text),
		mastodon = validateMastodonText(text, maxCharacters ?? 500),
		linkedin = validateLinkedinText(text),
		threads = validateThreadsText(text),
		instagram = validateInstagramText(text),
		facebook = validateFacebookText(text),
		youtube = validateYoutubeText(text),
		x = validateXText(text),
		telegram = validateTelegramText(text);
	const issues =
		platform && isPlatformId(platform)
			? getProvider(platform).validate({ text }, { maxCharacters })
			: [];
	return {
		graphemes: countGraphemes(text),
		mastodonLength: mastodonWeightedLength(text),
		bluesky,
		mastodon,
		linkedin,
		threads,
		instagram,
		facebook,
		youtube,
		x,
		telegram,
		issues
	};
}
export async function updateDraft(
	ctx: OperationContext,
	userId: string,
	id: string,
	body: unknown
) {
	const old = await first(
		ctx.db
			.select()
			.from(drafts)
			.where(and(eq(drafts.id, id), eq(drafts.userId, userId)))
	);
	if (!old) invalid('Not found', 404);
	const liveTargets = await ctx.db
		.select()
		.from(publishTargets)
		.where(eq(publishTargets.draftId, id));
	const blocked = draftEditBlock(liveTargets);
	if (blocked) invalid(blocked, 409);
	if (!body || typeof body !== 'object') invalid('Invalid JSON body');
	const input = body as Record<string, unknown>;
	const selection = normalizeSelectedConnectionIds(input.selectedConnectionIds);
	if (!selection.ok) invalid(selection.error);
	// Validate before the UPDATE: a non-string would reach the driver as a 500.
	const patch: { title?: string | null; baseBody?: string; selectedConnectionIds?: string } = {};
	if (input.title !== undefined) {
		const title = parseDraftTitle(input.title);
		if (!title.ok) invalid(title.error);
		patch.title = title.value;
	}
	if (input.baseBody !== undefined) {
		const text = parseDraftBody(input.baseBody);
		if (!text.ok) invalid(text.error);
		patch.baseBody = text.value;
	}
	if (selection.value !== undefined) patch.selectedConnectionIds = selection.value;
	await ctx.db
		.update(drafts)
		.set({ ...patch, updatedAt: new Date() })
		.where(eq(drafts.id, id));
	return { ok: true as const };
}

// get, Images, put and the meta write, plus room for the publish after.
const JPEG_COPY_CALLS = 4;
const JPEG_COPY_RESERVE = 25;

/**
 * A PNG or WebP attached before 1.21, or uploaded through the API, has no
 * JPEG copy for Instagram. With the Images binding the server makes the copy
 * and keeps it, so it happens once. Returns true when the request's call
 * budget ran short and some were left for the next try.
 */
async function makeMissingJpegCopies(ctx: OperationContext, draftId: string): Promise<boolean> {
	const images = (ctx.bindings as { IMAGES?: ImageResizer } | undefined)?.IMAGES;
	if (!images) return false;
	const rows = await ctx.db.select().from(draftMedia).where(eq(draftMedia.draftId, draftId));
	const missing = rows.filter((row) => {
		const mime = (row.mime || '').toLowerCase();
		if (mime !== 'image/png' && mime !== 'image/webp') return false;
		return !parseJson<StoredImageMeta>(row.metaJson, {}).jpeg;
	});
	for (const row of missing) {
		if (ctx.budget && ctx.budget.remaining < JPEG_COPY_CALLS + JPEG_COPY_RESERVE) return true;
		ctx.budget?.count();
		if (!(await makeStoredJpegCopy(ctx.media, row.storageKey, row.width, images))) continue;
		const meta: StoredImageMeta = {
			...parseJson<StoredImageMeta>(row.metaJson, {}),
			jpeg: { v: 1 }
		};
		await ctx.db
			.update(draftMedia)
			.set({ metaJson: JSON.stringify(meta) })
			.where(eq(draftMedia.id, row.id));
	}
	return false;
}

/**
 * Instagram refuses a post without a photo or video, and a few other shapes
 * the rest take. Every other platform's problems surface when it is sent, but
 * these are certain, so the request is refused before anything is written:
 * an API client learns now, not at the scheduled time.
 */
async function refuseUnfitForInstagram(
	ctx: OperationContext,
	draftId: string,
	conns: Array<{ platform: string }>
) {
	if (!conns.some((c) => c.platform === 'instagram')) return;
	const deferred = await makeMissingJpegCopies(ctx, draftId);
	const content = await buildNormalizedPost(ctx.db, draftId, 'instagram');
	const issues = getProvider('instagram').validate(content);
	if (issues.length) {
		if (deferred && issues.some((issue) => issue.message.includes('JPEG'))) {
			invalid('Instagram: still making JPEG copies of the photos — try again', 503, {
				platform: 'instagram',
				retryable: true
			});
		}
		invalid(`Instagram: ${issues[0].message}`, 400, {
			platform: 'instagram',
			issues: issues.map((issue) => issue.message)
		});
	}
}

export async function scheduleDraft(
	ctx: OperationContext,
	userId: string,
	draftId: string,
	body: unknown
) {
	const draft = await first(
		ctx.db
			.select()
			.from(drafts)
			.where(and(eq(drafts.id, draftId), eq(drafts.userId, userId)))
	);
	if (!draft) invalid('Not found', 404);
	if (!body || typeof body !== 'object') invalid('Invalid JSON body');
	const input = body as { connectionIds?: unknown; runAt?: unknown; cancelOthers?: unknown };
	const now = new Date();
	if (connectionIdsOverflow(input.connectionIds)) invalid('Too many connections (max 10)');
	if (input.cancelOthers !== undefined && typeof input.cancelOthers !== 'boolean')
		invalid('cancelOthers must be a boolean');
	const ids = normalizeConnectionIds(input.connectionIds);
	const runAt = input.runAt ? new Date(input.runAt as string) : null;
	if (!ids.length) invalid('connectionIds required');
	const problem = runAtError(input.runAt, now);
	if (problem) invalid(problem);
	if (!runAt) invalid('runAt required (ISO date)');
	const conns = await ctx.db
		.select()
		.from(connections)
		.where(
			and(
				eq(connections.userId, userId),
				inArray(connections.id, ids),
				eq(connections.status, 'active')
			)
		);
	if (conns.length !== ids.length) invalid(UNCONNECTED_ACCOUNTS);
	const classified = await classifyConnections(ctx.db, draftId, conns, now);
	const already = classified.filter((i) => i.kind === 'published').map((i) => i.connectionId);
	const flight = classified.filter((i) => i.kind === 'inFlight').map((i) => i.connectionId);
	if (already.length || flight.length)
		invalid(flight.length ? 'Already publishing' : 'Already published', 409, {
			alreadyPublished: already,
			inFlight: flight
		});
	await refuseUnfitForInstagram(ctx, draftId, conns);
	const ensured = await ensureTargets(ctx.db, draftId, conns, 'schedule', runAt, now);
	const blocked = ensured.filter((i) => i.alreadyPublished || i.inFlight);
	if (blocked.length)
		invalid(blocked.some((i) => i.inFlight) ? 'Already publishing' : 'Already published', 409, {
			alreadyPublished: blocked.filter((i) => i.alreadyPublished).map((i) => i.target.connectionId),
			inFlight: blocked.filter((i) => i.inFlight).map((i) => i.target.connectionId)
		});
	// Opt-in, so the API stays additive: the composer sends the whole destination
	// list, and an account taken off it must not keep its old time. Only rows
	// still waiting are touched; a jobId means the tick is already sending it.
	const cancelled = input.cancelOthers
		? await ctx.db
				.update(publishTargets)
				.set({ status: 'cancelled', jobId: null, scheduledFor: null, updatedAt: now })
				.where(
					and(
						eq(publishTargets.draftId, draftId),
						notInArray(publishTargets.connectionId, ids),
						inArray(publishTargets.status, ['scheduled', 'pending']),
						isNull(publishTargets.remotePostId),
						isNull(publishTargets.jobId)
					)
				)
				.returning({ connectionId: publishTargets.connectionId })
		: [];
	await refreshDraftStatus(ctx.db, draftId);
	return {
		targets: ensured.map((i) => i.target),
		scheduledFor: runAt.toISOString(),
		cancelled: [...new Set(cancelled.map((row) => row.connectionId))]
	};
}

export async function cancelDelivery(ctx: OperationContext, userId: string, id: string) {
	const target = await first(ctx.db.select().from(publishTargets).where(eq(publishTargets.id, id)));
	if (!target) invalid('Not found', 404);
	const draft = await first(ctx.db.select().from(drafts).where(eq(drafts.id, target.draftId)));
	if (!draft || draft.userId !== userId) invalid('Not found', 404);
	if (target.status === 'published' || target.remotePostId) invalid('Already published');
	if (target.status === 'cancelled') return { target };
	const now = new Date();
	const blocked = refuseInFlightOrPublished(target, now);
	if (blocked) invalid(blocked, 409);
	const stale = new Date(now.getTime() - STALE_CLAIM_MS);
	const [updated] = await ctx.db
		.update(publishTargets)
		.set({ status: 'cancelled', jobId: null, scheduledFor: null, updatedAt: now })
		.where(
			and(
				eq(publishTargets.id, id),
				or(
					inArray(publishTargets.status, ['pending', 'scheduled', 'failed']),
					and(eq(publishTargets.status, 'publishing'), lte(publishTargets.updatedAt, stale))
				)
			)
		)
		.returning();
	if (!updated) {
		const latest = await first(
			ctx.db.select().from(publishTargets).where(eq(publishTargets.id, id))
		);
		if (latest?.status === 'cancelled') return { target: latest };
		if (latest?.remotePostId || latest?.status === 'published') invalid('Already published');
		invalid('Already publishing', 409);
	}
	await refreshDraftStatus(ctx.db, target.draftId);
	return { target: updated };
}

export async function retryDelivery(ctx: OperationContext, userId: string, id: string) {
	const target = await first(ctx.db.select().from(publishTargets).where(eq(publishTargets.id, id)));
	if (!target) invalid('Not found', 404);
	const draft = await first(ctx.db.select().from(drafts).where(eq(drafts.id, target.draftId)));
	if (!draft || draft.userId !== userId) invalid('Not found', 404);
	const now = new Date();
	if (target.remotePostId)
		return { status: 'published', remotePostId: target.remotePostId, skipped: true };
	const blocked = refuseInFlightOrPublished(target, now);
	if (blocked) invalid(blocked, 409);
	const conn = await first(
		ctx.db.select().from(connections).where(eq(connections.id, target.connectionId))
	);
	if (!conn || conn.userId !== userId) invalid('Not found', 404);
	if (conn.status !== 'active') invalid('Account needs reconnect', 409);
	const stale = new Date(now.getTime() - STALE_CLAIM_MS);
	const reset = await ctx.db
		.update(publishTargets)
		.set({
			// A manual retry is fresh intent: clear stale claims and the attempt budget.
			status: 'pending',
			scheduledFor: null,
			errorMessage: null,
			jobId: null,
			attemptCount: 0,
			updatedAt: now
		})
		.where(
			and(
				eq(publishTargets.id, id),
				isNull(publishTargets.remotePostId),
				or(
					inArray(publishTargets.status, ['pending', 'scheduled', 'failed', 'cancelled']),
					and(eq(publishTargets.status, 'publishing'), lte(publishTargets.updatedAt, stale))
				)
			)
		)
		.returning({ id: publishTargets.id });
	if (!reset.length) {
		const latest = await first(
			ctx.db.select().from(publishTargets).where(eq(publishTargets.id, id))
		);
		if (latest?.remotePostId)
			return { status: 'published', remotePostId: latest.remotePostId, skipped: true };
		invalid('Already publishing', 409);
	}
	// The budget lets a video upload park before the request runs out of calls.
	const task = publishTarget(ctx.db, ctx.env, ctx.media, id, {
		now,
		budget: ctx.budget,
		mustTry: true,
		deadline: now.getTime() + INLINE_PUBLISH_MS
	});
	ctx.waitUntil?.(task.then(() => undefined).catch(() => undefined));
	return task;
}

export async function rescheduleDelivery(
	ctx: OperationContext,
	userId: string,
	id: string,
	body: unknown
) {
	const target = await first(ctx.db.select().from(publishTargets).where(eq(publishTargets.id, id)));
	if (!target) invalid('Not found', 404);
	const draft = await first(ctx.db.select().from(drafts).where(eq(drafts.id, target.draftId)));
	if (!draft || draft.userId !== userId) invalid('Not found', 404);
	const now = new Date();
	const blocked = refuseInFlightOrPublished(target, now);
	if (blocked) invalid(blocked, 409);
	if (target.status === 'cancelled') invalid('Cancelled — retry instead');
	if (!body || typeof body !== 'object') invalid('Invalid JSON body');
	const input = body as { runAt?: unknown };
	const runAt = input.runAt ? new Date(input.runAt as string) : null;
	const problem = runAtError(input.runAt, now);
	if (problem) invalid(problem);
	if (!runAt) invalid('runAt required', 400);
	const conn = await first(
		ctx.db.select().from(connections).where(eq(connections.id, target.connectionId))
	);
	if (!conn || conn.userId !== userId) invalid('Not found', 404);
	if (conn.status !== 'active') invalid('Account needs reconnect', 409);
	const stale = new Date(now.getTime() - STALE_CLAIM_MS);
	const updated = await ctx.db
		.update(publishTargets)
		.set({
			status: 'scheduled',
			scheduledFor: runAt,
			errorMessage: null,
			jobId: null,
			attemptCount: 0,
			updatedAt: now
		})
		.where(
			and(
				eq(publishTargets.id, id),
				isNull(publishTargets.remotePostId),
				or(
					inArray(publishTargets.status, ['pending', 'scheduled', 'failed']),
					and(eq(publishTargets.status, 'publishing'), lte(publishTargets.updatedAt, stale))
				)
			)
		)
		.returning({ id: publishTargets.id });
	if (!updated.length) {
		const latest = await first(
			ctx.db.select().from(publishTargets).where(eq(publishTargets.id, id))
		);
		if (latest?.remotePostId) invalid('Already published', 409);
		invalid('Already publishing', 409);
	}
	await refreshDraftStatus(ctx.db, target.draftId);
	return { ok: true as const, scheduledFor: runAt.toISOString() };
}

// 12 bound parameters per media row; D1 caps a query at 100.
const MEDIA_INSERT_CHUNK = 8;
const VISIBILITIES = new Set(['public', 'unlisted', 'private', 'direct']);
const YOUTUBE_PRIVACIES = new Set(['public', 'unlisted', 'private']);

export async function listDrafts(
	ctx: OperationContext,
	userId: string,
	requestedLimit?: number,
	opts: ListPageOptions = {}
) {
	const limit = Number.isFinite(requestedLimit)
		? Math.min(DRAFTS_LIST_MAX_LIMIT, Math.max(1, Math.floor(requestedLimit!)))
		: DRAFTS_LIST_LIMIT;
	const rows = await ctx.db
		.select()
		.from(drafts)
		.where(draftPageFilter(userId, opts))
		.orderBy(desc(drafts.updatedAt), desc(drafts.id))
		.limit(limit + 1);
	const hasMore = rows.length > limit;
	const page = hasMore ? rows.slice(0, limit) : rows;
	const last = page.at(-1);
	type VariantRow = InferSelectModel<typeof draftVariants>;
	type MediaRow = InferSelectModel<typeof draftMedia>;
	type TargetRow = InferSelectModel<typeof publishTargets>;
	const ids = page.map((draft) => draft.id);
	const variants: VariantRow[] = [];
	const media: MediaRow[] = [];
	const targets: TargetRow[] = [];
	for (const chunk of chunkIds(ids)) {
		const [variantRows, mediaRows, targetRows] = (await batchQueries(ctx.db, [
			ctx.db.select().from(draftVariants).where(inArray(draftVariants.draftId, chunk)),
			ctx.db.select().from(draftMedia).where(inArray(draftMedia.draftId, chunk)),
			ctx.db.select().from(publishTargets).where(inArray(publishTargets.draftId, chunk))
		])) as [VariantRow[], MediaRow[], TargetRow[]];
		variants.push(...variantRows);
		media.push(...mediaRows);
		targets.push(...targetRows);
	}
	const connectionIds = [...new Set(targets.map((target) => target.connectionId))];
	const connectionRows: Array<
		Pick<InferSelectModel<typeof connections>, 'id' | 'platform' | 'handle' | 'displayName'>
	> = [];
	for (const chunk of chunkIds(connectionIds)) {
		connectionRows.push(
			...(await ctx.db
				.select({
					id: connections.id,
					platform: connections.platform,
					handle: connections.handle,
					displayName: connections.displayName
				})
				.from(connections)
				.where(inArray(connections.id, chunk)))
		);
	}
	const connectionById = new Map(connectionRows.map((connection) => [connection.id, connection]));
	const variantsByDraft = new Map<string, VariantRow[]>();
	const mediaByDraft = new Map<string, MediaRow[]>();
	const targetsByDraft = new Map<
		string,
		Array<TargetRow & { connection?: (typeof connectionRows)[number] }>
	>();
	for (const variant of variants)
		variantsByDraft.set(variant.draftId, [
			...(variantsByDraft.get(variant.draftId) ?? []),
			variant
		]);
	for (const item of media)
		mediaByDraft.set(item.draftId, [...(mediaByDraft.get(item.draftId) ?? []), item]);
	for (const target of targets)
		targetsByDraft.set(target.draftId, [
			...(targetsByDraft.get(target.draftId) ?? []),
			{ ...target, connection: connectionById.get(target.connectionId) }
		]);
	return {
		drafts: page.map((draft) =>
			serializeDraft(draft, {
				variants: variantsByDraft.get(draft.id) ?? [],
				media: mediaByDraft.get(draft.id) ?? [],
				targets: targetsByDraft.get(draft.id) ?? []
			})
		),
		hasMore,
		next: hasMore && last ? cursorOf(last) : null
	};
}

export async function createDraft(
	ctx: OperationContext,
	userId: string,
	input: Record<string, unknown>
) {
	const selected = normalizeSelectedConnectionIds(input.selectedConnectionIds);
	if (!selected.ok) invalid(selected.error);
	const title = parseDraftTitle(input.title ?? null);
	if (!title.ok) invalid(title.error);
	const body = parseDraftBody(input.baseBody ?? '');
	if (!body.ok) invalid(body.error);
	const now = new Date();
	const [draft] = await ctx.db
		.insert(drafts)
		.values({
			id: newId(),
			userId,
			title: title.value,
			baseBody: body.value,
			...(selected.value !== undefined ? { selectedConnectionIds: selected.value } : {}),
			status: 'draft',
			createdAt: now,
			updatedAt: now
		})
		.returning();
	return { draft: serializeDraft(draft, { variants: [], media: [], targets: [] }) };
}

/**
 * The copy's media rows point at the original's stored files instead of new
 * copies of them; a file is deleted only with the last row that uses it.
 * Targets are not copied; the clone starts as a plain draft.
 */
export async function duplicateDraft(ctx: OperationContext, userId: string, draftId: string) {
	const source = await first(
		ctx.db
			.select()
			.from(drafts)
			.where(and(eq(drafts.id, draftId), eq(drafts.userId, userId)))
	);
	if (!source) invalid('Not found', 404);
	const variants = await ctx.db
		.select()
		.from(draftVariants)
		.where(eq(draftVariants.draftId, source.id));
	const media = await ctx.db.select().from(draftMedia).where(eq(draftMedia.draftId, source.id));
	const now = new Date();
	const newDraftId = newId();
	try {
		const [draft] = await ctx.db
			.insert(drafts)
			.values({
				id: newDraftId,
				userId,
				title: source.title,
				baseBody: source.baseBody,
				selectedConnectionIds: source.selectedConnectionIds,
				status: 'draft',
				createdAt: now,
				updatedAt: now
			})
			.returning();
		const newVariants = variants.length
			? await ctx.db
					.insert(draftVariants)
					.values(
						variants.map((variant) => ({
							id: newId(),
							draftId: newDraftId,
							platform: variant.platform,
							body: variant.body,
							optionsJson: variant.optionsJson,
							createdAt: now,
							updatedAt: now
						}))
					)
					.returning()
			: [];
		// A missing object skips that attachment rather than failing the copy.
		const mediaValues: Array<typeof draftMedia.$inferInsert> = [];
		for (const item of media) {
			// Only a key saveMediaBytes minted is shared; the serving routes refuse any other.
			try {
				assertSafeStorageKey(item.storageKey);
			} catch {
				continue;
			}
			if (ctx.media.size && (await ctx.media.size(item.storageKey)) === null) continue;
			mediaValues.push({
				id: newId(),
				draftId: newDraftId,
				storageKey: item.storageKey,
				mime: item.mime,
				size: item.size,
				width: item.width,
				height: item.height,
				metaJson: item.metaJson,
				altText: item.altText,
				sortOrder: item.sortOrder,
				segmentIndex: item.segmentIndex,
				createdAt: now
			});
		}
		const newMedia = [];
		for (let index = 0; index < mediaValues.length; index += MEDIA_INSERT_CHUNK) {
			newMedia.push(
				...(await ctx.db
					.insert(draftMedia)
					.values(mediaValues.slice(index, index + MEDIA_INSERT_CHUNK))
					.returning())
			);
		}
		return {
			draft: serializeDraft(draft, { variants: newVariants, media: newMedia, targets: [] })
		};
	} catch (error) {
		await ctx.db
			.delete(drafts)
			.where(eq(drafts.id, newDraftId))
			.catch(() => {});
		throw error;
	}
}

// Bad options would otherwise surface only at publish, as a provider error. Mirrors provider.validate.
function validateVariantOptions(options: unknown): string | null {
	if (options === undefined) return null;
	if (!options || typeof options !== 'object' || Array.isArray(options))
		return 'options must be an object';
	const value = options as Record<string, unknown>;
	if (
		value.visibility !== undefined &&
		(typeof value.visibility !== 'string' || !VISIBILITIES.has(value.visibility))
	)
		return 'Invalid visibility';
	if (
		value.spoilerText !== undefined &&
		value.spoilerText !== null &&
		(typeof value.spoilerText !== 'string' || value.spoilerText.length > 10_000)
	)
		return 'Invalid spoilerText';
	if (value.poll !== undefined && value.poll !== null) {
		const poll = validatePollConfig(value.poll);
		if (!poll.ok) return poll.error;
	}
	if (
		value.threadSegments !== undefined &&
		(!Array.isArray(value.threadSegments) ||
			value.threadSegments.some((segment) => typeof segment !== 'string'))
	)
		return 'threadSegments must be an array of strings';
	const topic = validateThreadsTopic(value.topicTag);
	if (!topic.ok) return topic.error;
	if (value.youtubeTitle !== undefined && value.youtubeTitle !== null) {
		if (typeof value.youtubeTitle !== 'string') return 'youtubeTitle must be a string';
		if (countGraphemes(value.youtubeTitle.trim()) > YOUTUBE_MAX_TITLE_CHARS) {
			return `YouTube title max ${YOUTUBE_MAX_TITLE_CHARS} characters`;
		}
	}
	if (
		value.youtubePrivacy !== undefined &&
		value.youtubePrivacy !== null &&
		(typeof value.youtubePrivacy !== 'string' || !YOUTUBE_PRIVACIES.has(value.youtubePrivacy))
	) {
		return 'youtubePrivacy must be public, unlisted, or private';
	}
	return null;
}

async function ensureDraftEditable(ctx: OperationContext, draftId: string) {
	const targets = await ctx.db
		.select()
		.from(publishTargets)
		.where(eq(publishTargets.draftId, draftId));
	const blocked = draftEditBlock(targets);
	if (blocked) invalid(blocked, 409);
}

export async function setDraftVariant(
	ctx: OperationContext,
	userId: string,
	draftId: string,
	input: unknown
) {
	const draft = await first(
		ctx.db
			.select()
			.from(drafts)
			.where(and(eq(drafts.id, draftId), eq(drafts.userId, userId)))
	);
	if (!draft) invalid('Not found', 404);
	await ensureDraftEditable(ctx, draftId);
	if (!input || typeof input !== 'object') invalid('Invalid JSON body');
	const fields = input as Record<string, unknown>;
	const optionsError = validateVariantOptions(fields.options);
	if (optionsError) invalid(optionsError);
	const options =
		fields.options && typeof fields.options === 'object'
			? (fields.options as Record<string, unknown>)
			: {};
	const segments = parseThreadSegments(options.threadSegments ?? []);
	if (!segments.ok) invalid(segments.error);
	if (fields.body !== undefined) {
		const body = parseSegmentBody(fields.body);
		if (!body.ok) invalid(body.error);
	}
	const platform = String(fields.platform || '');
	if (!isPlatformId(platform)) invalid('Unsupported platform');
	if (platform !== 'threads' && options.topicTag !== undefined && options.topicTag !== null)
		invalid('Topic tags are only for Threads');
	if (
		platform !== 'youtube' &&
		((options.youtubeTitle !== undefined && options.youtubeTitle !== null) ||
			(options.youtubePrivacy !== undefined && options.youtubePrivacy !== null))
	)
		invalid('YouTube options are only for YouTube');
	const existing = await first(
		ctx.db
			.select()
			.from(draftVariants)
			.where(and(eq(draftVariants.draftId, draftId), eq(draftVariants.platform, platform)))
	);
	const now = new Date();
	const optionsJson =
		fields.options !== undefined
			? JSON.stringify(fields.options ?? {})
			: (existing?.optionsJson ?? '{}');
	// Bound the whole column: many full-length thread segments would be a driver error, not a 400.
	if (optionsJson.length > MAX_VARIANT_OPTIONS_LENGTH)
		invalid(
			`Variant options are too large to save (${optionsJson.length} characters, max ${MAX_VARIANT_OPTIONS_LENGTH})`
		);
	const variant = existing
		? (
				await ctx.db
					.update(draftVariants)
					.set({
						body: fields.body !== undefined ? (fields.body as string | null) : existing.body,
						optionsJson,
						updatedAt: now
					})
					.where(eq(draftVariants.id, existing.id))
					.returning()
			)[0]
		: (
				await ctx.db
					.insert(draftVariants)
					.values({
						id: newId(),
						draftId,
						platform,
						body: (fields.body ?? null) as string | null,
						optionsJson,
						createdAt: now,
						updatedAt: now
					})
					.returning()
			)[0];
	return { variant: serializeVariant(variant) };
}

export async function deleteDraftVariant(
	ctx: OperationContext,
	userId: string,
	draftId: string,
	platform: string | null
) {
	const draft = await first(
		ctx.db
			.select()
			.from(drafts)
			.where(and(eq(drafts.id, draftId), eq(drafts.userId, userId)))
	);
	if (!draft) invalid('Not found', 404);
	await ensureDraftEditable(ctx, draftId);
	if (!platform) invalid('platform required');
	await ctx.db
		.delete(draftVariants)
		.where(and(eq(draftVariants.draftId, draftId), eq(draftVariants.platform, platform)));
	return { ok: true as const };
}

/** Left for the next scheduler tick because this request's call budget might not cover it. */
function queuedResult(
	targetId: string,
	conn: { id: string; platform: string; handle: string | null; displayName: string | null }
) {
	return {
		targetId,
		connectionId: conn.id,
		platform: conn.platform,
		handle: conn.handle,
		displayName: conn.displayName,
		status: 'pending',
		permalink: null,
		error: null,
		skipped: true,
		deferred: true
	};
}

export async function publishDraft(
	ctx: OperationContext,
	userId: string,
	draftId: string,
	requestBody: unknown
) {
	const deadline = Date.now() + INLINE_PUBLISH_MS;
	const draft = await first(
		ctx.db
			.select()
			.from(drafts)
			.where(and(eq(drafts.id, draftId), eq(drafts.userId, userId)))
	);
	if (!draft) invalid('Not found', 404);
	if (!requestBody || typeof requestBody !== 'object') invalid('Invalid JSON body');
	const connectionIdsInput = (requestBody as Record<string, unknown>).connectionIds;
	if (connectionIdsOverflow(connectionIdsInput)) invalid('Too many connections (max 10)');
	const connectionIds = normalizeConnectionIds(connectionIdsInput);
	if (!connectionIds.length) invalid('connectionIds required');
	const userConnections = await ctx.db
		.select()
		.from(connections)
		.where(
			and(
				eq(connections.userId, userId),
				inArray(connections.id, connectionIds),
				eq(connections.status, 'active')
			)
		);
	if (userConnections.length !== connectionIds.length) invalid(UNCONNECTED_ACCOUNTS);
	// Refuse concurrent publishes of the same connections. Already-published ones pass
	// through as skipped, so re-posting a partly published draft still works.
	const now = new Date();
	const classified = await classifyConnections(ctx.db, draftId, userConnections, now);
	const inFlight = classified
		.filter((item) => item.kind === 'inFlight')
		.map((item) => item.connectionId);
	if (inFlight.length) invalid('Already publishing', 409, { inFlight });
	const published = new Set(
		classified.filter((item) => item.kind === 'published').map((item) => item.connectionId)
	);
	await refuseUnfitForInstagram(
		ctx,
		draftId,
		userConnections.filter((row) => !published.has(row.id))
	);
	const ensured = await ensureTargets(ctx.db, draftId, userConnections, 'now', null, now);
	const results = [];
	let stopped: string | null = null;
	// Once one target is left for the scheduler, the rest follow it.
	let deferring = false;
	let attempted = 0;
	for (const item of ensured) {
		const connection = userConnections.find((row) => row.id === item.target.connectionId);
		if (!connection) continue;
		if (item.alreadyPublished) {
			results.push({
				targetId: item.target.id,
				connectionId: connection.id,
				platform: connection.platform,
				handle: connection.handle,
				displayName: connection.displayName,
				status: 'published',
				permalink: item.target.remoteUrl ?? null,
				error: null,
				skipped: true
			});
			continue;
		}
		if (item.inFlight) {
			results.push({
				targetId: item.target.id,
				connectionId: connection.id,
				platform: connection.platform,
				handle: connection.handle,
				displayName: connection.displayName,
				status: 'publishing',
				permalink: null,
				error: null,
				skipped: true,
				inFlight: true
			});
			continue;
		}
		if (deferring) {
			results.push(queuedResult(item.target.id, connection));
			continue;
		}
		try {
			const task = publishTarget(ctx.db, ctx.env, ctx.media, item.target.id, {
				budget: ctx.budget,
				mustTry: attempted === 0,
				deadline
			});
			// Keeps the publish running if the client disconnects mid-request.
			ctx.waitUntil?.(task.then(() => undefined).catch(() => undefined));
			const result = await task;
			if (result.deferred) {
				deferring = true;
				results.push(queuedResult(item.target.id, connection));
				continue;
			}
			attempted += 1;
			const row = await first(
				ctx.db.select().from(publishTargets).where(eq(publishTargets.id, item.target.id))
			);
			results.push({
				targetId: item.target.id,
				connectionId: connection.id,
				platform: connection.platform,
				handle: connection.handle,
				displayName: connection.displayName,
				status: result.status,
				permalink: row?.remoteUrl ?? null,
				error: result.error ?? row?.errorMessage ?? null,
				skipped: result.skipped ?? false
			});
		} catch (error) {
			// Infrastructure, not the provider (usually D1's per-invocation limit): the next
			// target would fail too, so stop and report what did publish instead of a 500.
			console.error('[publish] aborted', item.target.id, error);
			stopped =
				humanizedCause(error instanceof Error ? error.message : String(error)) ??
				'Publishing stopped early — try again for the rest';
			break;
		}
	}
	const draftAfter = await first(ctx.db.select().from(drafts).where(eq(drafts.id, draftId)));
	const targets = await ctx.db
		.select()
		.from(publishTargets)
		.where(eq(publishTargets.draftId, draftId));
	return {
		results,
		...(stopped !== null ? { stopped: true, stoppedError: stopped } : {}),
		draft: draftAfter
			? serializeDraft(draftAfter, {
					targets: targets.map((target) => {
						const connection = userConnections.find((row) => row.id === target.connectionId);
						return {
							...target,
							connection: connection
								? { id: connection.id, platform: connection.platform, handle: connection.handle }
								: undefined
						};
					})
				})
			: null
	};
}

export function listConnections(ctx: OperationContext, userId: string) {
	return loadConnectionList(
		ctx.db,
		ctx.env,
		userId,
		ctx.waitUntil ? { schedule: ctx.waitUntil } : {}
	);
}

export async function getDraft(ctx: OperationContext, userId: string, draftId: string) {
	const draft = await loadOwnedDraft(ctx.db, draftId, userId);
	if (!draft) invalid('Not found', 404);
	return { draft };
}

export async function deleteDraft(ctx: OperationContext, userId: string, draftId: string) {
	const existing = await first(
		ctx.db
			.select()
			.from(drafts)
			.where(and(eq(drafts.id, draftId), eq(drafts.userId, userId)))
	);
	if (!existing) invalid('Not found', 404);
	const liveTargets = await ctx.db
		.select()
		.from(publishTargets)
		.where(eq(publishTargets.draftId, draftId));
	// Deleting mid-publish would orphan the remote post and race media cleanup.
	if (draftHasInFlightPublish(liveTargets))
		invalid('Publishing in progress — try again shortly', 409);
	const files = await ctx.db.select().from(draftMedia).where(eq(draftMedia.draftId, draftId));
	const orphanKeys = await keysUsedOnlyBy(
		ctx.db,
		files.map((file) => file.storageKey),
		{ draftId }
	);
	// Delete the draft row first so a concurrent publish or duplicate cannot
	// read a live draft whose R2 objects are being deleted out from under it.
	// The check above ran a query earlier: a claim that started since then is
	// caught here, in the same statement as the delete.
	const staleBefore = new Date(Date.now() - STALE_CLAIM_MS);
	const sending = ctx.db
		.select({ id: publishTargets.id })
		.from(publishTargets)
		.where(
			and(
				eq(publishTargets.draftId, drafts.id),
				gt(publishTargets.updatedAt, staleBefore),
				or(
					isNotNull(publishTargets.jobId),
					and(eq(publishTargets.status, 'publishing'), isNull(publishTargets.remotePostId))
				)
			)
		);
	const deleted = await ctx.db
		.delete(drafts)
		.where(and(eq(drafts.id, draftId), eq(drafts.userId, userId), notExists(sending)))
		.returning({ id: drafts.id });
	if (deleted.length) {
		await deleteMediaObjects(ctx.media, orphanKeys);
	} else if (
		await first(ctx.db.select({ id: drafts.id }).from(drafts).where(eq(drafts.id, draftId)))
	) {
		invalid('Publishing in progress — try again shortly', 409);
	}
	return { ok: true as const };
}

export function listQueue(ctx: OperationContext, userId: string, limit: number) {
	return loadQueueList(
		ctx.db,
		ctx.env,
		userId,
		limit,
		ctx.waitUntil ? { schedule: ctx.waitUntil } : {}
	);
}

export async function listMedia(
	ctx: OperationContext,
	userId: string,
	input: { limit?: number; before?: string | null } = {}
) {
	const rawLimit = input.limit ?? LIBRARY_PAGE_LIMIT;
	const limit = Math.min(LIBRARY_PAGE_MAX_LIMIT, Math.max(1, Math.floor(rawLimit)));
	const before = parseLibraryCursor(input.before);
	return listMediaLibrary(ctx.db, userId, { limit, before });
}

const REUSE_NOT_FOUND = 'File not found in your posts';

export async function reuseDraftMedia(
	ctx: OperationContext,
	userId: string,
	draftId: string,
	input: { storageKey?: unknown; segmentIndex?: unknown; altText?: unknown }
) {
	if (typeof input.storageKey !== 'string' || !input.storageKey) {
		invalid('storageKey required');
	}
	const draft = await first(
		ctx.db
			.select()
			.from(drafts)
			.where(and(eq(drafts.id, draftId), eq(drafts.userId, userId)))
	);
	if (!draft) invalid('Not found', 404);
	const targets = await ctx.db
		.select()
		.from(publishTargets)
		.where(eq(publishTargets.draftId, draftId));
	const blocked = draftEditBlock(targets);
	if (blocked) invalid(blocked, 409);

	const source = await newestUseOf(ctx.db, userId, input.storageKey);
	if (!source) invalid(REUSE_NOT_FOUND, 404);
	try {
		assertSafeStorageKey(source.storageKey);
	} catch {
		invalid(REUSE_NOT_FOUND, 404);
	}
	const segmentIndex = parseSegmentIndex(input.segmentIndex);
	const video = (source.mime || '').toLowerCase().startsWith('video/');
	const problem = await cardRoomCheck(ctx.db, draft, segmentIndex, {
		video,
		storesFile: false,
		size: source.size
	});
	if (problem) invalid(problem.message, problem.status);

	const stored = async () => !ctx.media.size || (await ctx.media.size(source.storageKey)) !== null;
	if (!(await stored())) invalid('This file is no longer stored', 404);

	const siblings = await ctx.db
		.select({ id: draftMedia.id })
		.from(draftMedia)
		.where(and(eq(draftMedia.draftId, draftId), eq(draftMedia.segmentIndex, segmentIndex)));
	const [media] = await ctx.db
		.insert(draftMedia)
		.values({
			id: newId(),
			draftId,
			storageKey: source.storageKey,
			mime: source.mime,
			size: source.size,
			width: source.width,
			height: source.height,
			metaJson: source.metaJson,
			altText: input.altText === undefined ? source.altText : cleanAltText(input.altText),
			sortOrder: siblings.length,
			segmentIndex,
			createdAt: new Date()
		})
		.returning();
	// The last other post using the file may have been deleted while this
	// one was attaching it, taking the file along; do not keep a row that
	// points at nothing.
	if (!(await stored())) {
		await ctx.db.delete(draftMedia).where(eq(draftMedia.id, media.id));
		invalid('This file was deleted while it was being attached', 409);
	}
	return { media: serializeMedia(media) };
}

function presentShare(appUrl: string, link: ShareLink | null) {
	if (!link) return { share: null };
	return {
		share: {
			url: `${appUrl.replace(/\/$/, '')}${sharePath(link.token)}`,
			expiresAt: link.expiresAt
		}
	};
}

async function assertOwnsDraft(ctx: OperationContext, draftId: string, userId: string) {
	const row = await first(
		ctx.db
			.select({ id: drafts.id })
			.from(drafts)
			.where(and(eq(drafts.id, draftId), eq(drafts.userId, userId)))
	);
	if (!row) invalid('Not found', 404);
}

export async function getDraftShare(ctx: OperationContext, userId: string, draftId: string) {
	await assertOwnsDraft(ctx, draftId, userId);
	const link = await currentShare(ctx.db, ctx.env.APP_ENCRYPTION_KEY, draftId);
	return presentShare(ctx.env.APP_URL, link);
}

export async function createDraftShare(
	ctx: OperationContext,
	userId: string,
	draftId: string,
	input: { expiresInDays?: unknown } = {}
) {
	const lifetime = shareLifetimeMs(input.expiresInDays ?? undefined);
	if (lifetime === null) {
		invalid(`expiresInDays must be a whole number from 1 to ${SHARE_MAX_DAYS}`);
	}
	await assertOwnsDraft(ctx, draftId, userId);
	const targets = await ctx.db
		.select({ status: publishTargets.status, remotePostId: publishTargets.remotePostId })
		.from(publishTargets)
		.where(eq(publishTargets.draftId, draftId));
	if (hasGoneOut(targets)) invalid('Already published — nothing left to preview', 409);
	const link = await createShare(ctx.db, ctx.env.APP_ENCRYPTION_KEY, draftId, lifetime);
	return presentShare(ctx.env.APP_URL, link);
}

export async function revokeDraftShare(ctx: OperationContext, userId: string, draftId: string) {
	await assertOwnsDraft(ctx, draftId, userId);
	await revokeShare(ctx.db, draftId);
	return { share: null };
}

export async function getInsights(
	ctx: OperationContext,
	userId: string,
	input: { days?: string | number | null; tz?: string | null } = {},
	fallbackTimeZone?: string | null
) {
	const zone = parseTimeZone(input.tz) ?? fallbackTimeZone;
	const daysRaw = input.days === undefined || input.days === null ? null : String(input.days);
	return loadInsights(
		ctx.db,
		ctx.env,
		userId,
		daysRaw,
		zone,
		ctx.waitUntil ? { schedule: ctx.waitUntil } : undefined
	);
}
