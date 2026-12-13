import { TELEGRAM_MAX_IMAGE_BYTES, TELEGRAM_MAX_IMAGES } from '#lib/domain/media-limits.js';
import {
	TELEGRAM_MAX_CAPTION_CHARS,
	TELEGRAM_MAX_CHARS,
	validateTelegramText
} from '#lib/domain/validation/text.js';
import { singlePost } from './flatten';
import { providerFetch } from './timed-fetch';
import type {
	ConnectionCredentials,
	ConnectionMeta,
	FetchLike,
	MediaAttachment,
	NormalizedPost,
	PlatformProvider,
	PublishResult,
	ValidationIssue
} from './types';
import { mediaByteLength, ProviderError, unconfirmedPostError } from './types';
import { requireMediaReader, storedVideoSize, videoValidation } from './video';

export { TELEGRAM_MAX_CHARS, TELEGRAM_MAX_CAPTION_CHARS } from '#lib/domain/validation/text.js';
export { TELEGRAM_MAX_IMAGE_BYTES, TELEGRAM_MAX_IMAGES } from '#lib/domain/media-limits.js';

const TELEGRAM_API_BASE = 'https://api.telegram.org';
const BOT_TOKEN_RE = /^\d+:[A-Za-z0-9_-]{20,}$/;
const NUMERIC_CHAT_ID_RE = /^-?\d+$/;
const USERNAME_RE = /^@?[A-Za-z][A-Za-z0-9_]{3,}$/;

export function isValidTelegramBotToken(token: string): boolean {
	return BOT_TOKEN_RE.test(token.trim());
}

/**
 * Normalize a channel/chat input: accepts `@channel`, `channel`,
 * `https://t.me/channel`, or a numeric chat ID such as `-1001234567890`.
 */
export function normalizeTelegramChatId(raw: string): string {
	const trimmed = raw.trim();
	if (!trimmed) return '';
	if (NUMERIC_CHAT_ID_RE.test(trimmed)) return trimmed;
	const urlMatch = /^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/([A-Za-z][A-Za-z0-9_]{3,})\/?$/i.exec(
		trimmed
	);
	if (urlMatch) return `@${urlMatch[1]}`;
	if (USERNAME_RE.test(trimmed)) {
		return trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
	}
	return '';
}

export function telegramPostUrl(
	username: string | null | undefined,
	messageId: number | string | null | undefined
): string | undefined {
	const clean = (username ?? '').replace(/^@/, '').trim();
	if (!clean || !messageId) return undefined;
	return `https://t.me/${encodeURIComponent(clean)}/${encodeURIComponent(String(messageId))}`;
}

interface TelegramApiResponse<T> {
	ok: boolean;
	result?: T;
	error_code?: number;
	description?: string;
	parameters?: { retry_after?: number };
}

/**
 * `createsPost` marks a call that sends a message. The Bot API takes no
 * idempotency key, so when such a call gets no clear answer the message may
 * already be in the channel, and an automatic retry would post it twice.
 */
async function callTelegram<T>(
	botToken: string,
	method: string,
	init: RequestInit,
	fetchImpl: FetchLike,
	createsPost = false
): Promise<T> {
	const token = botToken.trim();
	if (!isValidTelegramBotToken(token)) {
		throw new ProviderError('Invalid Telegram bot token', { status: 401, code: 'auth' });
	}
	let res: Response;
	try {
		res = await fetchImpl(`${TELEGRAM_API_BASE}/bot${token}/${method}`, init);
	} catch (err) {
		if (createsPost) throw unconfirmedPostError('Telegram', err);
		throw err;
	}
	const rawText = await res.text().catch(() => '');
	let parsed: TelegramApiResponse<T> | null;
	try {
		parsed = rawText ? (JSON.parse(rawText) as TelegramApiResponse<T>) : null;
	} catch {
		parsed = null;
	}

	if (res.ok && parsed?.ok && parsed.result !== undefined) {
		return parsed.result;
	}

	const status = parsed?.error_code ?? res.status;
	const description = parsed?.description?.trim() || `Telegram API error (${status})`;
	const detail = rawText.slice(0, 600);

	// Telegram answers a refusal with `ok: false`; a success it did not spell out, or a
	// server error, says nothing about whether the message went out.
	if (createsPost && ((res.ok && parsed?.ok !== false) || status >= 500)) {
		throw unconfirmedPostError('Telegram', new Error(`${description}: ${detail}`));
	}

	if (status === 401) {
		throw new ProviderError(`Telegram rejected the bot token (${description})`, {
			status: 401,
			code: 'auth',
			detail
		});
	}
	if (status === 403) {
		throw new ProviderError(description, { status: 403, code: 'forbidden', detail });
	}
	if (status === 429) {
		const retryAfter = parsed?.parameters?.retry_after;
		const retryAfterMs =
			typeof retryAfter === 'number' && retryAfter > 0 ? retryAfter * 1000 : undefined;
		throw new ProviderError(description, {
			status: 429,
			code: 'rate_limited',
			retryAfterMs,
			detail
		});
	}
	if (status >= 500) {
		throw new ProviderError(description, { status, code: 'upstream', detail });
	}
	// Any other refusal ("chat not found", a bad file) repeats on every retry.
	throw new ProviderError(description, { status, code: 'forbidden', detail });
}

