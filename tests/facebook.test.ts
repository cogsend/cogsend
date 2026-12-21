import { describe, it, expect, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { altReaches } from '#lib/domain/alt-text.js';
import { fromZernioPlatform, toZernioPlatform } from '#lib/domain/zernio.js';
import { decryptJson, encryptJson } from '#lib/server/crypto.js';
import { savePlatformCredentials } from '#lib/server/platform-credentials.js';
import { connections, oauthPending } from '#lib/server/db/schema.js';
import { createTestAdmin, createTestDb, TEST_ENV } from '#lib/server/db/test.js';
import {
	facebookAuthorizeUrl,
	facebookExchangeCode,
	facebookPostUrl,
	facebookProvider,
	facebookVerifyPage,
	facebookVideoUrl,
	ProviderError,
	type ConnectionCredentials,
	type FetchLike
} from '#lib/server/providers/index.js';
import { POST as connectStart } from '../src/routes/api/connections/facebook/+server';
import { GET as callbackGet } from '../src/routes/api/connections/facebook/callback/+server';
import {
	GET as pagesGet,
	POST as pagesPost
} from '../src/routes/api/connections/facebook/pages/+server';
import { POST as verifyRoute } from '../src/routes/api/connections/[id]/verify/+server';

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json' }
	});
}

describe('Facebook helpers and domain rules', () => {
	it('builds authorize and post/video URLs', () => {
		const url = new URL(facebookAuthorizeUrl('app-123', 'https://app.example.com/', 'st-1'));
		expect(url.origin + url.pathname).toBe('https://www.facebook.com/v21.0/dialog/oauth');
		expect(url.searchParams.get('client_id')).toBe('app-123');
		expect(url.searchParams.get('redirect_uri')).toBe(
			'https://app.example.com/api/connections/facebook/callback'
		);
		expect(url.searchParams.get('state')).toBe('st-1');
		// A classic app (no config id) asks for its permissions with scope.
		expect(url.searchParams.get('scope')).toContain('pages_manage_posts');
		expect(url.searchParams.get('scope')).toContain('business_management');
		expect(url.searchParams.has('config_id')).toBe(false);
		// A Login for Business app names its configuration instead: config_id
		// replaces scope, and sending both can make the dialog reject the request.
		const business = new URL(
			facebookAuthorizeUrl('app-123', 'https://app.example.com/', 'st-1', 'cfg-9')
		);
		expect(business.searchParams.get('config_id')).toBe('cfg-9');
		expect(business.searchParams.has('scope')).toBe(false);
		// A whitespace-only id reads as absent: an empty config_id makes the
		// dialog fail instead of falling back to the app's own configuration, so
		// it falls back to the classic scope path.
		const blank = new URL(
			facebookAuthorizeUrl('app-123', 'https://app.example.com/', 'st-1', '   ')
		);
		expect(blank.searchParams.has('config_id')).toBe(false);
		expect(blank.searchParams.has('scope')).toBe(true);

		expect(facebookPostUrl('111', '111_222')).toBe('https://www.facebook.com/111/posts/222');
		expect(facebookPostUrl('111', '999')).toBe('https://www.facebook.com/111/posts/999');
		expect(facebookVideoUrl('111', '777')).toBe('https://www.facebook.com/111/videos/777');
	});

	it('maps Zernio platform and alt-text reachability', () => {
		expect(toZernioPlatform('facebook')).toBe('facebook');
		expect(fromZernioPlatform('facebook')).toBe('facebook');
		expect(altReaches({ platform: 'facebook', viaZernio: false }, 'image')).toBe(true);
		expect(altReaches({ platform: 'facebook', viaZernio: false }, 'video')).toBe(false);
		expect(altReaches({ platform: 'facebook', viaZernio: true }, 'video')).toBe(true);
	});
});

