import { describe, expect, it } from 'vitest';
import {
	LINKEDIN_ORG_CALLBACK_PATH,
	LINKEDIN_ORG_SCOPES,
	linkedinAuthorizeUrl,
	linkedinExchangeOrgCode,
	linkedinOrganizations,
	linkedinProvider,
	linkedinResolveLogoUrls,
	linkedinVerifyOrganization
} from '#lib/server/providers/linkedin.js';
import type { FetchLike } from '#lib/server/providers/types.js';

function mockFetch(
	handlers: Record<string, (req: Request) => Promise<Response> | Response>
): FetchLike {
	return async (input, init) => {
		const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
		for (const [key, handler] of Object.entries(handlers)) {
			if (url.includes(key)) return handler(new Request(input, init));
		}
		throw new Error(`unexpected fetch: ${url}`);
	};
}

describe('linkedin organization authorize', () => {
	it('carries organization scopes and the org callback path', () => {
		const url = linkedinAuthorizeUrl(
			'cid',
			'https://app.test',
			'st',
			[...LINKEDIN_ORG_SCOPES],
			LINKEDIN_ORG_CALLBACK_PATH
		);
		const params = new URL(url).searchParams;
		expect(params.get('scope')).toBe(
			'r_organization_social w_organization_social rw_organization_admin'
		);
		expect(params.get('redirect_uri')).toBe(`https://app.test${LINKEDIN_ORG_CALLBACK_PATH}`);
	});

	it('leaves the member flow on member scopes and the member callback', () => {
		const url = linkedinAuthorizeUrl('cid', 'https://app.test', 'st');
		const params = new URL(url).searchParams;
		expect(params.get('scope')).toBe('openid profile email w_member_social');
		expect(params.get('redirect_uri')).toBe('https://app.test/api/connections/linkedin/callback');
	});
});

describe('linkedinExchangeOrgCode', () => {
	it('takes the token and never calls userinfo', async () => {
		const bodies: string[] = [];
		const fetchImpl = mockFetch({
			'/oauth/v2/accessToken': async (req) => {
				bodies.push(await req.text());
				return Response.json({
					access_token: 'tok',
					refresh_token: 'rt',
					expires_in: 3600,
					scope: LINKEDIN_ORG_SCOPES.join(' ')
				});
			}
		});
		const creds = await linkedinExchangeOrgCode(
			{ clientId: 'cid', clientSecret: 'sec', code: 'code', appUrl: 'https://app.test' },
			fetchImpl
		);
		expect(creds.accessToken).toBe('tok');
		expect(creds.refreshToken).toBe('rt');
		expect(creds.scopes).toEqual([...LINKEDIN_ORG_SCOPES]);
		expect(creds.tokenType).toBe('Bearer');
		const body = new URLSearchParams(bodies[0]);
		expect(body.get('redirect_uri')).toBe(`https://app.test${LINKEDIN_ORG_CALLBACK_PATH}`);
	});

	it('fails loud when LinkedIn returns no token', async () => {
		const fetchImpl = mockFetch({
			'/oauth/v2/accessToken': () => Response.json({})
		});
		await expect(
			linkedinExchangeOrgCode(
				{ clientId: 'cid', clientSecret: 'sec', code: 'code', appUrl: 'https://app.test' },
				fetchImpl
			)
		).rejects.toThrow(/no access token/i);
	});

	// A token without the write scope only fails later at publish with a cryptic
	// error; failing here, at the consent screen, names what to fix instead.
	it('fails at connect when the granted scopes lack the posting scope', async () => {
		const fetchImpl = mockFetch({
			'/oauth/v2/accessToken': () =>
				Response.json({
					access_token: 'tok',
					scope: 'r_organization_social rw_organization_admin'
				})
		});
		await expect(
			linkedinExchangeOrgCode(
				{ clientId: 'cid', clientSecret: 'sec', code: 'code', appUrl: 'https://app.test' },
				fetchImpl
			)
		).rejects.toThrow(/w_organization_social/);
	});

	// LinkedIn's token response reports the granted scopes comma-separated even
	// though the authorize request is space-delimited; a space-only split read
	// the whole list as one malformed scope and rejected a healthy token at the
	// consent screen. This is the format that failed in production.
	it('takes comma-separated granted scopes, the format LinkedIn returns', async () => {
		const fetchImpl = mockFetch({
			'/oauth/v2/accessToken': () =>
				Response.json({
					access_token: 'tok',
					scope: 'r_organization_social,w_organization_social,rw_organization_admin'
				})
		});
		const creds = await linkedinExchangeOrgCode(
			{ clientId: 'cid', clientSecret: 'sec', code: 'code', appUrl: 'https://app.test' },
			fetchImpl
		);
		expect(creds.accessToken).toBe('tok');
		expect(creds.scopes).toEqual([...LINKEDIN_ORG_SCOPES]);
	});

	it('still fails when the comma-separated scopes genuinely lack the posting scope', async () => {
		const fetchImpl = mockFetch({
			'/oauth/v2/accessToken': () =>
				Response.json({
					access_token: 'tok',
					scope: 'r_organization_social,rw_organization_admin'
				})
		});
		await expect(
			linkedinExchangeOrgCode(
				{ clientId: 'cid', clientSecret: 'sec', code: 'code', appUrl: 'https://app.test' },
				fetchImpl
			)
		).rejects.toThrow(/w_organization_social/);
	});

	it('proceeds when the token response reports no scopes to check', async () => {
		const fetchImpl = mockFetch({
			'/oauth/v2/accessToken': () => Response.json({ access_token: 'tok', expires_in: 3600 })
		});
		const creds = await linkedinExchangeOrgCode(
			{ clientId: 'cid', clientSecret: 'sec', code: 'code', appUrl: 'https://app.test' },
			fetchImpl
		);
		expect(creds.accessToken).toBe('tok');
		expect(creds.scopes).toBeUndefined();
	});
});