interface TelegramUser {
	id: number;
	is_bot: boolean;
	username?: string;
}

interface TelegramChat {
	id: number;
	type: string;
	title?: string;
	username?: string;
}

interface TelegramChatMember {
	status: string;
	can_post_messages?: boolean;
}

export interface TelegramVerifiedChannel {
	chatId: string;
	title: string;
	username: string | null;
	handle: string;
	chatType: string;
	botUsername: string | null;
}

/**
 * Verify a bot token and channel/chat, and confirm the bot can post to it.
 */
export async function telegramVerifyBotAndChat(args: {
	botToken: string;
	chatId: string;
	fetchImpl?: FetchLike;
}): Promise<TelegramVerifiedChannel> {
	const fetchImpl = args.fetchImpl ?? providerFetch;
	const normalizedChat = normalizeTelegramChatId(args.chatId);
	if (!normalizedChat) {
		throw new ProviderError(
			'Enter a Telegram channel @username, t.me link, or numeric chat ID (like -100…)',
			{ status: 400 }
		);
	}

	const me = await callTelegram<TelegramUser>(args.botToken, 'getMe', { method: 'GET' }, fetchImpl);
	const chat = await callTelegram<TelegramChat>(
		args.botToken,
		'getChat',
		{
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ chat_id: normalizedChat })
		},
		fetchImpl
	);

	if (chat.type === 'channel' || chat.type === 'supergroup' || chat.type === 'group') {
		const member = await callTelegram<TelegramChatMember>(
			args.botToken,
			'getChatMember',
			{
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ chat_id: chat.id, user_id: me.id })
			},
			fetchImpl
		);
		if (chat.type === 'channel') {
			const isAdmin = member.status === 'administrator' || member.status === 'creator';
			if (!isAdmin || member.can_post_messages === false) {
				throw new ProviderError(
					'Add this bot as an administrator of the channel with "Post Messages" permission',
					{ status: 403, code: 'forbidden' }
				);
			}
		} else if (member.status === 'left' || member.status === 'kicked') {
			throw new ProviderError('Add this bot to the chat before connecting it', {
				status: 403,
				code: 'forbidden'
			});
		}
	}

	const username = chat.username?.replace(/^@/, '').trim() || null;
	const title = chat.title?.trim() || (username ? `@${username}` : String(chat.id));
	return {
		chatId: String(chat.id),
		title,
		username,
		handle: username ? `@${username}` : String(chat.id),
		chatType: chat.type,
		botUsername: me.username ?? null
	};
}

function extForMime(mime: string): string {
	const m = mime.toLowerCase();
	if (m === 'image/png') return 'png';
	if (m === 'image/webp') return 'webp';
	if (m === 'image/gif') return 'gif';
	if (m === 'video/mp4') return 'mp4';
	return 'jpg';
}

function toBlob(bytes: Uint8Array, mime: string): Blob {
	return new Blob(
		[bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer],
		{
			type: mime
		}
	);
}

async function readStreamBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		if (value) {
			chunks.push(value);
			total += value.byteLength;
		}
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

interface TelegramMessage {
	message_id: number;
}

