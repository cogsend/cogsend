import { describe, expect, it, vi } from 'vitest';
import {
	isValidTelegramBotToken,
	normalizeTelegramChatId,
	ProviderError,
	telegramPostUrl,
	telegramProvider,
	telegramVerifyBotAndChat
} from '#lib/server/providers/index.js';
import { altReaches } from '#lib/domain/alt-text.js';
import { createTestAdmin, createTestDb, createTestMedia, TEST_ENV } from '#lib/server/db/test.js';
import { POST as connectTelegramPOST } from '../src/routes/api/connections/telegram/+server';
import { POST as verifyPOST } from '../src/routes/api/connections/[id]/verify/+server';

const VALID_TOKEN = '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ123456789';

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json' }
	});
}

describe('telegram helpers', () => {
	it('normalizes channel usernames, t.me links, and numeric chat ids', () => {
		expect(normalizeTelegramChatId('@mychannel')).toBe('@mychannel');
		expect(normalizeTelegramChatId('mychannel')).toBe('@mychannel');
		expect(normalizeTelegramChatId('https://t.me/mychannel/')).toBe('@mychannel');
		expect(normalizeTelegramChatId('t.me/my_channel_1')).toBe('@my_channel_1');
		expect(normalizeTelegramChatId('-1001234567890')).toBe('-1001234567890');
		expect(normalizeTelegramChatId('not a channel!')).toBe('');
		expect(normalizeTelegramChatId('')).toBe('');
	});

	it('validates bot tokens and builds public permalinks only when a username exists', () => {
		expect(isValidTelegramBotToken(VALID_TOKEN)).toBe(true);
		expect(isValidTelegramBotToken('bad-token')).toBe(false);
		expect(telegramPostUrl('mychannel', 42)).toBe('https://t.me/mychannel/42');
		expect(telegramPostUrl('@mychannel', 42)).toBe('https://t.me/mychannel/42');
		expect(telegramPostUrl(null, 42)).toBeUndefined();
	});

	it('marks Telegram as not taking alt text', () => {
		expect(altReaches({ platform: 'telegram', viaZernio: false }, 'image')).toBe(false);
		expect(altReaches({ platform: 'telegram', viaZernio: false }, 'video')).toBe(false);
	});
});

