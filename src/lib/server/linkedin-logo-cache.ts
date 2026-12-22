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

export async function readLinkedinLogoCache(db: AppDb): Promise<LinkedinLogoCache> {
	return parseJson<LinkedinLogoCache>(await readAppSetting(db, LOGO_CACHE_SETTING), {});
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
 * Record one resolution round's outcomes. The read-merge-write can drop an
 * entry when two isolates resolve at once; a dropped entry costs one
 * re-resolution later, which the budget absorbs.
 */
export async function rememberLinkedinLogoOutcomes(
	db: AppDb,
	resolved: ReadonlyMap<string, string>,
	failed: readonly string[]
): Promise<void> {
	const cache = await readLinkedinLogoCache(db);
	const now = Date.now();
	for (const [urn, url] of resolved) cache[urn] = { url, urlExpiresAt: now + LOGO_URL_TTL_MS };
	for (const urn of failed) cache[urn] = { failedAt: now };
	await writeAppSetting(db, LOGO_CACHE_SETTING, JSON.stringify(cache));
}
