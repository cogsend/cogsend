import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { newId, type AppDb } from '#lib/server/db/client.js';
import { connections, oauthPending, users } from '#lib/server/db/schema.js';
import { createTestDb, TEST_ENV } from '#lib/server/db/test.js';
import { decryptJson, encryptJson, encryptSecret } from '#lib/server/crypto.js';
import { bindOAuthState } from '#lib/server/oauth-state.js';
import { savePlatformCredentials } from '#lib/server/platform-credentials.js';
import type { LinkedinOrgPickBlob } from '#lib/server/linkedin-orgs.js';
import { POST as linkedinConnectPOST } from '../src/routes/api/connections/linkedin/+server';
import { GET as orgCallbackGET } from '../src/routes/api/connections/linkedin/org/callback/+server';
import {
	GET as organizationsGET,
	POST as organizationsPOST
} from '../src/routes/api/connections/linkedin/organizations/+server';

const ORG_A = { id: '111', name: 'Page One', authorUrn: 'urn:li:organization:111' };
const ORG_B = { id: '222', name: 'Page Two', authorUrn: 'urn:li:organization:222' };

function pickBlob(overrides: Partial<LinkedinOrgPickBlob> = {}): LinkedinOrgPickBlob {
	return {
		accessToken: 'at',
		tokenType: 'Bearer',
		clientSecret: 'org-secret',
		organizations: [ORG_A, ORG_B],
		...overrides
	};
}

async function redirected(call: () => unknown): Promise<{ status: number; location: string }> {
	try {
		await call();
	} catch (e) {
		const err = e as { status?: number; location?: string };
		if (typeof err?.status === 'number')
			return { status: err.status, location: String(err.location ?? '') };
		throw e;
	}
	throw new Error('expected a redirect');
}

