/**
 * OAuth app credentials for LinkedIn, Threads, Instagram and X, from either of two places:
 * Worker secrets, or the form in the accounts dialog, which stores them in D1
 * encrypted with APP_ENCRYPTION_KEY (the same protection as the account tokens
 * they lead to).
 *
 * Worker secrets win for a platform whenever its required ones are all set, so
 * a deployment configured from the terminal keeps behaving exactly as before
 * and the dialog cannot override it.
 *
 * These keys bypass the app-settings cache on purpose: a value saved in one
 * isolate has to be visible to the connect request that follows it, which may
 * land on another.
 */
import { like, eq } from 'drizzle-orm';
import {
	PLATFORM_SETUP,
	platformConfigured,
	platformSecretNames,
	type OAuthPlatformId,
	type PlatformConfigured
} from '#lib/domain/platform-setup.js';
import { decryptJson, encryptJson } from './crypto';
import { first, type AppDb } from './db/client';
import { appSettings } from './db/schema';
import type { AppEnv } from './env';

export type CredentialSource = 'env' | 'app';

export type PlatformCredentials = {
	/** Keyed by secret name (`X_CLIENT_ID`), whichever source they came from. */
	values: Record<string, string>;
	source: CredentialSource;
};

const KEY_PREFIX = 'oauth_app:';

export function platformAppSettingKey(id: OAuthPlatformId): string {
	return `${KEY_PREFIX}${id}`;
}

const PLATFORM_IDS = Object.keys(PLATFORM_SETUP) as OAuthPlatformId[];

function envValues(env: AppEnv, id: OAuthPlatformId): Record<string, string> {
	const values: Record<string, string> = {};
	for (const name of platformSecretNames(id)) {
		const value = (env as unknown as Record<string, unknown>)[name];
		if (typeof value === 'string' && value.length > 0) values[name] = value;
	}
	return values;
}

function hasRequired(id: OAuthPlatformId, values: Record<string, string>): boolean {
	return PLATFORM_SETUP[id].secrets.every((name) => Boolean(values[name]));
}

/** Only the names this platform reads, so a stored blob cannot smuggle in
 *  anything else. */
function pickSecrets(id: OAuthPlatformId, raw: unknown): Record<string, string> {
	const values: Record<string, string> = {};
	if (!raw || typeof raw !== 'object') return values;
	for (const name of platformSecretNames(id)) {
		const value = (raw as Record<string, unknown>)[name];
		if (typeof value === 'string' && value.trim()) values[name] = value.trim();
	}
	return values;
}

async function decryptStored(
	id: OAuthPlatformId,
	ciphertext: string | null | undefined,
	env: AppEnv
): Promise<Record<string, string>> {
	if (!ciphertext?.trim()) return {};
	try {
		return pickSecrets(id, await decryptJson<unknown>(ciphertext, env.APP_ENCRYPTION_KEY));
	} catch {
		// Written under a different APP_ENCRYPTION_KEY: unusable, and the dialog
		// asks for the credentials again rather than failing the page.
		console.error(`[platform-credentials] could not decrypt the stored ${id} app credentials`);
		return {};
	}
}

/** What the dialog saved for the platform, or an empty record. */
async function storedValues(
	db: AppDb,
	env: AppEnv,
	id: OAuthPlatformId
): Promise<Record<string, string>> {
	try {
		const row = await first(
			db
				.select()
				.from(appSettings)
				.where(eq(appSettings.key, platformAppSettingKey(id)))
		);
		return decryptStored(id, row?.value, env);
	} catch {
		// No app_settings table yet: nothing stored is the right answer.
		return {};
	}
}

/** Worker secrets first, then the dialog's: the rule for every lookup. */
function resolve(
	id: OAuthPlatformId,
	fromEnv: Record<string, string>,
	fromApp: Record<string, string>
): PlatformCredentials | null {
	if (hasRequired(id, fromEnv)) return { values: fromEnv, source: 'env' };
	if (hasRequired(id, fromApp)) return { values: fromApp, source: 'app' };
	return null;
}

