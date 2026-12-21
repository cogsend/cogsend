import { and, desc, eq, inArray, ne } from 'drizzle-orm';
import type { AppEnv } from './env';
import type { AppDb } from './db/client';
import { connections } from './db/schema';
import { platformCredentialStatus } from './platform-credentials';
import { linkedinResolveLogoUrls } from './providers/linkedin';
import type { ConnectionCredentials } from './providers/types';
import { decryptJson } from './crypto';
import { serializeConnection } from './serialize';

/**
 * LinkedIn Page rows store the logo's asset URN in avatarUrl, because the
 * Images API's downloadUrl expires and the URN does not. Every surface that
 * ships connection rows to the client must pass them through here first: a
 * URN leaves as a resolved display URL, or as null when it cannot resolve —
 * never as the raw identifier. Fail soft per row: a dead token or a bad
 * batch response degrades that one avatar to the UI's initials fallback.
 */
export async function resolveConnectionAvatars<
	T extends { id: string; platform: string; avatarUrl: string | null }
>(db: AppDb, env: AppEnv, rows: readonly T[]): Promise<T[]> {
	const isLogoRow = (row: { platform: string; avatarUrl: string | null }): boolean =>
		row.platform === 'linkedin' &&
		typeof row.avatarUrl === 'string' &&
		row.avatarUrl.startsWith('urn:');
	const logoRows = rows.filter((row): row is T & { avatarUrl: string } => isLogoRow(row));
	if (!logoRows.length) return [...rows];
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
	const byToken = new Map<string, (typeof logoRows)[number][]>();
	for (const row of logoRows) {
		const cred = stored.find((c) => c.id === row.id);
		if (!cred) continue;
		try {
			const creds = await decryptJson<ConnectionCredentials>(
				cred.credentialsEncrypted,
				env.APP_ENCRYPTION_KEY
			);
			if (!creds.accessToken) continue;
			const list = byToken.get(creds.accessToken) ?? [];
			list.push(row);
			byToken.set(creds.accessToken, list);
		} catch {
			/* undecryptable blob: this row keeps the null avatar */
		}
	}
	const logoUrls = new Map<string, string>();
	await Promise.all(
		[...byToken].map(async ([token, list]) => {
			const resolved = await linkedinResolveLogoUrls(
				list.map((row) => row.avatarUrl),
				token
			);
			for (const row of list) {
				const url = resolved.get(row.avatarUrl);
				if (url) logoUrls.set(row.id, url);
			}
		})
	);
	return rows.map((row) =>
		isLogoRow(row) ? { ...row, avatarUrl: logoUrls.get(row.id) ?? null } : row
	);
}

/** Accounts the UI and `GET /api/connections` both show. Same payload either way. */
export async function listConnections(db: AppDb, env: AppEnv, userId: string) {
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
	const displayRows = await resolveConnectionAvatars(db, env, rows);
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
