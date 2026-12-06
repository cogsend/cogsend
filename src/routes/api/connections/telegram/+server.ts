import { and, eq } from 'drizzle-orm';
import type { RequestHandler } from './$types';
import { encryptJson } from '#lib/server/crypto.js';
import { newId } from '#lib/server/db/client.js';
import { connections } from '#lib/server/db/schema.js';
import { fail, handleError, ok } from '#lib/server/http.js';
import { findExistingConnection } from '#lib/server/oauth-callback.js';
import { ProviderError, telegramVerifyBotAndChat } from '#lib/server/providers/index.js';
import { requireSession } from '#lib/server/require.js';

export const POST: RequestHandler = async ({ request, locals }) => {
	try {
		const user = requireSession(locals.user, locals.authMethod);
		const body = await request.json().catch(() => null);
		if (!body || typeof body !== 'object') return fail('Invalid JSON body', 400);
		const botToken = String((body as { botToken?: unknown }).botToken || '').trim();
		const chatId = String((body as { chatId?: unknown }).chatId || '').trim();
		if (!botToken || !chatId) return fail('botToken and chatId required');

		let verified: Awaited<ReturnType<typeof telegramVerifyBotAndChat>>;
		try {
			verified = await telegramVerifyBotAndChat({ botToken, chatId });
		} catch (err) {
			if (
				err instanceof ProviderError &&
				(err.status === 400 || err.status === 401 || err.status === 403)
			) {
				return fail(err.message, 400);
			}
			throw err;
		}

		const encrypted = await encryptJson(
			{
				telegramBotToken: botToken,
				telegramChatId: verified.chatId,
				...(verified.username ? { telegramChatUsername: verified.username } : {})
			},
			locals.env.APP_ENCRYPTION_KEY
		);

		const existing = findExistingConnection(
			await locals.db
				.select()
				.from(connections)
				.where(and(eq(connections.userId, user.id), eq(connections.platform, 'telegram'))),
			verified.handle,
			verified.chatId,
			'telegramChatId'
		);

		const now = new Date();
		const data = {
			displayName: verified.title,
			handle: verified.handle,
			avatarUrl: null,
			credentialsEncrypted: encrypted,
			metaJson: JSON.stringify({
				telegramChatId: verified.chatId,
				...(verified.username ? { telegramChatUsername: verified.username } : {})
			}),
			status: 'active',
			updatedAt: now
		};

		const connection = existing
			? (
					await locals.db
						.update(connections)
						.set(data)
						.where(eq(connections.id, existing.id))
						.returning()
				)[0]
			: (
					await locals.db
						.insert(connections)
						.values({
							id: newId(),
							userId: user.id,
							platform: 'telegram',
							...data,
							createdAt: now
						})
						.returning()
				)[0];

		return ok({
			connection: {
				id: connection.id,
				platform: connection.platform,
				handle: connection.handle,
				displayName: connection.displayName,
				status: connection.status
			}
		});
	} catch (err) {
		return handleError(err);
	}
};
