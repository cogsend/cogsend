import { describe, it, expect, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { altReaches } from '#lib/domain/alt-text.js';
import { fromZernioPlatform, toZernioPlatform } from '#lib/domain/zernio.js';
import { encryptJson } from '#lib/server/crypto.js';
import { connections, oauthPending } from '#lib/server/db/schema.js';
import { createTestAdmin, createTestDb, TEST_ENV } from '#lib/server/db/test.js';
import {
	deriveYoutubeTitle,
	normalizeYoutubePrivacy,
	ProviderError,
	youtubeAuthorizeUrl,
	youtubeExchangeCode,
	youtubeProvider,
	youtubeRefreshToken,
	youtubeVideoUrl,
	type ConnectionCredentials,
	type FetchLike
} from '#lib/server/providers/index.js';
import { buildZernioPostBody } from '#lib/server/providers/zernio.js';
import { POST as connectStart } from '../src/routes/api/connections/youtube/+server';
import { POST as verifyRoute } from '../src/routes/api/connections/[id]/verify/+server';

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json', ...headers }
	});
}

describe('YouTube helpers and domain rules', () => {
	it('builds Google OAuth URL with offline access and consent', () => {
		const url = new URL(youtubeAuthorizeUrl('cid-1', 'https://app.example.com/', 'st-1'));
		expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
		expect(url.searchParams.get('client_id')).toBe('cid-1');
		expect(url.searchParams.get('redirect_uri')).toBe(
			'https://app.example.com/api/connections/youtube/callback'
		);
		expect(url.searchParams.get('access_type')).toBe('offline');
		expect(url.searchParams.get('prompt')).toBe('consent');
		expect(url.searchParams.get('scope')).toContain('youtube.upload');
		expect(youtubeVideoUrl('abc123')).toBe('https://www.youtube.com/watch?v=abc123');
	});

	it('derives title and normalizes privacy cleanly', () => {
		expect(deriveYoutubeTitle('Line one\nLine two', 'Custom Title')).toBe('Custom Title');
		expect(deriveYoutubeTitle('\n  First line  \nSecond line')).toBe('First line');
		expect(deriveYoutubeTitle('   ')).toBe('Untitled video');
		expect(deriveYoutubeTitle('x'.repeat(150)).length).toBe(100);
		expect(normalizeYoutubePrivacy('unlisted')).toBe('unlisted');
		expect(normalizeYoutubePrivacy('private')).toBe('private');
		expect(normalizeYoutubePrivacy('other')).toBe('public');
	});

	it('maps Zernio platform, alt-text reachability, and Zernio YouTube payload', async () => {
		expect(toZernioPlatform('youtube')).toBe('youtube');
		expect(fromZernioPlatform('youtube')).toBe('youtube');
		expect(altReaches({ platform: 'youtube', viaZernio: false }, 'video')).toBe(false);
		expect(altReaches({ platform: 'youtube', viaZernio: true }, 'video')).toBe(true);

		const body = await buildZernioPostBody({
			platform: 'youtube',
			accountId: 'z-yt-1',
			content: {
				text: 'My Short description',
				media: [{ storageKey: 'v1', mime: 'video/mp4' }],
				options: { youtubeTitle: 'My Short', youtubePrivacy: 'unlisted' }
			},
			mediaUrlFor: async (k) => `https://cdn.example.com/${k}`
		});
		expect(body.platforms).toEqual([
			{
				platform: 'youtube',
				accountId: 'z-yt-1',
				platformSpecificData: { title: 'My Short', visibility: 'unlisted' }
			}
		]);
	});
});