describe('facebookExchangeCode & facebookVerifyPage', () => {
	it('exchanges code -> long-lived token -> pages with page access tokens', async () => {
		const calls: string[] = [];
		const fetchImpl: FetchLike = async (input) => {
			const url = String(input);
			calls.push(url);
			if (url.includes('code=code-1')) {
				return jsonResponse({ access_token: 'short-user-tok' });
			}
			if (url.includes('grant_type=fb_exchange_token')) {
				return jsonResponse({ access_token: 'long-user-tok' });
			}
			if (url.includes('/me/accounts')) {
				return jsonResponse({
					data: [
						{
							id: 'page-1',
							name: 'Acme News',
							username: 'acmenews',
							access_token: 'page-tok-1',
							picture: { data: { url: 'https://cdn.fb.test/p1.jpg' } }
						},
						{
							id: 'page-2',
							name: 'Acme Labs',
							access_token: 'page-tok-2'
						}
					]
				});
			}
			return jsonResponse({ error: { message: 'unexpected' } }, 404);
		};

		const { pages } = await facebookExchangeCode({
			appId: 'app-1',
			appSecret: 'sec-1',
			code: 'code-1',
			appUrl: 'https://app.example.com',
			fetchImpl
		});

		expect(calls).toHaveLength(3);
		expect(pages).toEqual([
			{
				id: 'page-1',
				name: 'Acme News',
				username: 'acmenews',
				avatarUrl: 'https://cdn.fb.test/p1.jpg',
				accessToken: 'page-tok-1'
			},
			{
				id: 'page-2',
				name: 'Acme Labs',
				username: undefined,
				avatarUrl: undefined,
				accessToken: 'page-tok-2'
			}
		]);
	});

	it('verifies a Page token and classifies code 190 as auth', async () => {
		const okFetch: FetchLike = async () =>
			jsonResponse({
				id: 'page-1',
				name: 'Acme Updated',
				username: 'acmehq',
				picture: { data: { url: 'https://cdn.fb.test/new.jpg' } }
			});
		const info = await facebookVerifyPage({
			pageId: 'page-1',
			pageAccessToken: 'page-tok-1',
			fetchImpl: okFetch
		});
		expect(info).toEqual({
			id: 'page-1',
			name: 'Acme Updated',
			username: 'acmehq',
			avatarUrl: 'https://cdn.fb.test/new.jpg'
		});

		const expiredFetch: FetchLike = async () =>
			jsonResponse(
				{ error: { message: 'Error validating access token', code: 190, error_subcode: 463 } },
				400
			);
		await expect(
			facebookVerifyPage({
				pageId: 'page-1',
				pageAccessToken: 'dead',
				fetchImpl: expiredFetch
			})
		).rejects.toMatchObject({ code: 'auth' });
	});
});

describe('facebookProvider.validate', () => {
	it('accepts valid text and rejects empty, oversize, or >10 images', () => {
		expect(facebookProvider.validate({ text: 'Hello Facebook!' })).toEqual([]);
		expect(facebookProvider.validate({ text: '   ' }).length).toBeGreaterThan(0);
		expect(facebookProvider.validate({ text: 'a'.repeat(63207) }).length).toBeGreaterThan(0);

		const tooManyImages = Array.from({ length: 11 }, (_, i) => ({
			storageKey: `k${i}`,
			mime: 'image/jpeg',
			size: 1000
		}));
		expect(facebookProvider.validate({ text: 'hi', media: tooManyImages }).length).toBeGreaterThan(
			0
		);

		expect(
			facebookProvider.validate({
				text: 'big',
				media: [{ storageKey: 'big', mime: 'image/png', size: 11_000_000 }]
			}).length
		).toBeGreaterThan(0);

		expect(
			facebookProvider.validate({
				text: 'mix',
				media: [
					{ storageKey: 'v1', mime: 'video/mp4', size: 1000 },
					{ storageKey: 'i1', mime: 'image/jpeg', size: 1000 }
				]
			}).length
		).toBeGreaterThan(0);
	});
});

