import { describe, expect, it } from 'vitest';
import {
	LINKEDIN_ORG_CALLBACK_PATH,
	LINKEDIN_ORG_SCOPES,
	linkedinAuthorizeUrl,
	linkedinExchangeOrgCode,
	linkedinOrganizations,
	linkedinProvider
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
		expect(params.get('redirect_uri')).toBe(
			`https://app.test${LINKEDIN_ORG_CALLBACK_PATH}`
		);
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
		expect(body.get('redirect_uri')).toBe(
			`https://app.test${LINKEDIN_ORG_CALLBACK_PATH}`
		);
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
				Response.json({ localizedName: 'Mailrith', vanityName: 'mailrith' }),
			'/rest/organizations/222': () => new Response('', { status: 404 })
		});
		const orgs = await linkedinOrganizations('tok', fetchImpl);
		expect(orgs).toHaveLength(2);
		expect(orgs[0]).toEqual({
			id: '111',
			name: 'Mailrith',
			vanityName: 'mailrith',
			authorUrn: 'urn:li:organization:111'
		});
		expect(orgs[1].name).toBe('LinkedIn organization');
		expect(orgs[1].vanityName).toBeUndefined();
		expect(orgs[1].authorUrn).toBe('urn:li:organization:222');
	});

	it('fails when the ACL lookup itself fails', async () => {
		const fetchImpl = mockFetch({
			organizationAcls: () => new Response('nope', { status: 403 })
		});
		await expect(linkedinOrganizations('tok', fetchImpl)).rejects.toThrow(/organization lookup failed \(403\)/);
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