describe('youtubeExchangeCode & youtubeRefreshToken', () => {
	it('exchanges code for tokens and loads channel profile', async () => {
		const fetchImpl: FetchLike = async (input) => {
			const url = String(input);
			if (url.includes('oauth2.googleapis.com/token')) {
				return jsonResponse({
					access_token: 'yt-at',
					refresh_token: 'yt-rt',
					expires_in: 3600,
					token_type: 'Bearer'
				});
			}
			if (url.includes('/youtube/v3/channels')) {
				return jsonResponse({
					items: [
						{
							id: 'UC123',
							snippet: {
								title: 'Acme Studio',
								customUrl: '@acmestudio',
								thumbnails: { high: { url: 'https://yt.test/avatar.jpg' } }
							}
						}
					]
				});
			}
			return jsonResponse({}, 404);
		};
		const res = await youtubeExchangeCode({
			clientId: 'cid',
			clientSecret: 'csec',
			code: 'code-1',
			appUrl: 'https://app.example.com',
			fetchImpl
		});
		expect(res.channelId).toBe('UC123');
		expect(res.displayName).toBe('Acme Studio');
		expect(res.handle).toBe('@acmestudio');
		expect(res.refreshToken).toBe('yt-rt');
	});

	it('refreshes expiring tokens and skips fresh ones', async () => {
		let calls = 0;
		const fetchImpl: FetchLike = async () => {
			calls += 1;
			return jsonResponse({ access_token: 'fresh-at', expires_in: 3600 });
		};
		const freshCreds: ConnectionCredentials = {
			accessToken: 'still-good',
			refreshToken: 'rt',
			clientId: 'cid',
			clientSecret: 'csec',
			expiresAt: Date.now() + 30 * 60_000
		};
		expect((await youtubeRefreshToken(freshCreds, fetchImpl)).accessToken).toBe('still-good');
		expect(calls).toBe(0);

		const expiringCreds: ConnectionCredentials = {
			...freshCreds,
			expiresAt: Date.now() + 60_000
		};
		expect((await youtubeRefreshToken(expiringCreds, fetchImpl)).accessToken).toBe('fresh-at');
		expect(calls).toBe(1);
	});
});

describe('youtubeProvider.validate & publish', () => {
	it('requires a single video, rejects images and oversize title/description', () => {
		expect(youtubeProvider.validate({ text: 'No video' }).length).toBeGreaterThan(0);
		expect(
			youtubeProvider.validate({
				text: 'Image only',
				media: [{ storageKey: 'i1', mime: 'image/jpeg', size: 1000 }]
			}).length
		).toBeGreaterThan(0);
		expect(
			youtubeProvider.validate({
				text: 'Good video',
				media: [{ storageKey: 'v1', mime: 'video/mp4', size: 5000 }],
				options: { youtubeTitle: 'Valid title', youtubePrivacy: 'public' }
			})
		).toEqual([]);
		expect(
			youtubeProvider.validate({
				text: 'Good video',
				media: [{ storageKey: 'v1', mime: 'video/mp4', size: 5000 }],
				options: { youtubeTitle: 'a'.repeat(101) }
			}).length
		).toBeGreaterThan(0);
	});

	it('publishes a video via resumable upload and classifies quota/auth errors', async () => {
		const videoBytes = new TextEncoder().encode('fake-mp4-data');
		const reader = {
			async size() {
				return videoBytes.byteLength;
			},
			async getRange() {
				return videoBytes;
			},
			async open() {
				return {
					size: videoBytes.byteLength,
					body: new ReadableStream({
						start(controller) {
							controller.enqueue(videoBytes);
							controller.close();
						}
					})
				};
			}
		};

		let initMeta: Record<string, unknown> | null = null;
		let uploadedTo = '';
		const fetchImpl: FetchLike = async (input, init) => {
			const url = String(input);
			if (url.includes('uploadType=resumable')) {
				initMeta = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
				return new Response('', {
					status: 200,
					headers: { location: 'https://upload.youtube.test/session-1' }
				});
			}
			uploadedTo = url;
			return jsonResponse({ id: 'ytVid99' });
		};

		const res = await youtubeProvider.publish(
			{
				text: 'Full description here',
				media: [{ storageKey: 'v1', mime: 'video/mp4' }],
				options: { youtubeTitle: 'Launch Demo', youtubePrivacy: 'unlisted' }
			},
			{ accessToken: 'yt-at' },
			undefined,
			fetchImpl,
			{ mediaReader: reader }
		);
		expect(initMeta).toEqual({
			snippet: { title: 'Launch Demo', description: 'Full description here' },
			status: { privacyStatus: 'unlisted' }
		});
		expect(uploadedTo).toBe('https://upload.youtube.test/session-1');
		expect(res).toEqual({
			remotePostId: 'ytVid99',
			remoteUrl: 'https://www.youtube.com/watch?v=ytVid99'
		});

		const quotaFetch: FetchLike = async () =>
			jsonResponse(
				{ error: { code: 403, message: 'Quota exceeded', errors: [{ reason: 'quotaExceeded' }] } },
				403
			);
		await expect(
			youtubeProvider.publish(
				{ text: 'x', media: [{ storageKey: 'v1', mime: 'video/mp4' }] },
				{ accessToken: 'yt-at' },
				undefined,
				quotaFetch,
				{ mediaReader: reader }
			)
		).rejects.toSatisfy((e: unknown) => e instanceof ProviderError && e.code === 'rate_limited');
	});
});