describe('facebookProvider.publish', () => {
	const creds: ConnectionCredentials = {
		accessToken: 'page-tok-1',
		fbPageAccessToken: 'page-tok-1',
		fbPageId: 'page-1'
	};

	const reader = {
		async size() {
			return 10;
		},
		async getRange() {
			return new Uint8Array();
		},
		async open(key: string) {
			const bytes = new TextEncoder().encode(`bytes:${key}`);
			return {
				size: bytes.byteLength,
				body: new ReadableStream({
					start(controller) {
						controller.enqueue(bytes);
						controller.close();
					}
				})
			};
		}
	};

	it('publishes text and flattened threads to /{pageId}/feed', async () => {
		let sentBody = '';
		const fetchImpl: FetchLike = async (input, init) => {
			expect(String(input)).toBe('https://graph.facebook.com/v21.0/page-1/feed');
			sentBody = String(init?.body ?? '');
			return jsonResponse({ id: 'page-1_555' });
		};
		const res = await facebookProvider.publish(
			{ text: '', thread: [{ text: 'Part 1' }, { text: 'Part 2' }] },
			creds,
			undefined,
			fetchImpl
		);
		expect(res).toEqual({
			remotePostId: 'page-1_555',
			remoteUrl: 'https://www.facebook.com/page-1/posts/555'
		});
		expect(new URLSearchParams(sentBody).get('message')).toBe('Part 1\n\nPart 2');
	});

	it('publishes a single photo with alt_text_custom', async () => {
		let seenCaption = '';
		let seenAlt = '';
		let seenPublished = '';
		const fetchImpl: FetchLike = async (input, init) => {
			expect(String(input)).toBe('https://graph.facebook.com/v21.0/page-1/photos');
			const form = init?.body as FormData;
			seenCaption = String(form.get('caption'));
			seenAlt = String(form.get('alt_text_custom'));
			seenPublished = String(form.get('published'));
			return jsonResponse({ id: 'photo-1', post_id: 'page-1_888' });
		};
		const res = await facebookProvider.publish(
			{
				text: 'Nice sunset',
				media: [{ storageKey: 'img1', mime: 'image/jpeg', alt: 'Orange sky' }]
			},
			creds,
			undefined,
			fetchImpl,
			{ mediaReader: reader }
		);
		expect(seenCaption).toBe('Nice sunset');
		expect(seenAlt).toBe('Orange sky');
		expect(seenPublished).toBe('true');
		expect(res.remotePostId).toBe('page-1_888');
	});

	it('publishes multiple photos via unpublished photo uploads + attached_media', async () => {
		let photoCount = 0;
		let attached = '';
		const fetchImpl: FetchLike = async (input, init) => {
			const url = String(input);
			if (url.endsWith('/photos')) {
				photoCount += 1;
				const form = init?.body as FormData;
				expect(form.get('published')).toBe('false');
				return jsonResponse({ id: `ph-${photoCount}` });
			}
			expect(url.endsWith('/feed')).toBe(true);
			attached = new URLSearchParams(String(init?.body ?? '')).get('attached_media') ?? '';
			return jsonResponse({ id: 'page-1_999' });
		};
		const res = await facebookProvider.publish(
			{
				text: 'Gallery',
				media: [
					{ storageKey: 'a', mime: 'image/jpeg' },
					{ storageKey: 'b', mime: 'image/png' }
				]
			},
			creds,
			undefined,
			fetchImpl,
			{ mediaReader: reader }
		);
		expect(photoCount).toBe(2);
		expect(JSON.parse(attached)).toEqual([{ media_fbid: 'ph-1' }, { media_fbid: 'ph-2' }]);
		expect(res.remotePostId).toBe('page-1_999');
	});

	it('publishes video using file_url when mediaUrlFor is provided', async () => {
		let seenUrl = '';
		let seenFileUrl = '';
		const fetchImpl: FetchLike = async (input, init) => {
			seenUrl = String(input);
			seenFileUrl = new URLSearchParams(String(init?.body ?? '')).get('file_url') ?? '';
			return jsonResponse({ id: 'vid-42' });
		};
		const res = await facebookProvider.publish(
			{ text: 'Demo clip', media: [{ storageKey: 'v1', mime: 'video/mp4' }] },
			creds,
			undefined,
			fetchImpl,
			{ mediaUrlFor: async (k) => `https://media.example.com/${k}` }
		);
		expect(seenUrl).toBe('https://graph-video.facebook.com/v21.0/page-1/videos');
		expect(seenFileUrl).toBe('https://media.example.com/v1');
		expect(res).toEqual({
			remotePostId: 'vid-42',
			remoteUrl: 'https://www.facebook.com/page-1/videos/vid-42'
		});
	});

	it('classifies Meta rate limit, forbidden, and auth errors', async () => {
		const rateLimitFetch: FetchLike = async () =>
			jsonResponse({ error: { message: 'Too many calls', code: 4 } }, 400);
		await expect(
			facebookProvider.publish({ text: 'hi' }, creds, undefined, rateLimitFetch)
		).rejects.toSatisfy((e: unknown) => e instanceof ProviderError && e.code === 'rate_limited');

		const forbiddenFetch: FetchLike = async () =>
			jsonResponse({ error: { message: 'Missing pages_manage_posts', code: 200 } }, 403);
		await expect(
			facebookProvider.publish({ text: 'hi' }, creds, undefined, forbiddenFetch)
		).rejects.toSatisfy((e: unknown) => e instanceof ProviderError && e.code === 'forbidden');
	});
});

