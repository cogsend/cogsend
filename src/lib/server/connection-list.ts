import { and, desc, eq, inArray, ne } from 'drizzle-orm';
import type { AppEnv } from './env';
import type { AppDb } from './db/client';
import { connections } from './db/schema';
import { platformCredentialStatus } from './platform-credentials';
import { linkedinResolveLogoUrls } from './providers/linkedin';
import type { ConnectionCredentials } from './providers/types';
import { decryptJson } from './crypto';
import { serializeConnection } from './serialize';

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
	// LinkedIn Page rows store the logo's asset URN in avatarUrl, because the
	// Images API's downloadUrl expires and the URN does not. Resolve it to a
	// display URL here so neither the accounts page nor GET /api/connections
	// ever ships the URN. Fail soft both ways: an unresolvable row gets null
	// and the UI's initials avatar, never a broken image or a failed load.
	const logoRows = rows.filter(
		(row): row is (typeof rows)[number] & { avatarUrl: string } =>
			row.platform === 'linkedin' &&
			typeof row.avatarUrl === 'string' &&
			row.avatarUrl.startsWith('urn:')
	);
	const logoUrls = new Map<string, string>();
	if (logoRows.length) {
		const stored = await db
			.select({ id: connections.id, credentialsEncrypted: connections.credentialsEncrypted })
			.from(connections)
			.where(
				inArray(
					connections.id,
					logoRows.map((row) => row.id)
				)
			);
		await Promise.all(
			logoRows.map(async (row) => {
				const cred = stored.find((c) => c.id === row.id);
				if (!cred) return;
				try {
					const creds = await decryptJson<ConnectionCredentials>(
						cred.credentialsEncrypted,
						env.APP_ENCRYPTION_KEY
					);
					if (!creds.accessToken) return;
					const resolved = await linkedinResolveLogoUrls([row.avatarUrl], creds.accessToken);
					const url = resolved.get(row.avatarUrl);
					if (url) logoUrls.set(row.id, url);
				} catch {
					/* undecryptable blob or dead token: the avatar keeps its fallback */
				}
			})
		);
	}
	return {
		connections: rows.map((row) => {
			const serialized = serializeConnection(row);
			if (row.platform === 'linkedin' && row.avatarUrl?.startsWith('urn:')) {
				return { ...serialized, avatarUrl: logoUrls.get(row.id) ?? null };
			}
			return serialized;
		}),
		configured,
		secrets,
		envSecrets,
		sources,
		storedPairs,
		savedClientIds,
		appUrl: env.APP_URL
	};
}