/** The credentials a connect request should use, or null when there are none. */
export async function resolvePlatformCredentials(
	db: AppDb,
	env: AppEnv,
	id: OAuthPlatformId
): Promise<PlatformCredentials | null> {
	const fromEnv = envValues(env, id);
	if (hasRequired(id, fromEnv)) return { values: fromEnv, source: 'env' };
	const fromApp = await storedValues(db, env, id);
	return hasRequired(id, fromApp) ? { values: fromApp, source: 'app' } : null;
}

/**
 * Specific secret names of a platform resolved on their own — the LinkedIn
 * org-app pair lives beside the member pair in the same blob and must not be
 * gated by the member pair's presence. Worker secrets win when the whole set
 * is there, else the stored blob; a half-set from either source is no set.
 */
export async function resolveOptionalSecretValues(
	db: AppDb,
	env: AppEnv,
	id: OAuthPlatformId,
	names: readonly string[]
): Promise<Record<string, string> | null> {
	const fromEnv: Record<string, string> = {};
	for (const name of names) {
		const value = (env as unknown as Record<string, unknown>)[name];
		if (typeof value === 'string' && value.length > 0) fromEnv[name] = value;
	}
	if (names.every((name) => fromEnv[name])) return fromEnv;
	const fromApp = await storedValues(db, env, id);
	const stored: Record<string, string> = {};
	for (const name of names) if (fromApp[name]) stored[name] = fromApp[name];
	return names.every((name) => stored[name]) ? stored : null;
}

export type PlatformCredentialStatus = {
	configured: PlatformConfigured;
	/** Per secret name: whether any source has it. Read from every source rather
	 *  than the winning one alone, because the LinkedIn Page pair resolves
	 *  independently of the member pair that picks the winner. */
	secrets: Record<string, boolean>;
	/** Per secret name: whether the Worker secrets specifically hold it. Distinct
	 *  from `secrets` so the dialog can warn when a pair saved there is shadowed
	 *  by env values that keep winning until the operator removes them. */
	envSecrets: Record<string, boolean>;
	/** Where each configured platform's credentials come from. */
	sources: Record<OAuthPlatformId, CredentialSource | null>;
	/** Whether each pair is complete in the dialog-stored blob, whichever source
	 *  wins: the accounts dialog's Page tab needs this to show its own stored
	 *  state and Remove button, which the member-based winner cannot answer. */
	storedPairs: Record<OAuthPlatformId, PlatformStoredPairs>;
	/** For credentials saved in the dialog, the client id's last four
	 *  characters: enough to tell which app is saved, never a secret. */
	savedClientIds: Record<OAuthPlatformId, string | null>;
};

export type PlatformStoredPairs = {
	/** The platform's required pair is complete in the dialog-stored blob. */
	required: boolean;
	/** The platform's optional pair is complete in the blob; false for a
	 *  platform that has none. */
	optional: boolean;
};

/** Every platform at once, for the accounts page: one query, no secret values. */
export async function platformCredentialStatus(
	db: AppDb,
	env: AppEnv
): Promise<PlatformCredentialStatus> {
	let rows: Array<{ key: string; value: string }>;
	try {
		rows = await db
			.select({ key: appSettings.key, value: appSettings.value })
			.from(appSettings)
			.where(like(appSettings.key, `${KEY_PREFIX}%`));
	} catch {
		rows = [];
	}
	const stored = new Map(rows.map((row) => [row.key, row.value]));
	const secrets: Record<string, boolean> = {};
	const envSecrets: Record<string, boolean> = {};
	const sources = {} as Record<OAuthPlatformId, CredentialSource | null>;
	const configured = {} as PlatformConfigured;
	const storedPairs = {} as Record<OAuthPlatformId, PlatformStoredPairs>;
	const savedClientIds = {} as Record<OAuthPlatformId, string | null>;
	for (const id of PLATFORM_IDS) {
		const fromEnv = envValues(env, id);
		const fromApp = await decryptStored(id, stored.get(platformAppSettingKey(id)), env);
		const winner = resolve(id, fromEnv, fromApp);
		sources[id] = winner?.source ?? null;
		const optionalNames = PLATFORM_SETUP[id].optionalSecrets ?? [];
		storedPairs[id] = {
			required: PLATFORM_SETUP[id].secrets.every((name) => Boolean(fromApp[name])),
			optional: optionalNames.length > 0 && optionalNames.every((name) => Boolean(fromApp[name]))
		};
		const savedId = fromApp[PLATFORM_SETUP[id].secrets[0]];
		savedClientIds[id] = savedId ? savedId.slice(-4) : null;
		for (const name of platformSecretNames(id)) {
			secrets[name] = Boolean(fromEnv[name] || fromApp[name]);
			envSecrets[name] = Boolean(fromEnv[name]);
		}
		configured[id] = platformConfigured(id, secrets);
	}
	return { configured, secrets, envSecrets, sources, storedPairs, savedClientIds };
}