describe('Facebook publish failures', () => {
	const creds: ConnectionCredentials = { fbPageAccessToken: 'page-tok', fbPageId: 'page-1' };
	const dropped: FetchLike = async () => {
		throw new Error('Network connection lost.');
	};

	it('treats a publish with no answer, a server error, or an unreadable success as possibly posted', async () => {
		const serverError: FetchLike = async () =>
			new Response('<!DOCTYPE html><html><title>Bad gateway</title></html>', { status: 502 });
		const garbled: FetchLike = async () => new Response('{"id":', { status: 200 });
		for (const fetchImpl of [dropped, serverError, garbled]) {
			await expect(
				facebookProvider.publish({ text: 'hi' }, creds, undefined, fetchImpl)
			).rejects.toMatchObject({ code: 'unconfirmed', retryable: false });
		}
	});

	it('retries a publish Meta refused for a passing reason', async () => {
		const fetchFailed: FetchLike = async () =>
			jsonResponse({ error: { message: 'Unable to fetch video file from URL.', code: 389 } }, 400);
		await expect(
			facebookProvider.publish(
				{ text: 'clip', media: [{ storageKey: 'v1', mime: 'video/mp4' }] },
				creds,
				undefined,
				fetchFailed,
				{ mediaUrlFor: async (k) => `https://media.example.com/${k}` }
			)
		).rejects.toMatchObject({ code: 'upstream', retryable: true });
		const transient: FetchLike = async () =>
			jsonResponse({ error: { message: 'Try again', code: 368, is_transient: true } }, 400);
		await expect(
			facebookProvider.publish({ text: 'hi' }, creds, undefined, transient)
		).rejects.toMatchObject({ code: 'upstream', retryable: true });
		const unknown: FetchLike = async () =>
			jsonResponse({ error: { message: 'An unknown error occurred', code: 1 } }, 400);
		await expect(
			facebookProvider.publish({ text: 'hi' }, creds, undefined, unknown)
		).rejects.toMatchObject({ code: 'unconfirmed', retryable: false });
	});

	it('treats a video publish that times out as possibly posted', async () => {
		const timedOut: FetchLike = async () => {
			throw Object.assign(new Error('Provider request timed out'), { status: 504 });
		};
		await expect(
			facebookProvider.publish(
				{ text: 'clip', media: [{ storageKey: 'v1', mime: 'video/mp4' }] },
				creds,
				undefined,
				timedOut,
				{ mediaUrlFor: async (k) => `https://media.example.com/${k}` }
			)
		).rejects.toMatchObject({ code: 'unconfirmed' });
	});

	it('retries an album photo that never reached the Page', async () => {
		const err = await facebookProvider
			.publish(
				{
					text: 'Gallery',
					media: [
						{ mime: 'image/jpeg', bytes: new Uint8Array([1]) },
						{ mime: 'image/png', bytes: new Uint8Array([2]) }
					]
				},
				creds,
				undefined,
				dropped
			)
			.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(Error);
		expect((err as ProviderError).code).toBeUndefined();
		expect((err as Error).message).toBe('Network connection lost.');
	});

	it('sends the image bytes it already holds', async () => {
		let source: Blob | null = null;
		const fetchImpl: FetchLike = async (_input, init) => {
			source = (init?.body as FormData).get('source') as Blob;
			return jsonResponse({ id: 'photo-1', post_id: 'page-1_1' });
		};
		await facebookProvider.publish(
			{
				text: 'One',
				media: [{ storageKey: 'img1', mime: 'image/jpeg', bytes: new Uint8Array([7, 8]) }]
			},
			creds,
			undefined,
			fetchImpl
		);
		expect(source).not.toBeNull();
		expect(new Uint8Array(await source!.arrayBuffer())).toEqual(new Uint8Array([7, 8]));
	});

	it('does not retry a refusal that will repeat, and does retry one Meta calls transient', async () => {
		const invalid: FetchLike = async () =>
			jsonResponse({ error: { message: 'Invalid parameter', code: 100 } }, 400);
		await expect(
			facebookProvider.publish({ text: 'hi' }, creds, undefined, invalid)
		).rejects.toMatchObject({ code: 'forbidden', retryable: false });

		const transient: FetchLike = async () =>
			jsonResponse({ error: { message: 'Try again', code: 368, is_transient: true } }, 400);
		await expect(
			facebookVerifyPage({ pageId: 'page-1', pageAccessToken: 'tok', fetchImpl: transient })
		).rejects.toMatchObject({ code: 'upstream', retryable: true });
	});

	it('keeps an HTML error page out of the message', async () => {
		const html: FetchLike = async () =>
			new Response(
				`<!DOCTYPE html><html><head><title>Service down</title></head>${'x'.repeat(5000)}`,
				{
					status: 503
				}
			);
		const err = (await facebookVerifyPage({
			pageId: 'page-1',
			pageAccessToken: 'tok',
			fetchImpl: html
		}).catch((e: unknown) => e)) as ProviderError;
		expect(err.message).toBe('Facebook verify page failed (503): Service down');
	});
});