describe('linkedinOrganizations', () => {
	it('lists administered pages with names, tolerating profile failures and junk', async () => {
		const fetchImpl = mockFetch({
			organizationAcls: () =>
				Response.json({
					elements: [
						{ organization: 'urn:li:organization:111' },
						{ organizationTarget: 'urn:li:organization:222' },
						{ organization: 'not-a-urn' }
					]
				}),
			'/rest/organizations/111': () =>
				Response.json({ localizedName: 'Page One', vanityName: 'page-one' }),
			'/rest/organizations/222': () => new Response('', { status: 404 })
		});
		const orgs = await linkedinOrganizations('tok', fetchImpl);
		expect(orgs).toHaveLength(2);
		expect(orgs[0]).toEqual({
			id: '111',
			name: 'Page One',
			nameFetched: true,
			vanityName: 'page-one',
			authorUrn: 'urn:li:organization:111'
		});
		expect(orgs[1].name).toBe('LinkedIn organization');
		expect(orgs[1].nameFetched).toBe(false);
		expect(orgs[1].vanityName).toBeUndefined();
		expect(orgs[1].authorUrn).toBe('urn:li:organization:222');
	});

	// The roleAssignee finder documents the page URN under `organization`. When a
	// response also carries `organizationTarget`, it can name a brand or sister
	// URN this flow cannot author as, which the filter would drop — losing a page
	// the member can actually post to. Prefer the documented field.
	it('prefers the documented organization field over organizationTarget', async () => {
		const fetchImpl = mockFetch({
			organizationAcls: () =>
				Response.json({
					elements: [
						{
							organization: 'urn:li:organization:333',
							organizationTarget: 'urn:li:organizationBrand:999'
						}
					]
				}),
			'/rest/organizations/333': () => Response.json({ localizedName: 'Real Page' })
		});
		const orgs = await linkedinOrganizations('tok', fetchImpl);
		expect(orgs).toHaveLength(1);
		expect(orgs[0].id).toBe('333');
		expect(orgs[0].authorUrn).toBe('urn:li:organization:333');
		expect(orgs[0].name).toBe('Real Page');
	});

	it('fails when the ACL lookup itself fails', async () => {
		const fetchImpl = mockFetch({
			organizationAcls: () => new Response('nope', { status: 403 })
		});
		await expect(linkedinOrganizations('tok', fetchImpl)).rejects.toThrow(
			/organization lookup failed \(403\)/
		);
	});
});

describe('linkedin organization publishing', () => {
	it('authors as the organization URN when meta carries one', async () => {
		const posts: Record<string, unknown>[] = [];
		const fetchImpl = mockFetch({
			'/rest/posts': async (req) => {
				posts.push((await req.json()) as Record<string, unknown>);
				return new Response(JSON.stringify({ id: 'urn:li:share:1' }), {
					status: 201,
					headers: { 'x-restli-id': 'urn:li:share:1', 'Content-Type': 'application/json' }
				});
			}
		});
		await linkedinProvider.publish(
			{ text: 'hello page' },
			{ accessToken: 'tok' },
			{ organizationUrn: '123' },
			fetchImpl
		);
		await linkedinProvider.publish(
			{ text: 'hello again' },
			{ accessToken: 'tok' },
			{ organizationUrn: 'urn:li:organization:9' },
			fetchImpl
		);
		await linkedinProvider.publish(
			{ text: 'hello person' },
			{ accessToken: 'tok', personUrn: 'urn:li:person:abc' },
			undefined,
			fetchImpl
		);
		expect(posts.map((p) => p.author)).toEqual([
			'urn:li:organization:123',
			'urn:li:organization:9',
			'urn:li:person:abc'
		]);
	});
});

