import { and, eq } from 'drizzle-orm';
import type { RequestHandler } from './$types';
import { isZernioConnection } from '#lib/domain/zernio.js';
import { decryptJson, encryptJson } from '#lib/server/crypto.js';
import { first, parseJson } from '#lib/server/db/client.js';
import { connections } from '#lib/server/db/schema.js';
import { fail, handleError, ok } from '#lib/server/http.js';
import {
	blueskyCreateSession,
	facebookVerifyPage,
	getProvider,
	instagramVerify,
	linkedinVerify,
	linkedinVerifyOrganization,
	ProviderError,
	telegramVerifyBotAndChat,
	threadsVerify,
	xVerify,
	youtubeVerify,
	type ConnectionCredentials
} from '#lib/server/providers/index.js';
import {
	mastodonInstanceLimits,
	mastodonVerifyCredentials
} from '#lib/server/providers/mastodon.js';
import { classifyProviderError } from '#lib/server/providers/types.js';
import { isLocalAppUrl } from '#lib/domain/app-url.js';
import { xLimitFor, type XLimitMeta } from '#lib/domain/x-limits.js';
import { requireSession } from '#lib/server/require.js';
import { isZernioAccountDead, listAccounts } from '#lib/server/zernio.js';

export const POST: RequestHandler = async ({ params, locals }) => {
	const { id } = params;
	// Authorisation and ownership are settled before any write: a 401/403 from
	// these gates is a credentials problem, never a provider auth failure, and
	// must not reach the expiry write at the bottom of this handler.
	let conn: typeof connections.$inferSelect | undefined;
	try {
		// Session-only: this route refreshes and persists credentials, which is
		// the same class of action as connecting or disconnecting an account —
		// and docs/api.md promises a key cannot rotate credentials. `requireScope`
		// is deliberately not used: a session has no scopes to check.
		const user = requireSession(locals.user, locals.authMethod);
		conn = await first(
			locals.db
				.select()
				.from(connections)
				.where(and(eq(connections.id, id), eq(connections.userId, user.id)))
		);
	} catch (err) {
		return handleError(err);
	}
	if (!conn) return fail('Not found', 404);
	// Tombstoned rows are archive-only: credentials are wiped, so a
	// verify must go through a fresh connect (which revives the row).
	if (conn.status === 'disconnected') {
		return fail('Account disconnected — reconnect to verify', 409);
	}
	// Ownership is proven above, so every write carries the owner filter too.
	const owned = and(eq(connections.id, id), eq(connections.userId, conn.userId));

	try {
		const creds = await decryptJson<ConnectionCredentials>(
			conn.credentialsEncrypted,
			locals.env.APP_ENCRYPTION_KEY
		);

		if (isZernioConnection(conn.metaJson)) {
			const meta = parseJson<{ zernioAccountId?: string; zernioProfileId?: string }>(
				conn.metaJson,
				{}
			);
			let account;
			try {
				account = (
					await listAccounts({ apiKey: creds.zernioApiKey ?? '', profileId: meta.zernioProfileId })
				).find((a) => a._id === (creds.zernioAccountId ?? meta.zernioAccountId));
			} catch (err) {
				if (err instanceof ProviderError && err.code === 'auth') {
					await locals.db
						.update(connections)
						.set({ status: 'expired', updatedAt: new Date() })
						.where(owned);
					return fail(
						'Zernio rejected the stored API key — import the account again with a new key',
						401
					);
				}
				// Transient (429/5xx/network): keep the status, like Mastodon.
				return fail('Zernio verify temporarily unavailable', 502);
			}
			if (!account || isZernioAccountDead(account)) {
				await locals.db
					.update(connections)
					.set({ status: 'expired', updatedAt: new Date() })
					.where(owned);
				return fail('Reconnect this account in Zernio, then check again', 401);
			}
			const handle = (account.username ?? '').replace(/^@/, '').trim() || conn.handle;
			await locals.db
				.update(connections)
				.set({
					status: 'active',
					handle,
					displayName: account.displayName?.trim() || conn.displayName,
					avatarUrl: account.profilePicture || conn.avatarUrl,
					updatedAt: new Date()
				})
				.where(owned);
			return ok({ ok: true, status: 'active' });
		} else if (conn.platform === 'bluesky') {
			const session = await blueskyCreateSession(
				creds.handle || conn.handle || '',
				creds.appPassword || '',
				creds.pdsHost || 'https://bsky.social'
			);
			await locals.db
				.update(connections)
				.set({
					status: 'active',
					handle: session.handle || conn.handle,
					displayName: session.displayName || conn.displayName,
					avatarUrl: session.avatarUrl || conn.avatarUrl,
					credentialsEncrypted: await encryptJson(
						{ ...creds, ...session },
						locals.env.APP_ENCRYPTION_KEY
					),
					updatedAt: new Date()
				})
				.where(owned);
		} else if (conn.platform === 'linkedin') {
			// Try a refresh first: expired-but-refreshable tokens verify without
			// forcing a manual reconnect. Auth rejection expires the row;
			// transients fall through to verify with the current token.
			let checkCreds = creds;
			const refresher = getProvider('linkedin').refreshIfNeeded;
			if (refresher) {
				try {
					const refreshed = await refresher(creds);
					if (refreshed.accessToken && refreshed.accessToken !== creds.accessToken) {
						checkCreds = refreshed;
						await locals.db
							.update(connections)
							.set({
								credentialsEncrypted: await encryptJson(refreshed, locals.env.APP_ENCRYPTION_KEY),
								updatedAt: new Date()
							})
							.where(owned);
					}
				} catch (err) {
					if ((err as { status?: number } | null)?.status === 401) {
						await locals.db
							.update(connections)
							.set({ status: 'expired', updatedAt: new Date() })
							.where(owned);
						return fail('Token expired — reconnect', 401);
					}
				}
			}
			const meta = parseJson<Record<string, unknown>>(conn.metaJson, {});
			if (typeof meta.organizationUrn === 'string' && typeof meta.organizationId === 'string') {
				// A page connection proves itself through the page's own profile:
				// its token carries no identity scopes for the member userinfo call.
				const info = await linkedinVerifyOrganization(
					checkCreds.accessToken ?? '',
					meta.organizationId
				);
				await locals.db
					.update(connections)
					.set({
						status: 'active',
						displayName: info.name || conn.displayName,
						handle: info.vanityName || conn.handle,
						// Backfill: rows connected before the logo fix carry no
						// avatar, and a soft-failed profile keeps the stored one.
						avatarUrl: info.avatarUrn ?? conn.avatarUrl,
						updatedAt: new Date()
					})
					.where(owned);
			} else {
				const info = await linkedinVerify(checkCreds);
				await locals.db
					.update(connections)
					.set({
						status: 'active',
						displayName: info.displayName || conn.displayName,
						avatarUrl: info.avatarUrl || conn.avatarUrl,
						handle: info.handle || conn.handle,
						updatedAt: new Date()
					})
					.where(owned);
			}
		} else if (conn.platform === 'threads') {
			let checkCreds = creds;
			const refresher = getProvider('threads').refreshIfNeeded;
			if (refresher) {
				try {
					const refreshed = await refresher(creds);
					if (refreshed.accessToken && refreshed.accessToken !== creds.accessToken) {
						checkCreds = refreshed;
						await locals.db
							.update(connections)
							.set({
								credentialsEncrypted: await encryptJson(refreshed, locals.env.APP_ENCRYPTION_KEY),
								updatedAt: new Date()
							})
							.where(owned);
					}
				} catch (err) {
					if ((err as { status?: number } | null)?.status === 401) {
						await locals.db
							.update(connections)
							.set({ status: 'expired', updatedAt: new Date() })
							.where(owned);
						return fail('Token expired — reconnect', 401);
					}
				}
			}
			const info = await threadsVerify(checkCreds);
			// Persist the resolved username into creds so permalinks keep working
			// even for rows connected before the profile fix (numeric fallback).
			const resolvedUsername = info.handle?.replace(/^@/, '').trim();
			const needsCredsUsername =
				resolvedUsername &&
				resolvedUsername !== checkCreds.threadsUsername &&
				checkCreds.threadsUserId &&
				resolvedUsername !== checkCreds.threadsUserId;
			// /me can report a different user id than the one stored at
			// connect time (the OAuth user_id Meta then refuses to publish
			// to). Persist the healed id so Verify alone repairs the row.
			const needsCredsUserId = Boolean(info.userId) && info.userId !== checkCreds.threadsUserId;
			const credsPatch = {
				...(needsCredsUsername ? { threadsUsername: resolvedUsername } : {}),
				...(needsCredsUserId && info.userId ? { threadsUserId: info.userId } : {})
			};
			await locals.db
				.update(connections)
				.set({
					status: 'active',
					displayName: info.displayName || conn.displayName,
					avatarUrl: info.avatarUrl || conn.avatarUrl,
					handle: info.handle || conn.handle,
					...(Object.keys(credsPatch).length
						? {
								credentialsEncrypted: await encryptJson(
									{ ...checkCreds, ...credsPatch },
									locals.env.APP_ENCRYPTION_KEY
								)
							}
						: {}),
					updatedAt: new Date()
				})
				.where(owned);
		} else if (conn.platform === 'instagram') {
			let checkCreds = creds;
			try {
				const refreshed = await getProvider('instagram').refreshIfNeeded!(creds);
				if (refreshed.accessToken && refreshed.accessToken !== creds.accessToken) {
					checkCreds = refreshed;
					await locals.db
						.update(connections)
						.set({
							credentialsEncrypted: await encryptJson(refreshed, locals.env.APP_ENCRYPTION_KEY),
							updatedAt: new Date()
						})
						.where(owned);
				}
			} catch (err) {
				if ((err as { status?: number } | null)?.status === 401) {
					await locals.db
						.update(connections)
						.set({ status: 'expired', updatedAt: new Date() })
						.where(owned);
					return fail('Token expired — reconnect', 401);
				}
			}
			const info = await instagramVerify(checkCreds);
			const meta = parseJson<Record<string, unknown>>(conn.metaJson, {});
			// A reconnect finds this account again by meta.igUserId.
			const metaChanged = Boolean(info.userId && meta.igUserId !== info.userId);
			const credsPatch = {
				...(info.userId && info.userId !== checkCreds.igUserId ? { igUserId: info.userId } : {}),
				...(info.username && info.username !== checkCreds.igUsername
					? { igUsername: info.username }
					: {})
			};
			await locals.db
				.update(connections)
				.set({
					status: 'active',
					displayName: info.displayName || conn.displayName,
					avatarUrl: info.avatarUrl || conn.avatarUrl,
					handle: info.handle || conn.handle,
					...(metaChanged ? { metaJson: JSON.stringify({ ...meta, igUserId: info.userId }) } : {}),
					...(Object.keys(credsPatch).length
						? {
								credentialsEncrypted: await encryptJson(
									{ ...checkCreds, ...credsPatch },
									locals.env.APP_ENCRYPTION_KEY
								)
							}
						: {}),
					updatedAt: new Date()
				})
				.where(owned);
		} else if (conn.platform === 'x') {
			let checkCreds = creds;
			const refresher = getProvider('x').refreshIfNeeded;
			if (refresher) {
				try {
					const refreshed = await refresher(creds);
					if (refreshed.accessToken && refreshed.accessToken !== creds.accessToken) {
						checkCreds = refreshed;
						await locals.db
							.update(connections)
							.set({
								credentialsEncrypted: await encryptJson(refreshed, locals.env.APP_ENCRYPTION_KEY),
								updatedAt: new Date()
							})
							.where(owned);
					}
				} catch (err) {
					if ((err as { status?: number } | null)?.status === 401) {
						await locals.db
							.update(connections)
							.set({ status: 'expired', updatedAt: new Date() })
							.where(owned);
						return fail('Token expired — reconnect', 401);
					}
				}
			}
			const info = await xVerify(checkCreds);
			const resolvedUsername = info.handle?.replace(/^@/, '').trim();
			const needsCredsUsername =
				resolvedUsername &&
				resolvedUsername !== checkCreds.xUsername &&
				checkCreds.xUserId &&
				resolvedUsername !== checkCreds.xUserId;
			// A plan bought or cancelled since connecting shows up here. X leaves
			// the field out for some tokens, and then the stored answer stands.
			const meta = parseJson<Record<string, unknown> & XLimitMeta>(conn.metaJson, {});
			const detected = info.subscriptionType
				? { ...meta, xSubscription: info.subscriptionType }
				: null;
			await locals.db
				.update(connections)
				.set({
					status: 'active',
					displayName: info.displayName || conn.displayName,
					avatarUrl: info.avatarUrl || conn.avatarUrl,
					handle: info.handle || conn.handle,
					...(detected
						? { metaJson: JSON.stringify({ ...detected, maxCharacters: xLimitFor(detected) }) }
						: {}),
					...(needsCredsUsername
						? {
								credentialsEncrypted: await encryptJson(
									{ ...checkCreds, xUsername: resolvedUsername },
									locals.env.APP_ENCRYPTION_KEY
								)
							}
						: {}),
					updatedAt: new Date()
				})
				.where(owned);
		} else if (conn.platform === 'mastodon') {
			if (!creds.instanceUrl || !creds.accessToken) {
				await locals.db
					.update(connections)
					.set({ status: 'expired', updatedAt: new Date() })
					.where(owned);
				return fail('Mastodon credentials incomplete — reconnect', 401);
			}
			// Re-normalizes and re-blocks the stored instance (fail closed on a
			// poisoned row) and re-checks every redirect hop, like publishing does.
			const res = await mastodonVerifyCredentials(
				creds.instanceUrl,
				creds.accessToken,
				undefined,
				isLocalAppUrl(locals.env.APP_URL)
			);
			await res.body?.cancel().catch(() => {});
			if (res.status === 401) {
				await locals.db
					.update(connections)
					.set({ status: 'expired', updatedAt: new Date() })
					.where(owned);
				return fail('Mastodon token expired — reconnect', 401);
			}
			if (res.status === 403) return fail('Mastodon refused this account', 403);
			if (!res.ok) {
				// Transient (429/5xx/network): keep status, report 502 so the UI
				// does not flap a healthy connection to `expired`.
				return fail('Mastodon verify temporarily unavailable', 502);
			}
			// The instance's limits can change under the account (an admin raises
			// the video size), and the composer checks against what is stored.
			const limits = await mastodonInstanceLimits(
				creds.instanceUrl,
				undefined,
				isLocalAppUrl(locals.env.APP_URL)
			).catch(() => null);
			await locals.db
				.update(connections)
				.set({
					status: 'active',
					...(limits
						? { metaJson: JSON.stringify({ ...parseJson(conn.metaJson, {}), ...limits }) }
						: {}),
					updatedAt: new Date()
				})
				.where(owned);
		} else if (conn.platform === 'facebook') {
			const pageToken = creds.fbPageAccessToken ?? creds.accessToken;
			const meta = parseJson<Record<string, unknown>>(conn.metaJson, {});
			const pageId =
				creds.fbPageId ?? (typeof meta.fbPageId === 'string' ? meta.fbPageId : undefined);
			if (!pageToken || !pageId) {
				await locals.db
					.update(connections)
					.set({ status: 'expired', updatedAt: new Date() })
					.where(owned);
				return fail('Facebook Page credentials incomplete — reconnect page', 401);
			}
			const info = await facebookVerifyPage({ pageId, pageAccessToken: pageToken });
			const handle = info.username ? `@${info.username}` : info.name;
			const nextMeta = {
				...meta,
				fbPageId: info.id,
				...(info.username ? { fbPageUsername: info.username } : {})
			};
			await locals.db
				.update(connections)
				.set({
					status: 'active',
					displayName: info.name || conn.displayName,
					handle: handle || conn.handle,
					avatarUrl: info.avatarUrl || conn.avatarUrl,
					metaJson: JSON.stringify(nextMeta),
					updatedAt: new Date()
				})
				.where(owned);
		} else if (conn.platform === 'youtube') {
			let checkCreds = creds;
			const refresher = getProvider('youtube').refreshIfNeeded;
			if (refresher) {
				try {
					const refreshed = await refresher(creds);
					if (refreshed.accessToken && refreshed.accessToken !== creds.accessToken) {
						checkCreds = refreshed;
						await locals.db
							.update(connections)
							.set({
								credentialsEncrypted: await encryptJson(refreshed, locals.env.APP_ENCRYPTION_KEY),
								updatedAt: new Date()
							})
							.where(owned);
					}
				} catch (err) {
					if (err instanceof ProviderError && err.code === 'auth') {
						await locals.db
							.update(connections)
							.set({ status: 'expired', updatedAt: new Date() })
							.where(owned);
						return fail('YouTube token expired — reconnect channel', 401);
					}
				}
			}
			const info = await youtubeVerify(checkCreds);
			const meta = parseJson<Record<string, unknown>>(conn.metaJson, {});
			await locals.db
				.update(connections)
				.set({
					status: 'active',
					displayName: info.displayName || conn.displayName,
					handle: info.handle || conn.handle,
					avatarUrl: info.avatarUrl || conn.avatarUrl,
					metaJson: JSON.stringify({ ...meta, youtubeChannelId: info.channelId }),
					updatedAt: new Date()
				})
				.where(owned);
		} else if (conn.platform === 'telegram') {
			if (!creds.telegramBotToken || !creds.telegramChatId) {
				await locals.db
					.update(connections)
					.set({ status: 'expired', updatedAt: new Date() })
					.where(owned);
				return fail('Telegram credentials incomplete — reconnect channel', 401);
			}
			const info = await telegramVerifyBotAndChat({
				botToken: creds.telegramBotToken,
				chatId: creds.telegramChatId
			});
			const meta = parseJson<Record<string, unknown>>(conn.metaJson, {});
			const nextMeta = {
				...meta,
				telegramChatId: info.chatId,
				...(info.username ? { telegramChatUsername: info.username } : {})
			};
			await locals.db
				.update(connections)
				.set({
					status: 'active',
					displayName: info.title || conn.displayName,
					handle: info.handle || conn.handle,
					metaJson: JSON.stringify(nextMeta),
					credentialsEncrypted: await encryptJson(
						{
							...creds,
							telegramChatId: info.chatId,
							...(info.username ? { telegramChatUsername: info.username } : {})
						},
						locals.env.APP_ENCRYPTION_KEY
					),
					updatedAt: new Date()
				})
				.where(owned);
		} else {
			return fail(`Unsupported platform: ${conn.platform}`, 400);
		}
		return ok({ ok: true, status: 'active' });
	} catch (err) {
		// Only a rejected credential expires the connection. A 403 is a refusal
		// of an accepted one, as in publishing, and transients (network, 5xx, bad
		// stored instance) keep their status so a blip cannot flap a healthy
		// connection to `expired`. Meta reports a dead token as a 400 with code
		// 190, so the typed code counts, not only the HTTP status.
		const { code, status } = classifyProviderError(err);
		if (code === 'auth' || (code === undefined && status === 401)) {
			await locals.db
				.update(connections)
				.set({ status: 'expired', updatedAt: new Date() })
				.where(owned);
			return fail(err instanceof Error ? err.message : 'Unauthorized', 401);
		}
		return handleError(err);
	}
};