export const telegramProvider: PlatformProvider = {
	id: 'telegram',
	capabilities: {
		maxImages: TELEGRAM_MAX_IMAGES,
		maxImageBytes: TELEGRAM_MAX_IMAGE_BYTES,
		supportsCW: false,
		supportsVisibility: false,
		supportsThreads: false
	},

	validate(content: NormalizedPost): ValidationIssue[] {
		const flat = singlePost(content);
		const media = flat.media ?? [];
		const text = flat.text ?? '';
		const issues: ValidationIssue[] = [];

		if (!text.trim() && media.length === 0) {
			issues.push({ field: 'text', message: 'Post text or media is required', code: 'empty' });
		}

		const maxChars = media.length > 0 ? TELEGRAM_MAX_CAPTION_CHARS : TELEGRAM_MAX_CHARS;
		const textCheck = validateTelegramText(text, maxChars);
		if (!textCheck.ok) {
			issues.push({
				field: 'text',
				message:
					media.length > 0
						? `Telegram media captions are limited to ${TELEGRAM_MAX_CAPTION_CHARS} characters (${textCheck.length} used)`
						: textCheck.message || `Telegram max ${TELEGRAM_MAX_CHARS} characters`,
				code: 'too_long'
			});
		}

		const videos = media.filter((m) => (m.mime || '').toLowerCase().startsWith('video/'));
		const images = media.filter((m) => !(m.mime || '').toLowerCase().startsWith('video/'));
		if (videos.length > 1 || (videos.length > 0 && images.length > 0)) {
			issues.push({
				field: 'media',
				message: 'Telegram takes either one video or up to 10 images per post',
				code: 'media_mix'
			});
		}
		// sendMediaGroup takes photos, videos and documents, not animations.
		if (images.length > 1 && images.some((m) => (m.mime || '').toLowerCase() === 'image/gif')) {
			issues.push({
				field: 'media',
				message: 'Telegram cannot put a GIF in an album: post the GIF on its own',
				code: 'media_mix'
			});
		}
		if (images.length > TELEGRAM_MAX_IMAGES) {
			issues.push({
				field: 'media',
				message: `Telegram takes up to ${TELEGRAM_MAX_IMAGES} images per post`,
				code: 'media_limit'
			});
		}
		for (const img of images) {
			const size = mediaByteLength(img);
			if (size > TELEGRAM_MAX_IMAGE_BYTES) {
				issues.push({
					field: 'media',
					message: `Image exceeds Telegram's ${TELEGRAM_MAX_IMAGE_BYTES / 1_000_000}MB limit`,
					code: 'media_size'
				});
			}
		}
		if (videos.length === 1 && images.length === 0) {
			issues.push(...videoValidation('telegram', media, undefined, 'media'));
		}

		return issues;
	},

	async publish(
		content: NormalizedPost,
		creds: ConnectionCredentials,
		meta: ConnectionMeta | undefined,
		fetchImpl: FetchLike = providerFetch,
		opts?: { mediaReader?: import('./types').MediaReader }
	): Promise<PublishResult> {
		const botToken = creds.telegramBotToken?.trim();
		const chatId = creds.telegramChatId?.trim() || meta?.telegramChatId?.trim();
		if (!botToken || !chatId) {
			throw new ProviderError('Telegram credentials incomplete — reconnect channel', {
				status: 401,
				code: 'auth'
			});
		}

		const flat = singlePost(content);
		const text = flat.text ?? '';
		const media = flat.media ?? [];
		const username = creds.telegramChatUsername || meta?.telegramChatUsername;

		if (media.length === 0) {
			const msg = await callTelegram<TelegramMessage>(
				botToken,
				'sendMessage',
				{
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ chat_id: chatId, text })
				},
				fetchImpl,
				true
			);
			return {
				remotePostId: String(msg.message_id),
				remoteUrl: telegramPostUrl(username, msg.message_id)
			};
		}

		const videos = media.filter((m) => (m.mime || '').toLowerCase().startsWith('video/'));
		if (videos.length === 1) {
			const video = videos[0];
			let videoBytes = video.bytes;
			if (!videoBytes) {
				const reader = requireMediaReader(opts?.mediaReader);
				const size = await storedVideoSize(reader, video.storageKey!);
				if (size > 50_000_000) {
					throw new ProviderError('Telegram Bot API takes videos up to 50 MB', { status: 400 });
				}
				const opened = await reader.open(video.storageKey!);
				if (!opened) throw new ProviderError('Stored video missing', { status: 404 });
				videoBytes = await readStreamBytes(opened.body);
			}
			const form = new FormData();
			form.set('chat_id', chatId);
			form.set('supports_streaming', 'true');
			if (text) form.set('caption', text);
			form.set('video', toBlob(videoBytes, video.mime || 'video/mp4'), 'video.mp4');
			const msg = await callTelegram<TelegramMessage>(
				botToken,
				'sendVideo',
				{ method: 'POST', body: form },
				fetchImpl,
				true
			);
			return {
				remotePostId: String(msg.message_id),
				remoteUrl: telegramPostUrl(username, msg.message_id)
			};
		}

		const requireBytes = (m: MediaAttachment): Uint8Array => {
			if (!m.bytes) throw new Error('Media requires bytes');
			return m.bytes;
		};

		if (media.length === 1) {
			const img = media[0];
			const isGif = (img.mime || '').toLowerCase() === 'image/gif';
			const form = new FormData();
			form.set('chat_id', chatId);
			if (text) form.set('caption', text);
			const field = isGif ? 'animation' : 'photo';
			form.set(field, toBlob(requireBytes(img), img.mime), `media.${extForMime(img.mime)}`);
			const msg = await callTelegram<TelegramMessage>(
				botToken,
				isGif ? 'sendAnimation' : 'sendPhoto',
				{ method: 'POST', body: form },
				fetchImpl,
				true
			);
			return {
				remotePostId: String(msg.message_id),
				remoteUrl: telegramPostUrl(username, msg.message_id)
			};
		}

		const form = new FormData();
		form.set('chat_id', chatId);
		const descriptors = media.map((img, i) => {
			const field = `file${i}`;
			form.set(field, toBlob(requireBytes(img), img.mime), `${field}.${extForMime(img.mime)}`);
			return {
				type: 'photo',
				media: `attach://${field}`,
				...(i === 0 && text ? { caption: text } : {})
			};
		});
		form.set('media', JSON.stringify(descriptors));
		const msgs = await callTelegram<TelegramMessage[]>(
			botToken,
			'sendMediaGroup',
			{ method: 'POST', body: form },
			fetchImpl,
			true
		);
		const firstId = msgs[0]?.message_id;
		return {
			remotePostId: firstId !== undefined ? String(firstId) : undefined,
			remoteUrl: telegramPostUrl(username, firstId)
		};
	}
};