describe('linkedin organization logo', () => {
	it("carries the page logo's asset URN when the profile has logoV2", async () => {
		const fetchImpl = mockFetch({
			organizationAcls: () =>
				Response.json({ elements: [{ organization: 'urn:li:organization:111' }] }),
			'/rest/organizations/111': () =>
				Response.json({
					localizedName: 'Page One',
					vanityName: 'page-one',
					logoV2: {
						cropped: 'urn:li:digitalmediaAsset:D560Bcropped',
						original: 'urn:li:digitalmediaAsset:D560Boriginal'
					}
				})
		});
		const orgs = await linkedinOrganizations('tok', fetchImpl);
		expect(orgs[0].avatarUrn).toBe('urn:li:digitalmediaAsset:D560Bcropped');
	});

	it('leaves avatarUrn absent when the profile carries no usable logo', async () => {
		const fetchImpl = mockFetch({
			organizationAcls: () =>
				Response.json({ elements: [{ organization: 'urn:li:organization:111' }] }),
			'/rest/organizations/111': () =>
				Response.json({
					localizedName: 'Page One',
					logoV2: { cropped: 'https://cdn.example.com/logo.png' }
				})
		});
		const orgs = await linkedinOrganizations('tok', fetchImpl);
		expect(orgs[0].avatarUrn).toBeUndefined();
		expect(orgs[0]).not.toHaveProperty('avatarUrn');
	});

	it('verify hands back the logo URN so reconnect can backfill the row', async () => {
		const fetchImpl = mockFetch({
			'/rest/organizations/111': () =>
				Response.json({
					localizedName: 'Page One',
					logoV2: { cropped: 'urn:li:digitalmediaAsset:D560Bcropped' }
				})
		});
		const info = await linkedinVerifyOrganization('tok', '111', fetchImpl);
		expect(info).toEqual({ name: 'Page One', avatarUrn: 'urn:li:digitalmediaAsset:D560Bcropped' });
	});

	it('verify omits avatarUrn when the page has no logo', async () => {
		const fetchImpl = mockFetch({
			'/rest/organizations/111': () => Response.json({ localizedName: 'Page One' })
		});
		const info = await linkedinVerifyOrganization('tok', '111', fetchImpl);
		expect(info).toEqual({ name: 'Page One' });
	});
});

describe('linkedinResolveLogoUrls', () => {
	it('re-types the stored asset URNs and maps results back to them', async () => {
		let requested = '';
		const fetchImpl: FetchLike = async (input) => {
			requested = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
			return Response.json({
				results: {
					'urn:li:image:D560Babc': { downloadUrl: 'https://media.licdn.com/dms/image/a' },
					'urn:li:image:D560Bdef': { downloadUrl: 'https://media.licdn.com/dms/image/b' }
				}
			});
		};
		const map = await linkedinResolveLogoUrls(
			['urn:li:digitalmediaAsset:D560Babc', 'urn:li:digitalmediaAsset:D560Bdef'],
			'tok',
			fetchImpl
		);
		expect(map.get('urn:li:digitalmediaAsset:D560Babc')).toBe(
			'https://media.licdn.com/dms/image/a'
		);
		expect(map.get('urn:li:digitalmediaAsset:D560Bdef')).toBe(
			'https://media.licdn.com/dms/image/b'
		);
		// The Images API rejects digitalmediaAsset keys outright; only the
		// re-typed image URNs may appear in the batch query.
		expect(requested).toContain('urn%3Ali%3Aimage%3AD560Babc');
		expect(requested).toContain('urn%3Ali%3Aimage%3AD560Bdef');
		expect(requested).not.toContain('digitalmediaAsset');
	});

	it('maps only the URNs that resolved', async () => {
		const fetchImpl = mockFetch({
			'/rest/images': () =>
				Response.json({
					results: {
						'urn:li:image:D560Babc': { downloadUrl: 'https://media.licdn.com/dms/image/a' }
					}
				})
		});
		const map = await linkedinResolveLogoUrls(
			['urn:li:digitalmediaAsset:D560Babc', 'urn:li:digitalmediaAsset:D560Bmissing'],
			'tok',
			fetchImpl
		);
		expect(map.size).toBe(1);
		expect(map.get('urn:li:digitalmediaAsset:D560Bmissing')).toBeUndefined();
	});

	it('passes an already image-shaped URN through without re-typing', async () => {
		let requested = '';
		const fetchImpl: FetchLike = async (input) => {
			requested = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
			return Response.json({
				results: { 'urn:li:image:D560Babc': { downloadUrl: 'https://media.licdn.com/dms/image/a' } }
			});
		};
		const map = await linkedinResolveLogoUrls(['urn:li:image:D560Babc'], 'tok', fetchImpl);
		expect(map.get('urn:li:image:D560Babc')).toBe('https://media.licdn.com/dms/image/a');
		expect(requested).toContain('urn%3Ali%3Aimage%3AD560Babc');
	});

	it('does not fetch at all when no stored URN survives the filter', async () => {
		const fetchImpl: FetchLike = async () => {
			throw new Error('must not fetch');
		};
		const map = await linkedinResolveLogoUrls(['', 'not-a-urn'], 'tok', fetchImpl);
		expect(map.size).toBe(0);
	});

	it('fails soft to an empty map on a bad response or a network error', async () => {
		const notOk = await linkedinResolveLogoUrls(
			['urn:li:digitalmediaAsset:x'],
			'tok',
			async () => new Response('', { status: 500 })
		);
		expect(notOk.size).toBe(0);
		const boom = await linkedinResolveLogoUrls(['urn:li:digitalmediaAsset:x'], 'tok', async () => {
			throw new Error('network down');
		});
		expect(boom.size).toBe(0);
	});
});
