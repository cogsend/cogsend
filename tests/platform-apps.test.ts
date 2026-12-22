import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { AppDb } from '#lib/server/db/client.js';
import { appSettings, users } from '#lib/server/db/schema.js';
import { createTestDb, TEST_ENV } from '#lib/server/db/test.js';
import { secretLabel } from '#lib/domain/platform-setup.js';
import {
	platformAppSettingKey,
	platformCredentialStatus,
	resolveOptionalSecretValues,
	resolvePlatformCredentials,
	savePlatformCredentials
} from '#lib/server/platform-credentials.js';
import { GET as connectionsGET } from '../src/routes/api/connections/+server';
import { POST as xPOST } from '../src/routes/api/connections/x/+server';
import { POST as linkedinPOST } from '../src/routes/api/connections/linkedin/+server';
import {
	DELETE as appDELETE,
	PUT as appPUT
} from '../src/routes/api/settings/platform-apps/[platform]/+server';

/**
 * OAuth app credentials entered in the accounts dialog instead of as Worker
 * secrets. What matters: they work for connecting, they never come back out,
 * Worker secrets keep winning, and only a signed-in browser can set them.
 */
describe('OAuth app credentials stored in the app', () => {
	let db: AppDb;
	let close: () => void;
	let userId: string;

	beforeEach(async () => {
		({ db, close } = await createTestDb());
		userId = crypto.randomUUID();
		await db.insert(users).values({
			id: userId,
			email: 'apps@localhost',
			passwordHash: 'x',
			timezone: 'UTC',
			createdAt: new Date(),
			updatedAt: new Date()
		});
	});

	afterEach(() => close());

	const session = (env = TEST_ENV, authMethod: 'session' | 'bearer' = 'session') => ({
		db,
		env,
		user: {
			id: userId,
			email: 'apps@localhost',
			timezone: 'UTC',
			totpEnabled: true,
			mfaVerified: true
		},
		authMethod
	});

	function call(
		handler: unknown,
		{
			platform = 'x',
			body,
			method = 'PUT',
			locals = session()
		}: { platform?: string; body?: unknown; method?: string; locals?: unknown } = {}
	) {
		return (handler as (event: unknown) => Promise<Response>)({
			request: new Request(`http://localhost/api/settings/platform-apps/${platform}`, {
				method,
				headers: { 'Content-Type': 'application/json' },
				...(body === undefined ? {} : { body: JSON.stringify(body) })
			}),
			params: { platform },
			locals,
			cookies: { get: () => 'session-token' },
			url: new URL(`http://localhost/api/settings/platform-apps/${platform}`)
		} as never);
	}

	const X_APP = { X_CLIENT_ID: 'stored-client-1234', X_CLIENT_SECRET: 'stored-secret-value' };

	it('saves, reports where they came from, and never sends a credential back', async () => {
		const res = await call(appPUT, { body: X_APP });
		expect(res.status).toBe(200);
		const text = await res.text();
		expect(text).not.toContain(X_APP.X_CLIENT_ID);
		expect(text).not.toContain(X_APP.X_CLIENT_SECRET);
		const data = JSON.parse(text);
		expect(data.configured.x).toBe(true);
		expect(data.sources.x).toBe('app');
		expect(data.secrets).toMatchObject({ X_CLIENT_ID: true, X_CLIENT_SECRET: true });
		expect(data.savedClientIds.x).toBe('1234');

		// Stored encrypted, not as typed.
		const row = (
			await db
				.select()
				.from(appSettings)
				.where(eq(appSettings.key, platformAppSettingKey('x')))
		)[0];
		expect(row.value).not.toContain(X_APP.X_CLIENT_ID);
		expect(row.value).not.toContain(X_APP.X_CLIENT_SECRET);

		const listed = await connectionsGET({ locals: session() } as never);
		const listText = await listed.text();
		expect(listText).not.toContain(X_APP.X_CLIENT_SECRET);
		expect(JSON.parse(listText).configured.x).toBe(true);
	});

	it('lets a connect request use the stored app', async () => {
		await call(appPUT, { body: X_APP });
		const res = await call(xPOST, { locals: session() });
		expect(res.status).toBe(200);
		const { authorizeUrl } = await res.json();
		expect(new URL(authorizeUrl).searchParams.get('client_id')).toBe(X_APP.X_CLIENT_ID);
	});

	it('keeps Worker secrets in charge when they are set', async () => {
		const env = { ...TEST_ENV, X_CLIENT_ID: 'env-client', X_CLIENT_SECRET: 'env-secret' };
		const refused = await call(appPUT, { body: X_APP, locals: session(env) });
		expect(refused.status).toBe(409);

		// Even a value stored before the secrets were added is not used.
		await call(appPUT, { body: X_APP });
		const resolved = await resolvePlatformCredentials(db, env, 'x');
		expect(resolved).toEqual({
			source: 'env',
			values: { X_CLIENT_ID: 'env-client', X_CLIENT_SECRET: 'env-secret' }
		});
		const status = await platformCredentialStatus(db, env);
		expect(status.sources.x).toBe('env');
		expect(status.envSecrets.X_CLIENT_ID).toBe(true);
		expect(status.envSecrets.X_CLIENT_SECRET).toBe(true);
		expect(status.envSecrets.THREADS_APP_ID).toBe(false);
	});

	it('reports whether each pair is stored in the dialog blob', async () => {
		// storedPairs answers "is the pair complete in the blob", not "does any
		// source have it": Worker secrets never make a pair look stored, and a
		// platform without an optional pair never reports one.
		const nothing = await platformCredentialStatus(db, TEST_ENV);
		expect(nothing.storedPairs.linkedin).toEqual({ required: false, optional: false });
		expect(nothing.storedPairs.threads).toEqual({ required: false, optional: false });

		// The Page pair saves alone: an instance that only posts to LinkedIn
		// Pages never sets the member pair.
		await call(appPUT, {
			platform: 'linkedin',
			body: {
				LINKEDIN_PAGE_CLIENT_ID: 'page-id',
				LINKEDIN_PAGE_CLIENT_SECRET: 'page-secret'
			}
		});
		const pageStored = await platformCredentialStatus(db, {
			...TEST_ENV,
			LINKEDIN_CLIENT_ID: 'env-id',
			LINKEDIN_CLIENT_SECRET: 'env-secret'
		});
		expect(pageStored.storedPairs.linkedin).toEqual({ required: false, optional: true });

		await call(appPUT, {
			platform: 'linkedin',
			body: { LINKEDIN_CLIENT_ID: 'mem-id', LINKEDIN_CLIENT_SECRET: 'mem-secret' }
		});
		const both = await platformCredentialStatus(db, TEST_ENV);
		expect(both.storedPairs.linkedin).toEqual({ required: true, optional: true });
	});

	it('requires every required value and ignores names the platform does not read', async () => {
		const missing = await call(appPUT, {
			platform: 'linkedin',
			body: { LINKEDIN_CLIENT_ID: 'only-the-id' }
		});
		expect(missing.status).toBe(400);
		expect((await missing.json()).error).toContain('LINKEDIN_CLIENT_SECRET');

		await call(appPUT, {
			platform: 'linkedin',
			body: {
				LINKEDIN_CLIENT_ID: ' li-id ',
				LINKEDIN_CLIENT_SECRET: 'li-secret',
				APP_ENCRYPTION_KEY: 'smuggled'
			}
		});
		const resolved = await resolvePlatformCredentials(db, TEST_ENV, 'linkedin');
		expect(resolved?.values).toEqual({
			LINKEDIN_CLIENT_ID: 'li-id',
			LINKEDIN_CLIENT_SECRET: 'li-secret'
		});
		const connect = await call(linkedinPOST, { locals: session() });
		expect(connect.status).toBe(200);
	});

	it('takes X with only a client id, since the secret is optional there', async () => {
		const res = await call(appPUT, { body: { X_CLIENT_ID: 'public-client' } });
		expect(res.status).toBe(200);
		expect((await resolvePlatformCredentials(db, TEST_ENV, 'x'))?.values).toEqual({
			X_CLIENT_ID: 'public-client'
		});
	});

	// Only LinkedIn's two app pairs share one blob, so only its saves merge.
	// Elsewhere a save replaces the blob: an old optional value must not survive
	// the replacement app that does not use it.
	it('replaces a Facebook app without keeping the old config id', async () => {
		await call(appPUT, {
			platform: 'facebook',
			body: {
				FACEBOOK_APP_ID: 'old-id',
				FACEBOOK_APP_SECRET: 'old-secret',
				FACEBOOK_LOGIN_CONFIG_ID: 'old-config'
			}
		});
		const replaced = await call(appPUT, {
			platform: 'facebook',
			body: { FACEBOOK_APP_ID: 'new-id', FACEBOOK_APP_SECRET: 'new-secret' }
		});
		expect(replaced.status).toBe(200);
		expect((await resolvePlatformCredentials(db, TEST_ENV, 'facebook'))?.values).toEqual({
			FACEBOOK_APP_ID: 'new-id',
			FACEBOOK_APP_SECRET: 'new-secret'
		});
	});

	it('replaces an X app without keeping the old secret', async () => {
		await call(appPUT, { body: { X_CLIENT_ID: 'old-id', X_CLIENT_SECRET: 'old-secret' } });
		const replaced = await call(appPUT, { body: { X_CLIENT_ID: 'new-id' } });
		expect(replaced.status).toBe(200);
		expect((await resolvePlatformCredentials(db, TEST_ENV, 'x'))?.values).toEqual({
			X_CLIENT_ID: 'new-id'
		});
	});

	it('removes them', async () => {
		await call(appPUT, { body: X_APP });
		const res = await call(appDELETE, { method: 'DELETE' });
		expect(res.status).toBe(200);
		expect((await res.json()).configured.x).toBe(false);
		expect(await resolvePlatformCredentials(db, TEST_ENV, 'x')).toBeNull();
		const connect = await call(xPOST, { locals: session() });
		expect(connect.status).toBe(409);
	});

	it('lets the LinkedIn Page pair save while the member pair sits in Worker secrets', async () => {
		// The member pair in env must not dead-end a save that carries only the
		// Page pair: the two resolve independently, so only the names the request
		// writes can be shadowed by env.
		const env = {
			...TEST_ENV,
			LINKEDIN_CLIENT_ID: 'env-member-id',
			LINKEDIN_CLIENT_SECRET: 'env-member-secret'
		};
		const pageSave = await call(appPUT, {
			platform: 'linkedin',
			body: {
				LINKEDIN_PAGE_CLIENT_ID: 'page-id',
				LINKEDIN_PAGE_CLIENT_SECRET: 'page-secret'
			},
			locals: session(env)
		});
		expect(pageSave.status).toBe(200);
		expect(
			await resolveOptionalSecretValues(db, env, 'linkedin', [
				'LINKEDIN_PAGE_CLIENT_ID',
				'LINKEDIN_PAGE_CLIENT_SECRET'
			])
		).toEqual({
			LINKEDIN_PAGE_CLIENT_ID: 'page-id',
			LINKEDIN_PAGE_CLIENT_SECRET: 'page-secret'
		});

		// The member pair itself is still refused while env holds it.
		const memberSave = await call(appPUT, {
			platform: 'linkedin',
			body: { LINKEDIN_CLIENT_ID: 'mem-id', LINKEDIN_CLIENT_SECRET: 'mem-secret' },
			locals: session(env)
		});
		expect(memberSave.status).toBe(409);
	});

	it('removes one LinkedIn pair and keeps the other', async () => {
		await call(appPUT, {
			platform: 'linkedin',
			body: {
				LINKEDIN_CLIENT_ID: 'member-id',
				LINKEDIN_CLIENT_SECRET: 'member-secret',
				LINKEDIN_PAGE_CLIENT_ID: 'page-id',
				LINKEDIN_PAGE_CLIENT_SECRET: 'page-secret'
			}
		});
		// Both pairs share one stored blob: removing the Page tab's pair must
		// leave the member pair stored.
		const removed = await call(appDELETE, {
			platform: 'linkedin',
			method: 'DELETE',
			body: { names: ['LINKEDIN_PAGE_CLIENT_ID', 'LINKEDIN_PAGE_CLIENT_SECRET'] }
		});
		expect(removed.status).toBe(200);
		expect((await platformCredentialStatus(db, TEST_ENV)).storedPairs.linkedin).toEqual({
			required: true,
			optional: false
		});
		expect((await resolvePlatformCredentials(db, TEST_ENV, 'linkedin'))?.values).toEqual({
			LINKEDIN_CLIENT_ID: 'member-id',
			LINKEDIN_CLIENT_SECRET: 'member-secret'
		});

		// Names the platform does not read remove nothing.
		await call(appDELETE, {
			platform: 'linkedin',
			method: 'DELETE',
			body: { names: ['NOT_A_SECRET_NAME'] }
		});
		expect((await platformCredentialStatus(db, TEST_ENV)).storedPairs.linkedin).toEqual({
			required: true,
			optional: false
		});

		// Removing the last pair takes the row.
		await call(appDELETE, {
			platform: 'linkedin',
			method: 'DELETE',
			body: { names: ['LINKEDIN_CLIENT_ID', 'LINKEDIN_CLIENT_SECRET'] }
		});
		expect((await platformCredentialStatus(db, TEST_ENV)).storedPairs.linkedin).toEqual({
			required: false,
			optional: false
		});
		expect(await resolvePlatformCredentials(db, TEST_ENV, 'linkedin')).toBeNull();
	});

	it('refuses API keys, unknown platforms, and an unverified session', async () => {
		expect((await call(appPUT, { body: X_APP, locals: session(TEST_ENV, 'bearer') })).status).toBe(
			401
		);
		expect((await call(appPUT, { platform: 'mastodon', body: X_APP })).status).toBe(404);
		const unverified = {
			...session(),
			user: { ...session().user, mfaVerified: false }
		};
		expect((await call(appPUT, { body: X_APP, locals: unverified })).status).toBe(401);
		expect(await resolvePlatformCredentials(db, TEST_ENV, 'x')).toBeNull();
	});

	it('treats credentials saved under another encryption key as missing', async () => {
		await call(appPUT, { body: X_APP });
		const rotated = {
			...TEST_ENV,
			APP_ENCRYPTION_KEY: 'another-key-that-is-at-least-32-chars-long'
		};
		expect(await resolvePlatformCredentials(db, rotated, 'x')).toBeNull();
		expect((await platformCredentialStatus(db, rotated)).configured.x).toBe(false);
	});

	it('labels the form fields the way the consoles do', () => {
		expect(secretLabel('X_CLIENT_ID')).toBe('Client ID');
		expect(secretLabel('X_CLIENT_SECRET')).toBe('Client secret');
		expect(secretLabel('THREADS_APP_ID')).toBe('App ID');
		expect(secretLabel('THREADS_APP_SECRET')).toBe('App secret');
		expect(secretLabel('LINKEDIN_CLIENT_ID')).toBe('Client ID');
		// The tabs carry the Page context, so the Page app's labels read plainly.
		expect(secretLabel('LINKEDIN_PAGE_CLIENT_ID')).toBe('Client ID');
		expect(secretLabel('LINKEDIN_PAGE_CLIENT_SECRET')).toBe('Client secret');
	});
});