describe('Facebook connect, page picker, and verify routes', () => {
	let db: Awaited<ReturnType<typeof createTestDb>>['db'];
	let user: {
		id: string;
		email: string;
		timezone: string;
		totpEnabled: boolean;
		mfaVerified: boolean;
	};
	const env = {
		...TEST_ENV,
		FACEBOOK_APP_ID: 'fb-app-1',
		FACEBOOK_APP_SECRET: 'fb-sec-1'
	};

	beforeEach(async () => {
		({ db } = await createTestDb());
		const admin = await createTestAdmin(db, { totpEnabled: true });
		user = {
			id: admin.id,
			email: admin.email,
			timezone: admin.timezone,
			totpEnabled: true,
			mfaVerified: true
		};
	});

	it('POST /api/connections/facebook starts OAuth and stores pending row', async () => {
		const res = await connectStart({
			locals: { db, env, user, authMethod: 'session' },
			cookies: { get: () => 'sess-1' }
		} as unknown as Parameters<typeof connectStart>[0]);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { authorizeUrl: string };
		expect(body.authorizeUrl).toContain('https://www.facebook.com/v21.0/dialog/oauth');
		const rows = await db.select().from(oauthPending);
		expect(rows).toHaveLength(1);
		expect(rows[0].instanceUrl).toBe('facebook');
	});

	it('GET & POST /api/connections/facebook/pages lists pages without tokens and connects selected ones', async () => {
		const pendingId = 'pick-123';
		await db.insert(oauthPending).values({
			id: pendingId,
			userId: user.id,
			instanceUrl: 'facebook_pages',
			clientId: 'fb-app-1',
			clientSecretEnc: await encryptJson(
				[
					{
						id: 'p1',
						name: 'Page One',
						username: 'pageone',
						avatarUrl: 'https://cdn.fb.test/1.jpg',
						accessToken: 'secret-page-token-1'
					},
					{
						id: 'p2',
						name: 'Page Two',
						accessToken: 'secret-page-token-2'
					}
				],
				env.APP_ENCRYPTION_KEY
			),
			expiresAt: new Date(Date.now() + 60_000),
			createdAt: new Date()
		});

		const listRes = await pagesGet({
			url: new URL(`https://app.example.com/api/connections/facebook/pages?pending=${pendingId}`),
			locals: { db, env, user, authMethod: 'session' }
		} as unknown as Parameters<typeof pagesGet>[0]);
		expect(listRes.status).toBe(200);
		const listed = (await listRes.json()) as { pages: Array<Record<string, unknown>> };
		expect(listed.pages).toHaveLength(2);
		expect(listed.pages[0]).not.toHaveProperty('accessToken');

		const pickRes = await pagesPost({
			request: new Request('https://app.example.com/api/connections/facebook/pages', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ pendingId, pageIds: ['p1'] })
			}),
			locals: { db, env, user, authMethod: 'session' }
		} as unknown as Parameters<typeof pagesPost>[0]);
		expect(pickRes.status).toBe(200);
		expect(await pickRes.json()).toEqual({ connected: 1 });

		const conns = await db.select().from(connections);
		expect(conns).toHaveLength(1);
		expect(conns[0].platform).toBe('facebook');
		expect(conns[0].displayName).toBe('Page One');
		expect(conns[0].handle).toBe('@pageone');
		const storedCreds = await decryptJson<ConnectionCredentials>(
			conns[0].credentialsEncrypted,
			env.APP_ENCRYPTION_KEY
		);
		expect(storedCreds.fbPageAccessToken).toBe('secret-page-token-1');

		const remainingPending = await db.select().from(oauthPending);
		expect(remainingPending).toHaveLength(0);
	});

	it('GET /api/connections/facebook/callback redirects to oauth_expired on bad state', async () => {
		await expect(
			callbackGet({
				url: new URL('https://app.example.com/api/connections/facebook/callback?code=c&state=bad'),
				locals: { db, env },
				cookies: { get: () => 'sess-1' }
			} as unknown as Parameters<typeof callbackGet>[0])
		).rejects.toMatchObject({
			status: 302,
			location: 'http://localhost:5173/accounts?error=oauth_expired'
		});
	});

	it('POST /api/connections/[id]/verify refreshes Facebook Page profile', async () => {
		const connId = 'conn-fb-1';
		await db.insert(connections).values({
			id: connId,
			userId: user.id,
			platform: 'facebook',
			displayName: 'Old Name',
			handle: '@old',
			credentialsEncrypted: await encryptJson(
				{
					accessToken: 'page-tok',
					fbPageAccessToken: 'page-tok',
					fbPageId: 'page-1'
				},
				env.APP_ENCRYPTION_KEY
			),
			metaJson: JSON.stringify({ fbPageId: 'page-1' }),
			status: 'active',
			createdAt: new Date(),
			updatedAt: new Date()
		});

		const origFetch = globalThis.fetch;
		globalThis.fetch = (async () =>
			jsonResponse({
				id: 'page-1',
				name: 'New Page Name',
				username: 'newpage',
				picture: { data: { url: 'https://cdn.fb.test/new.jpg' } }
			})) as typeof fetch;

		try {
			const res = await verifyRoute({
				params: { id: connId },
				locals: { db, env, user, authMethod: 'session' }
			} as unknown as Parameters<typeof verifyRoute>[0]);
			expect(res.status).toBe(200);
			const [updated] = await db.select().from(connections).where(eq(connections.id, connId));
			expect(updated.displayName).toBe('New Page Name');
			expect(updated.handle).toBe('@newpage');
			expect(updated.avatarUrl).toBe('https://cdn.fb.test/new.jpg');
		} finally {
			globalThis.fetch = origFetch;
		}
	});

	it('POST /api/connections/facebook returns 409 when not configured', async () => {
		const res = await connectStart({
			locals: { db, env: TEST_ENV, user, authMethod: 'session' },
			cookies: { get: () => 'sess-1' }
		} as unknown as Parameters<typeof connectStart>[0]);
		expect(res.status).toBe(409);
	});

	it('POST /api/connections/facebook reads the config id from the resolved pair only', async () => {
		// A dialog-saved pair without a config id, while env holds a config id but
		// no app credentials: the connect resolves the stored pair as a unit, so
		// the env config id — which belongs to a different app — must not bleed in.
		await savePlatformCredentials(db, env, 'facebook', {
			FACEBOOK_APP_ID: 'fb-app-dialog',
			FACEBOOK_APP_SECRET: 'fb-secret-dialog'
		});
		const strayConfigEnv = { ...TEST_ENV, FACEBOOK_LOGIN_CONFIG_ID: 'env-stray-config' };
		const res = await connectStart({
			locals: { db, env: strayConfigEnv, user, authMethod: 'session' },
			cookies: { get: () => 'sess-1' }
		} as unknown as Parameters<typeof connectStart>[0]);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { authorizeUrl: string };
		const url = new URL(body.authorizeUrl);
		expect(url.searchParams.get('client_id')).toBe('fb-app-dialog');
		expect(url.searchParams.has('config_id')).toBe(false);
	});
});
