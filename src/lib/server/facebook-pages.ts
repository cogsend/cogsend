import { and, eq } from 'drizzle-orm';
import { FACEBOOK_MAX_CHARS } from '#lib/domain/validation/text.js';
import { encryptJson } from './crypto';
import { newId, type AppDb } from './db/client';
import { connections } from './db/schema';
import { findExistingConnection } from './oauth-callback';
import { FACEBOOK_SCOPES, type FacebookPageOption } from './providers/facebook';

export async function upsertFacebookPageConnection(input: {
	db: AppDb;
	userId: string;
	clientId: string;
	encryptionKey: string;
	page: FacebookPageOption;
}) {
	const handle = input.page.username ? `@${input.page.username}` : input.page.name;
	const encrypted = await encryptJson(
		{
			accessToken: input.page.accessToken,
			fbPageAccessToken: input.page.accessToken,
			fbPageId: input.page.id,
			fbPageUsername: input.page.username,
			clientId: input.clientId,
			// A record of the permissions CogSend knows how to request, not the
			// grant itself: a Login for Business app's grant comes from its
			// configuration and can be a subset.
			scopes: [...FACEBOOK_SCOPES]
		},
		input.encryptionKey
	);
	const meta = {
		fbPageId: input.page.id,
		fbPageUsername: input.page.username,
		maxCharacters: FACEBOOK_MAX_CHARS
	};
	const now = new Date();
	const data = {
		displayName: input.page.name,
		handle,
		avatarUrl: input.page.avatarUrl ?? null,
		credentialsEncrypted: encrypted,
		metaJson: JSON.stringify(meta),
		status: 'active' as const,
		updatedAt: now
	};
	const candidates = await input.db
		.select()
		.from(connections)
		.where(and(eq(connections.userId, input.userId), eq(connections.platform, 'facebook')));
	const existing = findExistingConnection(candidates, handle, input.page.id, 'fbPageId');
	if (existing) {
		await input.db.update(connections).set(data).where(eq(connections.id, existing.id));
	} else {
		await input.db.insert(connections).values({
			id: newId(),
			userId: input.userId,
			platform: 'facebook',
			...data,
			createdAt: now
		});
	}
}