describe('LinkedIn org-app credentials', () => {
	let db: AppDb;
	let close: () => void;

	beforeEach(async () => {
		({ db, close } = await createTestDb());
	});
	afterEach(() => close());

	const ORG_NAMES = ['LINKEDIN_PAGE_CLIENT_ID', 'LINKEDIN_PAGE_CLIENT_SECRET'] as const;

	it('resolves the org pair stored beside the member pair', async () => {
		await savePlatformCredentials(db, TEST_ENV, 'linkedin', {
			LINKEDIN_CLIENT_ID: 'member-id',
			LINKEDIN_CLIENT_SECRET: 'member-secret',
			LINKEDIN_PAGE_CLIENT_ID: 'org-id',
			LINKEDIN_PAGE_CLIENT_SECRET: 'org-secret'
		});
		expect(await resolveOptionalSecretValues(db, TEST_ENV, 'linkedin', ORG_NAMES)).toEqual({
			LINKEDIN_PAGE_CLIENT_ID: 'org-id',
			LINKEDIN_PAGE_CLIENT_SECRET: 'org-secret'
		});
	});

	it('prefers Worker secrets when the whole org pair is there', async () => {
		await savePlatformCredentials(db, TEST_ENV, 'linkedin', {
			LINKEDIN_CLIENT_ID: 'member-id',
			LINKEDIN_CLIENT_SECRET: 'member-secret',
			LINKEDIN_PAGE_CLIENT_ID: 'stored-id',
			LINKEDIN_PAGE_CLIENT_SECRET: 'stored-secret'
		});
		const env = {
			...TEST_ENV,
			LINKEDIN_PAGE_CLIENT_ID: 'env-id',
			LINKEDIN_PAGE_CLIENT_SECRET: 'env-secret'
		};
		expect(await resolveOptionalSecretValues(db, env, 'linkedin', ORG_NAMES)).toEqual({
			LINKEDIN_PAGE_CLIENT_ID: 'env-id',
			LINKEDIN_PAGE_CLIENT_SECRET: 'env-secret'
		});
	});

	it('is null while the org pair is half set, even with the member pair stored', async () => {
		await savePlatformCredentials(db, TEST_ENV, 'linkedin', {
			LINKEDIN_CLIENT_ID: 'member-id',
			LINKEDIN_CLIENT_SECRET: 'member-secret',
			LINKEDIN_PAGE_CLIENT_ID: 'org-id'
		});
		expect(await resolveOptionalSecretValues(db, TEST_ENV, 'linkedin', ORG_NAMES)).toBeNull();
	});

	it('saves the org pair alone, for an instance that only posts to company pages', async () => {
		await savePlatformCredentials(db, TEST_ENV, 'linkedin', {
			LINKEDIN_PAGE_CLIENT_ID: 'org-id',
			LINKEDIN_PAGE_CLIENT_SECRET: 'org-secret'
		});
		expect(await resolveOptionalSecretValues(db, TEST_ENV, 'linkedin', ORG_NAMES)).toEqual({
			LINKEDIN_PAGE_CLIENT_ID: 'org-id',
			LINKEDIN_PAGE_CLIENT_SECRET: 'org-secret'
		});
	});

	// The member and org pairs are independent apps in one blob: saving one in a
	// later step must not wipe the other, or the company-page flow 409s after the
	// member pair is saved (and vice versa).
	it('keeps a stored member pair when the org pair is saved in a later step', async () => {
		await savePlatformCredentials(db, TEST_ENV, 'linkedin', {
			LINKEDIN_CLIENT_ID: 'member-id',
			LINKEDIN_CLIENT_SECRET: 'member-secret'
		});
		await savePlatformCredentials(db, TEST_ENV, 'linkedin', {
			LINKEDIN_PAGE_CLIENT_ID: 'org-id',
			LINKEDIN_PAGE_CLIENT_SECRET: 'org-secret'
		});
		expect((await resolvePlatformCredentials(db, TEST_ENV, 'linkedin'))?.values).toEqual({
			LINKEDIN_CLIENT_ID: 'member-id',
			LINKEDIN_CLIENT_SECRET: 'member-secret',
			LINKEDIN_PAGE_CLIENT_ID: 'org-id',
			LINKEDIN_PAGE_CLIENT_SECRET: 'org-secret'
		});
		expect(await resolveOptionalSecretValues(db, TEST_ENV, 'linkedin', ORG_NAMES)).toEqual({
			LINKEDIN_PAGE_CLIENT_ID: 'org-id',
			LINKEDIN_PAGE_CLIENT_SECRET: 'org-secret'
		});
	});

	it('keeps a stored org pair when the member pair is saved in a later step', async () => {
		await savePlatformCredentials(db, TEST_ENV, 'linkedin', {
			LINKEDIN_PAGE_CLIENT_ID: 'org-id',
			LINKEDIN_PAGE_CLIENT_SECRET: 'org-secret'
		});
		await savePlatformCredentials(db, TEST_ENV, 'linkedin', {
			LINKEDIN_CLIENT_ID: 'member-id',
			LINKEDIN_CLIENT_SECRET: 'member-secret'
		});
		expect((await resolvePlatformCredentials(db, TEST_ENV, 'linkedin'))?.values).toEqual({
			LINKEDIN_CLIENT_ID: 'member-id',
			LINKEDIN_CLIENT_SECRET: 'member-secret',
			LINKEDIN_PAGE_CLIENT_ID: 'org-id',
			LINKEDIN_PAGE_CLIENT_SECRET: 'org-secret'
		});
	});

	it('still refuses a LinkedIn save with neither pair complete', async () => {
		await expect(
			savePlatformCredentials(db, TEST_ENV, 'linkedin', { LINKEDIN_PAGE_CLIENT_ID: 'org-id' })
		).rejects.toThrow(/Missing LINKEDIN_CLIENT_ID/);
	});

	// The member pair picks the winning source, but the org pair resolves on its
	// own, so when the two live in different sources the org pair must still report
	// present or the company-page button dead-ends.
	it('reports the org pair present when the member pair is in the dialog and the org pair is a Worker secret', async () => {
		await savePlatformCredentials(db, TEST_ENV, 'linkedin', {
			LINKEDIN_CLIENT_ID: 'member-id',
			LINKEDIN_CLIENT_SECRET: 'member-secret'
		});
		const env = {
			...TEST_ENV,
			LINKEDIN_PAGE_CLIENT_ID: 'env-org-id',
			LINKEDIN_PAGE_CLIENT_SECRET: 'env-org-secret'
		};
		const { secrets } = await platformCredentialStatus(db, env);
		expect(secrets.LINKEDIN_CLIENT_ID).toBe(true);
		expect(secrets.LINKEDIN_PAGE_CLIENT_ID).toBe(true);
		expect(secrets.LINKEDIN_PAGE_CLIENT_SECRET).toBe(true);
	});

	it('reports the org pair present when the member pair is a Worker secret and the org pair is in the dialog', async () => {
		await savePlatformCredentials(db, TEST_ENV, 'linkedin', {
			LINKEDIN_PAGE_CLIENT_ID: 'dialog-org-id',
			LINKEDIN_PAGE_CLIENT_SECRET: 'dialog-org-secret'
		});
		const env = {
			...TEST_ENV,
			LINKEDIN_CLIENT_ID: 'env-member-id',
			LINKEDIN_CLIENT_SECRET: 'env-member-secret'
		};
		const { secrets } = await platformCredentialStatus(db, env);
		expect(secrets.LINKEDIN_CLIENT_ID).toBe(true);
		expect(secrets.LINKEDIN_PAGE_CLIENT_ID).toBe(true);
		expect(secrets.LINKEDIN_PAGE_CLIENT_SECRET).toBe(true);
	});

	// The dialog's shadow warning reads envSecrets: a pair saved in the dialog
	// while the same names sit in Worker secrets is stored but never resolved.
	it('flags env-covered org names when a dialog-saved org pair is shadowed', async () => {
		await savePlatformCredentials(db, TEST_ENV, 'linkedin', {
			LINKEDIN_PAGE_CLIENT_ID: 'dialog-org-id',
			LINKEDIN_PAGE_CLIENT_SECRET: 'dialog-org-secret'
		});
		const env = {
			...TEST_ENV,
			LINKEDIN_PAGE_CLIENT_ID: 'env-org-id',
			LINKEDIN_PAGE_CLIENT_SECRET: 'env-org-secret'
		};
		const { secrets, envSecrets } = await platformCredentialStatus(db, env);
		expect(secrets.LINKEDIN_PAGE_CLIENT_ID).toBe(true);
		expect(envSecrets.LINKEDIN_PAGE_CLIENT_ID).toBe(true);
		expect(envSecrets.LINKEDIN_PAGE_CLIENT_SECRET).toBe(true);
		// The env pair is what resolves, so the stored one sits unused.
		const resolved = await resolveOptionalSecretValues(db, env, 'linkedin', ORG_NAMES);
		expect(resolved?.LINKEDIN_PAGE_CLIENT_ID).toBe('env-org-id');
	});

	// The dialog's shadow warning fires only when the FULL set is in env: a
	// partial env set does not shadow, resolution falls back to the stored
	// blob, and the dialog's values are what connect uses.
	it('lets the stored org pair resolve when env holds only half of it', async () => {
		await savePlatformCredentials(db, TEST_ENV, 'linkedin', {
			LINKEDIN_PAGE_CLIENT_ID: 'stored-org-id',
			LINKEDIN_PAGE_CLIENT_SECRET: 'stored-org-secret'
		});
		const env = { ...TEST_ENV, LINKEDIN_PAGE_CLIENT_ID: 'partial-env-id' };
		const { envSecrets } = await platformCredentialStatus(db, env);
		expect(envSecrets.LINKEDIN_PAGE_CLIENT_ID).toBe(true);
		expect(envSecrets.LINKEDIN_PAGE_CLIENT_SECRET).toBe(false);
		const resolved = await resolveOptionalSecretValues(db, env, 'linkedin', ORG_NAMES);
		expect(resolved).toEqual({
			LINKEDIN_PAGE_CLIENT_ID: 'stored-org-id',
			LINKEDIN_PAGE_CLIENT_SECRET: 'stored-org-secret'
		});
	});
});