describe('YouTube upload failures', () => {
	const videoBytes = new TextEncoder().encode('fake-mp4-data');
	const reader = {
		async size() {
			return videoBytes.byteLength;
		},
		async getRange() {
			return videoBytes;
		},
		async open() {
			return {
				size: videoBytes.byteLength,
				body: new ReadableStream({
					start(controller) {
						controller.enqueue(videoBytes);
						controller.close();
					}
				})
			};
		}
	};
	const post = { text: 'Description', media: [{ storageKey: 'v1', mime: 'video/mp4' }] };

	/** Answers the init, fails the upload as given, and answers the status check as given. */
	function uploadFetch(upload: () => Response, status: () => Response) {
		const statusChecks: string[] = [];
		const fetchImpl: FetchLike = async (input, init) => {
			if (String(input).includes('uploadType=resumable')) {
				return new Response('', {
					status: 200,
					headers: { location: 'https://upload.youtube.test/session-1' }
				});
			}
			const range = new Headers(init?.headers).get('content-range');
			if (range) {
				statusChecks.push(range);
				return status();
			}
			return upload();
		};
		return { fetchImpl, statusChecks };
	}
	const dropped = () => {
		throw new Error('Network connection lost.');
	};
	const publish = (fetchImpl: FetchLike) =>
		youtubeProvider.publish(post, { accessToken: 'yt-at' }, undefined, fetchImpl, {
			mediaReader: reader
		});

	it('retries when the session says the upload never finished', async () => {
		const { fetchImpl, statusChecks } = uploadFetch(
			dropped,
			() => new Response(null, { status: 308, headers: { range: 'bytes=0-3' } })
		);
		await expect(publish(fetchImpl)).rejects.toThrow('Network connection lost.');
		expect(statusChecks).toEqual([`bytes */${videoBytes.byteLength}`]);
	});

	it('retries when nothing arrived at all', async () => {
		const { fetchImpl } = uploadFetch(dropped, () => new Response(null, { status: 308 }));
		await expect(publish(fetchImpl)).rejects.toThrow('Network connection lost.');
	});

	it('records the video when the session says it was created', async () => {
		const { fetchImpl } = uploadFetch(dropped, () => jsonResponse({ id: 'ytLate' }, 201));
		await expect(publish(fetchImpl)).resolves.toEqual({
			remotePostId: 'ytLate',
			remoteUrl: 'https://www.youtube.com/watch?v=ytLate'
		});
	});

	it('asks the person to check when the outcome stays unknown', async () => {
		const allBytes = `bytes=0-${videoBytes.byteLength - 1}`;
		for (const [upload, status] of [
			[() => new Response('busy', { status: 503 }), dropped],
			[dropped, () => new Response(null, { status: 308, headers: { range: allBytes } })],
			[() => jsonResponse({}), () => new Response('gone', { status: 404 })]
		] as const) {
			const { fetchImpl } = uploadFetch(upload, status);
			await expect(publish(fetchImpl)).rejects.toMatchObject({
				code: 'unconfirmed',
				retryable: false
			});
		}
	});

	it('stops on a refusal without asking the session', async () => {
		const { fetchImpl, statusChecks } = uploadFetch(
			() =>
				jsonResponse(
					{ error: { code: 400, message: 'Bad title', errors: [{ reason: 'invalidTitle' }] } },
					400
				),
			dropped
		);
		await expect(publish(fetchImpl)).rejects.toMatchObject({ code: 'forbidden', retryable: false });
		expect(statusChecks).toEqual([]);
	});
});