describe('telegramVerifyBotAndChat', () => {
	it('verifies a channel where the bot is an admin with post permission', async () => {
		const fetchImpl = vi.fn(async (input: string | URL | Request) => {
			const url = String(input);
			if (url.endsWith('/getMe')) {
				return jsonResponse({ ok: true, result: { id: 99, is_bot: true, username: 'cogbot' } });
			}
			if (url.endsWith('/getChat')) {
				return jsonResponse({
					ok: true,
					result: { id: -100555, type: 'channel', title: 'My Updates', username: 'myupdates' }
				});
			}
			if (url.endsWith('/getChatMember')) {
				return jsonResponse({
					ok: true,
					result: { status: 'administrator', can_post_messages: true }
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		}) as unknown as typeof fetch;

		const res = await telegramVerifyBotAndChat({
			botToken: VALID_TOKEN,
			chatId: '@myupdates',
			fetchImpl
		});
		expect(res).toEqual({
			chatId: '-100555',
			title: 'My Updates',
			username: 'myupdates',
			handle: '@myupdates',
			chatType: 'channel',
			botUsername: 'cogbot'
		});
	});

	it('rejects a channel when the bot lacks post permission', async () => {
		const fetchImpl = vi.fn(async (input: string | URL | Request) => {
			const url = String(input);
			if (url.endsWith('/getMe')) {
				return jsonResponse({ ok: true, result: { id: 99, is_bot: true } });
			}
			if (url.endsWith('/getChat')) {
				return jsonResponse({ ok: true, result: { id: -100555, type: 'channel', title: 'News' } });
			}
			return jsonResponse({
				ok: true,
				result: { status: 'administrator', can_post_messages: false }
			});
		}) as unknown as typeof fetch;

		await expect(
			telegramVerifyBotAndChat({ botToken: VALID_TOKEN, chatId: '-100555', fetchImpl })
		).rejects.toMatchObject({ status: 403, code: 'forbidden' });
	});
});

describe('telegramProvider', () => {
	it('validates text limits, caption limits, and media constraints', () => {
		expect(telegramProvider.validate({ text: 'Hello Telegram' })).toEqual([]);
		expect(telegramProvider.validate({ text: '' })).toEqual([
			expect.objectContaining({ code: 'empty' })
		]);
		expect(telegramProvider.validate({ text: 'a'.repeat(4097) })).toEqual([
			expect.objectContaining({ code: 'too_long' })
		]);
		expect(
			telegramProvider.validate({
				text: 'a'.repeat(1025),
				media: [{ mime: 'image/png', size: 100 }]
			})
		).toEqual([expect.objectContaining({ code: 'too_long' })]);
		expect(
			telegramProvider.validate({
				text: 'caption',
				media: [
					{ mime: 'video/mp4', size: 100 },
					{ mime: 'image/png', size: 100 }
				]
			})
		).toEqual([expect.objectContaining({ code: 'media_mix' })]);
		expect(
			telegramProvider.validate({
				text: 'big',
				media: [{ mime: 'image/jpeg', size: 11_000_000 }]
			})
		).toEqual([expect.objectContaining({ code: 'media_size' })]);
	});

	it('publishes flattened text posts with sendMessage and returns permalink for public channels', async () => {
		let sentBody: Record<string, unknown> | null = null;
		const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			expect(String(input)).toContain('/sendMessage');
			sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
			return jsonResponse({ ok: true, result: { message_id: 77 } });
		}) as unknown as typeof fetch;

		const result = await telegramProvider.publish(
			{ text: 'Part 1', thread: [{ text: 'Part 1' }, { text: 'Part 2' }] },
			{
				telegramBotToken: VALID_TOKEN,
				telegramChatId: '-100555',
				telegramChatUsername: 'myupdates'
			},
			undefined,
			fetchImpl
		);
		expect(sentBody).toEqual({ chat_id: '-100555', text: 'Part 1\n\nPart 2' });
		expect(result).toEqual({ remotePostId: '77', remoteUrl: 'https://t.me/myupdates/77' });
	});

	it('publishes single photo via sendPhoto, GIF via sendAnimation, and multiple images via sendMediaGroup', async () => {
		const methods: string[] = [];
		const fetchImpl = vi.fn(async (input: string | URL | Request) => {
			const url = String(input);
			const method = url.split('/').pop()!;
			methods.push(method);
			if (method === 'sendMediaGroup') {
				return jsonResponse({ ok: true, result: [{ message_id: 101 }, { message_id: 102 }] });
			}
			return jsonResponse({ ok: true, result: { message_id: 100 } });
		}) as unknown as typeof fetch;

		const creds = { telegramBotToken: VALID_TOKEN, telegramChatId: '-100555' };
		await telegramProvider.publish(
			{ text: 'Photo', media: [{ mime: 'image/png', bytes: new Uint8Array([1, 2]) }] },
			creds,
			undefined,
			fetchImpl
		);
		await telegramProvider.publish(
			{ text: 'Gif', media: [{ mime: 'image/gif', bytes: new Uint8Array([1, 2]) }] },
			creds,
			undefined,
			fetchImpl
		);
		const group = await telegramProvider.publish(
			{
				text: 'Album',
				media: [
					{ mime: 'image/jpeg', bytes: new Uint8Array([1]) },
					{ mime: 'image/png', bytes: new Uint8Array([2]) }
				]
			},
			creds,
			undefined,
			fetchImpl
		);
		expect(methods).toEqual(['sendPhoto', 'sendAnimation', 'sendMediaGroup']);
		expect(group.remotePostId).toBe('101');
		expect(group.remoteUrl).toBeUndefined();
	});

	it('classifies 429 retry_after as retryable rate_limited and 401 as auth', async () => {
		const rateLimitedFetch = vi.fn(async () =>
			jsonResponse(
				{
					ok: false,
					error_code: 429,
					description: 'Too Many Requests',
					parameters: { retry_after: 12 }
				},
				429
			)
		) as unknown as typeof fetch;
		try {
			await telegramProvider.publish(
				{ text: 'hi' },
				{ telegramBotToken: VALID_TOKEN, telegramChatId: '-100555' },
				undefined,
				rateLimitedFetch
			);
			expect.unreachable();
		} catch (err) {
			expect(err).toBeInstanceOf(ProviderError);
			expect((err as ProviderError).code).toBe('rate_limited');
			expect((err as ProviderError).retryAfterMs).toBe(12_000);
		}

		const authFetch = vi.fn(async () =>
			jsonResponse({ ok: false, error_code: 401, description: 'Unauthorized' }, 401)
		) as unknown as typeof fetch;
		await expect(
			telegramProvider.publish(
				{ text: 'hi' },
				{ telegramBotToken: VALID_TOKEN, telegramChatId: '-100555' },
				undefined,
				authFetch
			)
		).rejects.toMatchObject({ status: 401, code: 'auth' });
	});
});

describe('telegram send failures', () => {
	const creds = { telegramBotToken: VALID_TOKEN, telegramChatId: '-100555' };
	const send = (fetchImpl: typeof fetch) =>
		telegramProvider.publish({ text: 'hi' }, creds, undefined, fetchImpl);

	it('treats a send with no answer as possibly posted, so it is not retried', async () => {
		const dropped = vi.fn(async () => {
			throw new Error('Network connection lost.');
		}) as unknown as typeof fetch;
		await expect(send(dropped)).rejects.toMatchObject({ code: 'unconfirmed', retryable: false });
	});

	it('treats a server error or an unreadable success as possibly posted', async () => {
		const badGateway = vi.fn(
			async () => new Response('<html><title>502</title></html>', { status: 502 })
		) as unknown as typeof fetch;
		await expect(send(badGateway)).rejects.toMatchObject({ code: 'unconfirmed' });

		const garbled = vi.fn(
			async () => new Response('{"ok":tr', { status: 200 })
		) as unknown as typeof fetch;
		await expect(send(garbled)).rejects.toMatchObject({ code: 'unconfirmed' });
	});

	it('does not retry a refusal that will repeat', async () => {
		const notFound = vi.fn(async () =>
			jsonResponse({ ok: false, error_code: 400, description: 'Bad Request: chat not found' }, 400)
		) as unknown as typeof fetch;
		await expect(send(notFound)).rejects.toMatchObject({
			status: 400,
			code: 'forbidden',
			retryable: false
		});
	});

	it('leaves a lookup that fails as it was', async () => {
		const dropped = vi.fn(async () => {
			throw new Error('Network connection lost.');
		}) as unknown as typeof fetch;
		await expect(
			telegramVerifyBotAndChat({ botToken: VALID_TOKEN, chatId: '@mychannel', fetchImpl: dropped })
		).rejects.toThrow('Network connection lost.');
	});

	it('refuses a GIF inside an album', () => {
		const issues = telegramProvider.validate({
			text: 'Album',
			media: [
				{ mime: 'image/gif', bytes: new Uint8Array([1]) },
				{ mime: 'image/png', bytes: new Uint8Array([2]) }
			]
		});
		expect(issues.map((i) => i.message)).toContain(
			'Telegram cannot put a GIF in an album: post the GIF on its own'
		);
		expect(
			telegramProvider.validate({
				text: 'Gif',
				media: [{ mime: 'image/gif', bytes: new Uint8Array([1]) }]
			})
		).toEqual([]);
	});
});

describe('telegram connect and verify routes', () => {
	it('connects and verifies a Telegram channel via session', async () => {
		const { db, close } = await createTestDb();
		try {
			const admin = await createTestAdmin(db, { totpEnabled: true });
			const user = {
				id: admin.id,
				email: admin.email,
				timezone: admin.timezone,
				totpEnabled: true,
				mfaVerified: true
			};
			const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
				const url = String(input);
				if (url.endsWith('/getMe')) {
					return jsonResponse({ ok: true, result: { id: 99, is_bot: true, username: 'cogbot' } });
				}
				if (url.endsWith('/getChat')) {
					return jsonResponse({
						ok: true,
						result: { id: -100777, type: 'channel', title: 'CogSend News', username: 'cogsendnews' }
					});
				}
				if (url.endsWith('/getChatMember')) {
					return jsonResponse({
						ok: true,
						result: { status: 'administrator', can_post_messages: true }
					});
				}
				throw new Error(`Unexpected fetch: ${url}`);
			});

			const locals = {
				user,
				authMethod: 'session',
				db,
				env: TEST_ENV,
				media: createTestMedia()
			};
			const connectRes = await connectTelegramPOST({
				request: new Request('https://cogsend.example/api/connections/telegram', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ botToken: VALID_TOKEN, chatId: '@cogsendnews' })
				}),
				locals
			} as never);
			expect(connectRes.status).toBe(200);
			const connected = (await connectRes.json()) as {
				connection: { id: string; platform: string; handle: string; displayName: string };
			};
			expect(connected.connection).toMatchObject({
				platform: 'telegram',
				handle: '@cogsendnews',
				displayName: 'CogSend News'
			});

			const verifyRes = await verifyPOST({
				params: { id: connected.connection.id },
				locals
			} as never);
			expect(verifyRes.status).toBe(200);
			expect(await verifyRes.json()).toEqual({ ok: true, status: 'active' });
			fetchSpy.mockRestore();
		} finally {
			close();
		}
	});
});