/** True when Worker secrets already configure the platform, which the dialog's
 *  form must not shadow. */
export function configuredByEnv(env: AppEnv, id: OAuthPlatformId): boolean {
	return hasRequired(id, envValues(env, id));
}

/**
 * Save the dialog's credentials. Required values must all be present; an
 * optional one left empty is simply not stored. Throws on a database error,
 * unlike the best-effort app settings, because "saved" must mean saved.
 */
export async function savePlatformCredentials(
	db: AppDb,
	env: AppEnv,
	id: OAuthPlatformId,
	input: Record<string, unknown>
): Promise<void> {
	const inputValues = pickSecrets(id, input);
	const missing = PLATFORM_SETUP[id].secrets.filter((name) => !inputValues[name]);
	// The LinkedIn org pair is a whole app pair of its own, so it saves alone:
	// an instance that only posts to company pages never sets the member pair.
	const orgPairComplete =
		id === 'linkedin' &&
		Boolean(inputValues.LINKEDIN_PAGE_CLIENT_ID) &&
		Boolean(inputValues.LINKEDIN_PAGE_CLIENT_SECRET);
	if (missing.length && !orgPairComplete) throw new Error(`Missing ${missing.join(', ')}`);
	// Only LinkedIn keeps two independent app pairs in one blob, so only its
	// saves layer the input over what is stored, keeping the other pair. Every
	// other platform replaces the blob: merging there let an old optional value
	// (a Facebook config id, an X secret) survive the replacement app that does
	// not use it. The check above ran against the input alone, so a required
	// field left empty still fails here rather than being silently kept.
	const values =
		id === 'linkedin' ? { ...(await storedValues(db, env, id)), ...inputValues } : inputValues;
	const value = await encryptJson(values, env.APP_ENCRYPTION_KEY);
	const now = new Date();
	await db
		.insert(appSettings)
		.values({ key: platformAppSettingKey(id), value, updatedAt: now })
		.onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt: now } });
}

/** Whether the input carries any of the platform's required secret names. */
export function writesRequired(id: OAuthPlatformId, input: Record<string, unknown>): boolean {
	const values = pickSecrets(id, input);
	return PLATFORM_SETUP[id].secrets.some((name) => Boolean(values[name]));
}

/**
 * Remove stored credentials. Without names the whole row goes, as it always
 * has. With names, only those names leave the stored blob: the LinkedIn app
 * pairs share one blob, and removing one tab's pair must not take the other's
 * with it. Env credentials are never touched by any path.
 */
export async function deletePlatformCredentials(
	db: AppDb,
	env: AppEnv,
	id: OAuthPlatformId,
	names?: readonly string[]
): Promise<void> {
	if (!names?.length) {
		await db.delete(appSettings).where(eq(appSettings.key, platformAppSettingKey(id)));
		return;
	}
	const known = platformSecretNames(id);
	const remove = names.filter((name) => known.includes(name));
	if (!remove.length) return;
	const fromApp = await storedValues(db, env, id);
	const rest: Record<string, string> = {};
	let removed = false;
	for (const [name, value] of Object.entries(fromApp)) {
		if (remove.includes(name)) removed = true;
		else rest[name] = value;
	}
	if (!removed) return;
	if (!Object.keys(rest).length) {
		await db.delete(appSettings).where(eq(appSettings.key, platformAppSettingKey(id)));
		return;
	}
	const value = await encryptJson(rest, env.APP_ENCRYPTION_KEY);
	const now = new Date();
	await db
		.insert(appSettings)
		.values({ key: platformAppSettingKey(id), value, updatedAt: now })
		.onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt: now } });
}