describe('YouTube text rules', () => {
	const video = [{ storageKey: 'v1', mime: 'video/mp4', size: 5000 }];

	it('refuses < and > in a description or title', () => {
		expect(youtubeProvider.validate({ text: 'I <3 this', media: video })).toEqual([
			{ field: 'text', message: 'YouTube does not allow < or > in a title or description' }
		]);
		expect(
			youtubeProvider.validate({
				text: 'Fine',
				media: video,
				options: { youtubeTitle: 'a -> b' }
			})
		).toEqual([
			{ field: 'options', message: 'YouTube does not allow < or > in a title or description' }
		]);
	});

	it('cuts a long title without splitting an emoji', () => {
		const title = deriveYoutubeTitle(`${'a'.repeat(99)}😀 tail`);
		expect(title).toBe('a'.repeat(99));
		expect(deriveYoutubeTitle('', `${'b'.repeat(98)}😀😀`)).toBe(`${'b'.repeat(98)}😀`);
	});
});

describe('YouTube connect and verify routes', () => {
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
		YOUTUBE_CLIENT_ID: 'yt-cid',
		YOUTUBE_CLIENT_SECRET: 'yt-csec'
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

	it('POST /api/connections/youtube starts OAuth and returns 409 when unconfigured', async () => {
		const okRes = await connectStart({
			locals: { db, env, user, authMethod: 'session' },
			cookies: { get: () => 'sess-1' }
		} as unknown as Parameters<typeof connectStart>[0]);
		expect(okRes.status).toBe(200);
		const body = (await okRes.json()) as { authorizeUrl: string };
		expect(body.authorizeUrl).toContain('accounts.google.com/o/oauth2/v2/auth');
		const rows = await db.select().from(oauthPending);
		expect(rows).toHaveLength(1);
		expect(rows[0].instanceUrl).toBe('youtube');

		const unconfRes = await connectStart({
			locals: { db, env: TEST_ENV, user, authMethod: 'session' },
			cookies: { get: () => 'sess-1' }
		} as unknown as Parameters<typeof connectStart>[0]);
		expect(unconfRes.status).toBe(409);
	});

	it('POST /api/connections/[id]/verify refreshes token and channel profile', async () => {
		const connId = 'conn-yt-1';
		await db.insert(connections).values({
			id: connId,
			userId: user.id,
			platform: 'youtube',
			displayName: 'Old Channel',
			handle: '@old',
			credentialsEncrypted: await encryptJson(
				{
					accessToken: 'stale-at',
					refreshToken: 'yt-rt',
					clientId: 'yt-cid',
					clientSecret: 'yt-csec',
					expiresAt: Date.now() - 10_000,
					youtubeChannelId: 'UC123'
				},
				env.APP_ENCRYPTION_KEY
			),
			metaJson: JSON.stringify({ youtubeChannelId: 'UC123' }),
			status: 'active',
			createdAt: new Date(),
			updatedAt: new Date()
		});

		const origFetch = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes('oauth2.googleapis.com/token')) {
				return jsonResponse({ access_token: 'new-at', expires_in: 3600 });
			}
			return jsonResponse({
				items: [
					{
						id: 'UC123',
						snippet: {
							title: 'New Channel',
							customUrl: '@newchan',
							thumbnails: { high: { url: 'https://yt.test/new.jpg' } }
						}
					}
				]
			});
		}) as typeof fetch;

		try {
			const res = await verifyRoute({
				params: { id: connId },
				locals: { db, env, user, authMethod: 'session' }
			} as unknown as Parameters<typeof verifyRoute>[0]);
			expect(res.status).toBe(200);
			const [updated] = await db.select().from(connections).where(eq(connections.id, connId));
			expect(updated.displayName).toBe('New Channel');
			expect(updated.handle).toBe('@newchan');
			expect(updated.avatarUrl).toBe('https://yt.test/new.jpg');
		} finally {
			globalThis.fetch = origFetch;
		}
	});
});
