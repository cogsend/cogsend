import { and, desc, eq, inArray, ne } from 'drizzle-orm';
import type { AppEnv } from './env';
import type { AppDb } from './db/client';
import { connections } from './db/schema';
import { platformCredentialStatus } from './platform-credentials';
import { linkedinResolveLogoUrls } from './providers/linkedin';
import type { ConnectionCredentials } from './providers/types';
import { decryptJson } from './crypto';
import { serializeConnection } from './serialize';
import {
	cachedLinkedinLogoUrl,
	linkedinLogoBackingOff,
	readLinkedinLogoCache,
	rememberLinkedinLogoOutcomes
} from './linkedin-logo-cache';

/** Schedules work to run after the response; the task handed over never
 *  rejects. Callers pass `locals.waitUntil` (or the MCP context's) so the
 *  resolution outlives the request that scheduled it. */
export type BackgroundTask = (task: Promise<unknown>) => void;

/**
 * LinkedIn Page rows store the logo's asset URN in avatarUrl, because the
 * Images API's downloadUrl expires and the URN does not. Every surface that
 * ships connection rows to the client must pass them through here first: a
 * URN leaves as a resolved display URL from the cache, or as null when it has
 * none yet — never as the raw identifier. Resolution never blocks the list:
 * a cache miss is resolved in the background when the caller supplies a
 * scheduler, and the row ships with the UI's initials fallback until the
 * cache holds a URL. A resolution that failed recently is left alone (the
 * backoff in linkedin-logo-cache.ts) instead of being retried per load.
 */
export async function resolveConnectionAvatars<
	T extends { id: string; platform: string; avatarUrl: string | null }
>(
	db: AppDb,
	env: AppEnv,
	rows: readonly T[],
	opts: { schedule?: BackgroundTask } = {}
): Promise<T[]> {
	const isLogoRow = (row: { platform: string; avatarUrl: string | null }): boolean =>
		row.platform === 'linkedin' &&
		typeof row.avatarUrl === 'string' &&
		row.avatarUrl.startsWith('urn:');
	const logoRows = rows.filter((row): row is T & { avatarUrl: string } => isLogoRow(row));
	if (!logoRows.length) return [...rows];
	const cache = await readLinkedinLogoCache(db);
	const now = Date.now();
	const logoUrls = new Map<string, string>();
	const pending: (T & { avatarUrl: string })[] = [];
	for (const row of logoRows) {
		const cached = cachedLinkedinLogoUrl(cache, row.avatarUrl, now);
		if (cached) logoUrls.set(row.id, cached);
		else if (!linkedinLogoBackingOff(cache, row.avatarUrl, now)) pending.push(row);
	}
	if (pending.length && opts.schedule) {
		opts.schedule(resolvePendingLogoUrns(db, env, pending).catch(() => undefined));
	}
	return rows.map((row) =>
		isLogoRow(row) ? { ...row, avatarUrl: logoUrls.get(row.id) ?? null } : row
	);
}

/** Resolves the missed URNs behind one list, then records the outcomes so
 *  later loads read them from the cache instead of calling LinkedIn again. */
async function resolvePendingLogoUrns(
	db: AppDb,
	env: AppEnv,
	logoRows: readonly { id: string; avatarUrl: string }[]
): Promise<void> {
	const stored = await db
		.select({ id: connections.id, credentialsEncrypted: connections.credentialsEncrypted })
		.from(connections)
		.where(
			inArray(
				connections.id,
				logoRows.map((row) => row.id)
			)
		);
	// One batched Images call per distinct token: pages connected from the same
	// picker submission share a token, so they resolve together, and a doomed
	// token is spent once instead of once per row.
	const byToken = new Map<string, string[]>();
	const unusable: string[] = [];
	for (const row of logoRows) {
		const cred = stored.find((c) => c.id === row.id);
		// A row whose blob is gone or carries no token can never resolve, so it
		// joins the failures: the backoff then stops every later list load from
		// re-querying and re-decrypting it forever.
		if (!cred) {
			unusable.push(row.avatarUrl);
			continue;
		}
		try {
			const creds = await decryptJson<ConnectionCredentials>(
				cred.credentialsEncrypted,
				env.APP_ENCRYPTION_KEY
			);
			if (!creds.accessToken) {
				unusable.push(row.avatarUrl);
				continue;
			}
			const list = byToken.get(creds.accessToken) ?? [];
			list.push(row.avatarUrl);
			byToken.set(creds.accessToken, list);
		} catch {
			unusable.push(row.avatarUrl);
		}
	}
	const resolved = new Map<string, string>();
	const failed: string[] = [...unusable];
	await Promise.all(
		[...byToken].map(async ([token, urns]) => {
			const urls = await linkedinResolveLogoUrls(urns, token);
			for (const urn of urns) {
				const url = urls.get(urn);
				if (url) resolved.set(urn, url);
				else failed.push(urn);
			}
		})
	);
	await rememberLinkedinLogoOutcomes(db, resolved, failed);
}

/** Accounts the UI and `GET /api/connections` both show. Same payload either way. */
export async function listConnections(
	db: AppDb,
	env: AppEnv,
	userId: string,
	opts: { schedule?: BackgroundTask } = {}
) {
	const rows = await db
		.select({
			id: connections.id,
			platform: connections.platform,
			displayName: connections.displayName,
			handle: connections.handle,
			avatarUrl: connections.avatarUrl,
			instanceUrl: connections.instanceUrl,
			status: connections.status,
			metaJson: connections.metaJson,
			createdAt: connections.createdAt
		})
		.from(connections)
		.where(and(eq(connections.userId, userId), ne(connections.status, 'disconnected')))
		.orderBy(desc(connections.createdAt));
	const { configured, secrets, envSecrets, sources, storedPairs, savedClientIds } =
		await platformCredentialStatus(db, env);
	const displayRows = await resolveConnectionAvatars(db, env, rows, opts);
	return {
		connections: displayRows.map(serializeConnection),
		configured,
		secrets,
		envSecrets,
		sources,
		storedPairs,
		savedClientIds,
		appUrl: env.APP_URL
	};
}
