/**
 * LinkedIn Page logo resolutions, cached in app settings.
 *
 * The Images API call behind a resolution counts against the app's daily call
 * budget, so the lists that show avatars may not spend one per page load: a
 * resolved URL is served from the cache until it expires, and a failed
 * resolution backs off instead of retrying on the next load. Best effort
 * throughout — a lost entry costs one re-resolution later, never a failed
 * page.
 */
import { parseJson, type AppDb } from './db/client';
import { readAppSetting, writeAppSetting } from './app-settings';

const LOGO_CACHE_SETTING = 'linkedin_logo_cache';

/** How long a resolved URL is trusted. LinkedIn documents no expiry for the
 *  media.licdn.com URLs it returns (observed stable), so this caps how long a
 *  dead URL can be served and keeps each URN to one Images call a day. */
export const LOGO_URL_TTL_MS = 24 * 60 * 60 * 1000;

/** How long a failed resolution is left alone. A doomed token or an outage
 *  would otherwise retry on every page load and spend the daily budget; this
 *  caps a dead URN at four attempts a day. */
export const LOGO_FAILURE_BACKOFF_MS = 6 * 60 * 60 * 1000;

type CachedLogo = { url?: string; urlExpiresAt?: number; failedAt?: number };
export type LinkedinLogoCache = Record<string, CachedLogo>;

export async function readLinkedinLogoCache(
	db: AppDb,
	opts: { fresh?: boolean } = {}
): Promise<LinkedinLogoCache> {
	return parseJson<LinkedinLogoCache>(
		await readAppSetting(db, LOGO_CACHE_SETTING, { fresh: opts.fresh }),
		{}
	);
}

/** The cached URL for a URN, or null when absent or past its expiry. */
export function cachedLinkedinLogoUrl(
	cache: LinkedinLogoCache,
	urn: string,
	now = Date.now()
): string | null {
	const entry = cache[urn];
	return entry?.url && (entry.urlExpiresAt ?? 0) > now ? entry.url : null;
}

/** Whether a recent failure says to leave this URN alone for now. */
export function linkedinLogoBackingOff(
	cache: LinkedinLogoCache,
	urn: string,
	now = Date.now()
): boolean {
	const failedAt = cache[urn]?.failedAt;
	return failedAt !== undefined && now - failedAt < LOGO_FAILURE_BACKOFF_MS;
}

/**
 * Record one resolution round's outcomes. A URN the round resolved is kept
 * even when another token's lookup of the same URN failed in it: two rows can
 * share one logo while their tokens differ, and the live resolution is the
 * truth about the logo. The read bypasses the app-settings memo so the merge
 * does not start from a minute-old snapshot; a read-merge-write can still
 * drop an entry when two isolates resolve at once, and a dropped entry costs
 * one re-resolution later, which the budget absorbs.
 */
export async function rememberLinkedinLogoOutcomes(
	db: AppDb,
	resolved: ReadonlyMap<string, string>,
	failed: readonly string[]
): Promise<void> {
	const cache = await readLinkedinLogoCache(db, { fresh: true });
	const now = Date.now();
	for (const [urn, url] of resolved) cache[urn] = { url, urlExpiresAt: now + LOGO_URL_TTL_MS };
	for (const urn of failed) if (!resolved.has(urn)) cache[urn] = { failedAt: now };
	await writeAppSetting(db, LOGO_CACHE_SETTING, JSON.stringify(cache));
}

/** Drop a URN's failure when its Page is connected again: the backoff belongs
 *  to the old token, and leaving it would hide the logo for hours after a
 *  reconnect that fixed the cause. */
export async function forgetLinkedinLogoFailure(db: AppDb, urn: string): Promise<void> {
	const cache = await readLinkedinLogoCache(db, { fresh: true });
	if (cache[urn]?.failedAt === undefined) return;
	delete cache[urn];
	await writeAppSetting(db, LOGO_CACHE_SETTING, JSON.stringify(cache));
}