describe('telegram video', () => {
	const creds = { telegramBotToken: VALID_TOKEN, telegramChatId: '-100555' };

	it('streams a stored video into sendVideo with its caption', async () => {
		const store = createTestMedia();
		const bytes = new Uint8Array(3 * 1024 * 1024);
		for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
		await store.put('v.mp4', bytes, 'video/mp4');
		const seen: { length: string | null; sent: number; form: FormData }[] = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const req = new Request(input, init);
			expect(req.url).toContain('/sendVideo');
			const body = await req.arrayBuffer();
			const form = await new Response(body, {
				headers: { 'content-type': req.headers.get('content-type') ?? '' }
			}).formData();
			seen.push({ length: req.headers.get('content-length'), sent: body.byteLength, form });
			return jsonResponse({ ok: true, result: { message_id: 77 } });
		}) as unknown as typeof fetch;

		const result = await telegramProvider.publish(
			{
				text: 'launch day\nwatch this',
				media: [{ storageKey: 'v.mp4', mime: 'video/mp4', size: bytes.length }]
			},
			creds,
			undefined,
			fetchImpl,
			{ mediaReader: store as never }
		);

		expect(result.remotePostId).toBe('77');
		const { form, length, sent } = seen[0];
		expect(form.get('chat_id')).toBe('-100555');
		expect(form.get('supports_streaming')).toBe('true');
		expect(form.get('caption')).toBe('launch day\nwatch this');
		const video = form.get('video') as File;
		expect(video.name).toBe('video.mp4');
		expect(Buffer.from(await video.arrayBuffer()).equals(Buffer.from(bytes))).toBe(true);
		expect(Number(length)).toBe(sent);
	});
});