describe('linkedin company-page connect routes', () => {
	let db: AppDb;
	let close: () => void;
	let userId: string;

	beforeEach(async () => {
		({ db, close } = await createTestDb());
		userId = newId();
		await db.insert(users).values({
			id: userId,
			email: 'org@localhost',
			passwordHash: 'x',
			timezone: 'UTC',
			createdAt: new Date(),
			updatedAt: new Date()
		});
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		close();
	});

	const locals = (authMethod: 'session' | 'bearer' = 'session') => ({
		db,
		env: TEST_ENV,
		user: {
			id: userId,
			email: 'org@localhost',
			timezone: 'UTC',
			totpEnabled: true,
			mfaVerified: true
		},
		authMethod
	});

	function connectRequest(body: Record<string, unknown>) {
		return new Request('http://localhost/api/connections/linkedin', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body)
		});
	}

	it('refuses the org flow until the Community Management app pair is set', async () => {
		const res = (await linkedinConnectPOST({
			request: connectRequest({ target: 'organization' }),
			locals: locals(),
			cookies: { get: () => undefined }
		} as never)) as Response;
		expect(res.status).toBe(409);
		const payload = (await res.json()) as { code?: string };
		expect(payload.code).toBe('platform_not_configured');
	});

	it('authorizes against the org app with organization scopes only', async () => {
		await savePlatformCredentials(db, TEST_ENV, 'linkedin', {
			LINKEDIN_CLIENT_ID: 'member-id',
			LINKEDIN_CLIENT_SECRET: 'member-secret',
			LINKEDIN_PAGE_CLIENT_ID: 'org-id',
			LINKEDIN_PAGE_CLIENT_SECRET: 'org-secret'
		});
		const res = (await linkedinConnectPOST({
			request: connectRequest({ target: 'organization' }),
			locals: locals(),
			cookies: { get: () => undefined }
		} as never)) as Response;
		expect(res.status).toBe(200);
		const payload = (await res.json()) as { authorizeUrl: string };
		const params = new URL(payload.authorizeUrl).searchParams;
		expect(params.get('client_id')).toBe('org-id');
		expect(params.get('scope')).toBe(
			'r_organization_social w_organization_social rw_organization_admin'
		);
		expect(params.get('redirect_uri')).toBe(
			`${TEST_ENV.APP_URL.replace(/\/$/, '')}/api/connections/linkedin/org/callback`
		);
		const pending = await db.select().from(oauthPending).where(eq(oauthPending.userId, userId));
		expect(pending).toHaveLength(1);
		expect(pending[0].instanceUrl).toBe('linkedin_org');
		expect(pending[0].clientId).toBe('org-id');
	});

	it('keeps the member flow on the member pair', async () => {
		await savePlatformCredentials(db, TEST_ENV, 'linkedin', {
			LINKEDIN_CLIENT_ID: 'member-id',
			LINKEDIN_CLIENT_SECRET: 'member-secret'
		});
		const res = (await linkedinConnectPOST({
			request: connectRequest({}),
			locals: locals(),
			cookies: { get: () => undefined }
		} as never)) as Response;
		expect(res.status).toBe(200);
		const payload = (await res.json()) as { authorizeUrl: string };
		const params = new URL(payload.authorizeUrl).searchParams;
		expect(params.get('client_id')).toBe('member-id');
		expect(params.get('scope')).toBe('openid profile email w_member_social');
	});

	async function seedPickPending(blob: LinkedinOrgPickBlob): Promise<string> {
		const pickId = newId();
		await db.insert(oauthPending).values({
			id: pickId,
			userId,
			instanceUrl: 'linkedin_org_pages',
			clientId: 'org-id',
			clientSecretEnc: await encryptJson(blob, TEST_ENV.APP_ENCRYPTION_KEY),
			expiresAt: new Date(Date.now() + 10 * 60_000),
			createdAt: new Date()
		});
		return pickId;
	}

	it('lists administered pages without the token, and connects the chosen ones', async () => {
		const pickId = await seedPickPending(pickBlob());
		const getUrl = new URL(
			`http://localhost/api/connections/linkedin/organizations?pending=${pickId}`
		);
		const getRes = (await organizationsGET({ url: getUrl, locals: locals() } as never)) as Response;
		expect(getRes.status).toBe(200);
		const listed = (await getRes.json()) as { organizations: Array<{ id: string }> };
		expect(listed.organizations.map((o) => o.id)).toEqual(['111', '222']);

		const postRes = (await organizationsPOST({
			request: new Request('http://localhost/api/connections/linkedin/organizations', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ pendingId: pickId, organizationIds: ['111'] })
			}),
			locals: locals()
		} as never)) as Response;
		expect(postRes.status).toBe(200);
		const rows = await db.select().from(connections).where(eq(connections.userId, userId));
		expect(rows).toHaveLength(1);
		expect(rows[0].platform).toBe('linkedin');
		expect(rows[0].displayName).toBe('Page One');
		const meta = JSON.parse(rows[0].metaJson ?? '{}') as { organizationUrn?: string };
		expect(meta.organizationUrn).toBe('urn:li:organization:111');
		const creds = await decryptJson<{ clientId?: string; clientSecret?: string }>(
			rows[0].credentialsEncrypted,
			TEST_ENV.APP_ENCRYPTION_KEY
		);
		expect(creds.clientId).toBe('org-id');
		expect(creds.clientSecret).toBe('org-secret');
		const leftover = await db.select().from(oauthPending).where(eq(oauthPending.userId, userId));
		expect(leftover).toHaveLength(0);
	});

	// A reconnect whose profile lookup soft-failed carries only the placeholder
	// name and no logo: the update keeps the stored name, handle and avatar URN
	// rather than overwriting them with the absence.
	it('keeps the stored name, handle and logo when the profile fetch soft-fails on reconnect', async () => {
		const connect = (pendingId: string) =>
			organizationsPOST({
				request: new Request('http://localhost/api/connections/linkedin/organizations', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ pendingId, organizationIds: ['111'] })
				}),
				locals: locals()
			} as never);
		const firstPick = await seedPickPending(
			pickBlob({
				organizations: [
					{
						id: '111',
						name: 'Page One',
						nameFetched: true,
						vanityName: 'page-one',
						authorUrn: 'urn:li:organization:111',
						avatarUrn: 'urn:li:digitalmediaAsset:abc123'
					}
				]
			})
		);
		expect(((await connect(firstPick)) as Response).status).toBe(200);
		let rows = await db.select().from(connections).where(eq(connections.userId, userId));
		expect(rows).toHaveLength(1);
		expect(rows[0].displayName).toBe('Page One');
		expect(rows[0].handle).toBe('page-one');
		expect(rows[0].avatarUrl).toBe('urn:li:digitalmediaAsset:abc123');

		const secondPick = await seedPickPending(
			pickBlob({
				organizations: [
					{
						id: '111',
						name: 'LinkedIn organization',
						nameFetched: false,
						authorUrn: 'urn:li:organization:111'
					}
				]
			})
		);
		expect(((await connect(secondPick)) as Response).status).toBe(200);
		rows = await db.select().from(connections).where(eq(connections.userId, userId));
		expect(rows).toHaveLength(1);
		expect(rows[0].displayName).toBe('Page One');
		expect(rows[0].handle).toBe('page-one');
		expect(rows[0].avatarUrl).toBe('urn:li:digitalmediaAsset:abc123');
	});

	// A member connection is a different account on the same platform, so the
	// org upsert must not match it — even when the handles collide, which is
	// exactly when an unguarded match would take the member row over.
	it('never takes over a member connection when connecting a company page', async () => {
		const memberId = newId();
		await db.insert(connections).values({
			id: memberId,
			userId,
			platform: 'linkedin',
			displayName: 'Li User',
			handle: 'Page One',
			avatarUrl: null,
			instanceUrl: null,
			credentialsEncrypted: await encryptSecret('member-creds', TEST_ENV.APP_ENCRYPTION_KEY),
			metaJson: JSON.stringify({ personUrn: 'urn:li:person:abc', maxCharacters: 3000 }),
			status: 'active',
			createdAt: new Date(),
			updatedAt: new Date()
		});
		const pickId = await seedPickPending(pickBlob());
		const res = (await organizationsPOST({
			request: new Request('http://localhost/api/connections/linkedin/organizations', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ pendingId: pickId, organizationIds: ['111'] })
			}),
			locals: locals()
		} as never)) as Response;
		expect(res.status).toBe(200);
		const rows = await db.select().from(connections).where(eq(connections.userId, userId));
		expect(rows).toHaveLength(2);
		const member = rows.find((r) => r.id === memberId);
		expect(member).toBeDefined();
		expect(JSON.parse(member!.metaJson ?? '{}').personUrn).toBe('urn:li:person:abc');
		expect(member!.displayName).toBe('Li User');
		const org = rows.find((r) => r.id !== memberId);
		expect(JSON.parse(org!.metaJson ?? '{}').organizationUrn).toBe('urn:li:organization:111');
	});

	it('resolves stored logo URNs to display URLs for the picker', async () => {
		const fetchImpl = vi.fn(async (input: unknown) => {
			const url = String(input);
			if (url.includes('/rest/images')) {
				return Response.json({
					results: {
						'urn:li:image:D560Blogo': { downloadUrl: 'https://media.licdn.com/dms/image/logo' }
					}
				});
			}
			throw new Error(`unexpected fetch: ${url}`);
		});
		vi.stubGlobal('fetch', fetchImpl);
		const pickId = await seedPickPending(
			pickBlob({
				organizations: [{ ...ORG_A, avatarUrn: 'urn:li:digitalmediaAsset:D560Blogo' }, ORG_B]
			})
		);
		const getRes = (await organizationsGET({
			url: new URL(`http://localhost/api/connections/linkedin/organizations?pending=${pickId}`),
			locals: locals()
		} as never)) as Response;
		expect(getRes.status).toBe(200);
		const listed = (await getRes.json()) as {
			organizations: Array<{ id: string; avatarUrl: string | null }>;
		};
		expect(listed.organizations).toEqual([
			{
				id: '111',
				name: 'Page One',
				vanityName: null,
				avatarUrl: 'https://media.licdn.com/dms/image/logo'
			},
			{ id: '222', name: 'Page Two', vanityName: null, avatarUrl: null }
		]);
		// The batch query must carry re-typed image URNs, never the raw
		// digitalmediaAsset keys the API rejects.
		expect(String(fetchImpl.mock.calls[0]?.[0])).toContain('urn%3Ali%3Aimage%3AD560Blogo');
	});

	it('drops the pick pending once used', async () => {
		const pickId = await seedPickPending(pickBlob());
		await organizationsPOST({
			request: new Request('http://localhost/api/connections/linkedin/organizations', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ pendingId: pickId, organizationIds: ['111'] })
			}),
			locals: locals()
		} as never);
		const again = (await organizationsGET({
			url: new URL(`http://localhost/api/connections/linkedin/organizations?pending=${pickId}`),
			locals: locals()
		} as never)) as Response;
		expect(again.status).toBe(410);
	});

	it('connects one page directly and parks a list for many', async () => {
		async function seedOrgPending(): Promise<string> {
			const pendingId = newId();
			await db.insert(oauthPending).values({
				id: pendingId,
				userId,
				instanceUrl: 'linkedin_org',
				clientId: 'org-id',
				clientSecretEnc: await encryptSecret('org-secret', TEST_ENV.APP_ENCRYPTION_KEY),
				expiresAt: new Date(Date.now() + 10 * 60_000),
				createdAt: new Date()
			});
			return pendingId;
		}
		const fetchImpl = vi.fn(async (input: unknown) => {
			const url = String(input);
			if (url.includes('/oauth/v2/accessToken'))
				return Response.json({ access_token: 'at', expires_in: 3600 });
			if (url.includes('organizationAcls')) {
				const elements = pendingOrganizations.map((o) => ({ organization: o.authorUrn }));
				return Response.json({ elements });
			}
			const profile = /organizations\/(\d+)/.exec(url)?.[1];
			const found = pendingOrganizations.find((o) => o.id === profile);
			if (found) return Response.json({ localizedName: found.name });
			return new Response('nope', { status: 404 });
		});
		let pendingOrganizations: (typeof ORG_A)[] = [ORG_A];
		vi.stubGlobal('fetch', fetchImpl);

		const oneId = await seedOrgPending();
		const oneState = await bindOAuthState({
			secret: TEST_ENV.AUTH_SECRET!,
			pendingId: oneId,
			sessionId: 'sess-1'
		});
		const oneOut = await redirected(() =>
			orgCallbackGET({
				url: new URL(
					`http://localhost/api/connections/linkedin/org/callback?code=C&state=${encodeURIComponent(oneState)}`
				),
				locals: locals(),
				cookies: { get: () => 'sess-1' }
			} as never)
		);
		expect(oneOut.location).toContain('connected=linkedin');
		expect(await db.select().from(connections).where(eq(connections.userId, userId))).toHaveLength(
			1
		);

		pendingOrganizations = [ORG_A, ORG_B];
		const manyId = await seedOrgPending();
		const manyState = await bindOAuthState({
			secret: TEST_ENV.AUTH_SECRET!,
			pendingId: manyId,
			sessionId: 'sess-1'
		});
		const manyOut = await redirected(() =>
			orgCallbackGET({
				url: new URL(
					`http://localhost/api/connections/linkedin/org/callback?code=C&state=${encodeURIComponent(manyState)}`
				),
				locals: locals(),
				cookies: { get: () => 'sess-1' }
			} as never)
		);
		expect(manyOut.location).toContain('li_pick=');
		const parked = await db
			.select()
			.from(oauthPending)
			.where(eq(oauthPending.instanceUrl, 'linkedin_org_pages'));
		expect(parked).toHaveLength(1);

		pendingOrganizations = [];
		const noneId = await seedOrgPending();
		const noneState = await bindOAuthState({
			secret: TEST_ENV.AUTH_SECRET!,
			pendingId: noneId,
			sessionId: 'sess-1'
		});
		const noneOut = await redirected(() =>
			orgCallbackGET({
				url: new URL(
					`http://localhost/api/connections/linkedin/org/callback?code=C&state=${encodeURIComponent(noneState)}`
				),
				locals: locals(),
				cookies: { get: () => 'sess-1' }
			} as never)
		);
		expect(noneOut.location).toContain('error=');
	});

	it('rejects a member pending row at the org callback', async () => {
		const pendingId = newId();
		await db.insert(oauthPending).values({
			id: pendingId,
			userId,
			instanceUrl: 'linkedin',
			clientId: 'member-id',
			clientSecretEnc: await encryptSecret('member-secret', TEST_ENV.APP_ENCRYPTION_KEY),
			expiresAt: new Date(Date.now() + 10 * 60_000),
			createdAt: new Date()
		});
		const state = await bindOAuthState({
			secret: TEST_ENV.AUTH_SECRET!,
			pendingId,
			sessionId: 'sess-1'
		});
		const out = await redirected(() =>
			orgCallbackGET({
				url: new URL(
					`http://localhost/api/connections/linkedin/org/callback?code=C&state=${encodeURIComponent(state)}`
				),
				locals: locals(),
				cookies: { get: () => 'sess-1' }
			} as never)
		);
		expect(out.location).toContain('oauth_expired');
	});
});
