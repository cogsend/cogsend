import { ZERNIO_API_BASE, ZERNIO_PLATFORMS } from '#lib/domain/zernio.js';
import { ProviderError, type FetchLike } from './providers/types';
import { providerFetch } from './providers/timed-fetch';

export interface ZernioProfile {
	id: string;
	name: string;
	isDefault?: boolean;
}

export interface ZernioAccount {
	id: string;
	platform: string;
	profileId: string;
	username?: string;
	displayName?: string | null;
	profilePicture?: string | null;
	isActive?: boolean;
	needsReconnection?: boolean;
	isEnabled?: boolean;
}

export interface ZernioPlatformEntry {
	platform: string;
	accountId: string;
	status?: string;
	platformPostId?: string | null;
	platformPostUrl?: string | null;
	error?: { message?: string; category?: string | null } | null;
}

export interface ZernioPost {
	id: string;
	status?: string;
	externalId?: string | null;
	metadata?: { cogsendRequestId?: string };
	platforms?: ZernioPlatformEntry[];
}

export interface ZernioApiError {
	code?: string;
	message?: string;
	details?: { existingPostId?: string; requiredGroup?: string };
}

export function zernioApiError(body: string | null | undefined): ZernioApiError {
	try {
		const parsed = JSON.parse(body ?? '') as { error?: ZernioApiError | null } | null;
		return parsed?.error && typeof parsed.error === 'object' ? parsed.error : {};
	} catch {
		return {};
	}
}

/** Zernio no longer holds a live token for the account: reconnecting it there is the fix. */
export function isZernioAccountDead(account: {
	needsReconnection?: boolean;
	isActive?: boolean;
}): boolean {
	return account.needsReconnection === true || account.isActive === false;
}

/**
 * 401 is the key: expire the connection. 429 and 5xx come back later. Every
 * other 4xx (validation, the billing gate, a missing permission, the 24-hour
 * duplicate rejection) is a refusal the same request cannot get past, so it is
 * non-retryable without expiring the connection: `forbidden` is the code that
 * carries exactly that pair of decisions through publish.ts.
 */
export function zernioHttpError(prefix: string, status: number, body: string): ProviderError {
	const { code, message, details } = zernioApiError(body);
	const reason = message || body.slice(0, 300);
	const detail = body.slice(0, 2000);
	if (status === 401) {
		return new ProviderError(`Zernio ${prefix} failed (401): ${reason}`, {
			status,
			code: 'auth',
			detail
		});
	}
	if (status === 429) {
		return new ProviderError(`Zernio ${prefix} failed (429): ${reason}`, {
			status,
			code: 'rate_limited',
			detail
		});
	}
	if (status >= 500) {
		return new ProviderError(`Zernio ${prefix} failed (${status}): ${reason}`, {
			status,
			code: 'upstream',
			detail
		});
	}
	// Both mean the key was already sent: with the same body while the first
	// request runs, or with another one (media links are signed per attempt).
	if (code === 'idempotency_conflict' || code === 'idempotency_key_reused') {
		return new ProviderError('Zernio has not finished an earlier attempt at this post', {
			status,
			code: 'upstream',
			detail
		});
	}
	if (code === 'account_disconnected' || code === 'account_reconnect_required') {
		return new ProviderError(`Zernio: ${reason}`, { status, code: 'auth', detail });
	}
	// These two get their own sentences: humanizeError turns "already scheduled"
	// (Zernio's duplicate wording) into CogSend's own schedule clash and "403" into
	// a platform policy refusal, both of which send the reader somewhere wrong.
	if (code === 'duplicate_content') {
		return new ProviderError(
			'Zernio refused a duplicate: the same content was posted to this account in the last 24 hours',
			{ status, code: 'forbidden', detail }
		);
	}
	if (status === 403) {
		// `insufficient_permissions` also covers accounts the key does not own, so
		// only a missing group or a read-only key points at the key itself.
		const keyProblem = Boolean(details?.requiredGroup) || /read-only/i.test(reason);
		return new ProviderError(
			keyProblem
				? `Zernio refused this request: ${reason}. The API key may be read-only or lack the publishing group`
				: `Zernio refused this request: ${reason}`,
			{ status, code: 'forbidden', detail }
		);
	}
	return new ProviderError(`Zernio ${prefix} failed (${status}): ${reason}`, {
		status,
		code: 'forbidden',
		detail
	});
}

/**
 * Zernio checks the key's write permission and its publishing group first, and
 * then refuses a create without an Idempotency-Key as a 400, so this creates
 * nothing. The answer says whether this key can publish: resolves for a usable
 * key, throws the 401/403 for one that cannot.
 */
export async function probePublishAccess(opts: {
	apiKey: string;
	fetchImpl?: FetchLike;
}): Promise<void> {
	const fetchImpl = opts.fetchImpl ?? providerFetch;
	const res = await fetchImpl(`${ZERNIO_API_BASE}/posts`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${opts.apiKey}`,
			Accept: 'application/json',
			'Content-Type': 'application/json'
		},
		body: '{}'
	});
	if (res.status === 401 || res.status === 403) {
		throw zernioHttpError('publish check', res.status, await res.text());
	}
}

export function zernioApiMessage(err: unknown): string {
	if (err instanceof ProviderError) {
		const own = zernioApiError(err.detail).message;
		if (own) return own;
	}
	return err instanceof Error ? err.message : String(err);
}

interface RequestOptions {
	apiKey: string;
	path: string;
	method?: 'GET' | 'POST';
	body?: unknown;
	headers?: Record<string, string>;
	prefix: string;
	fetchImpl?: FetchLike;
}

async function request<T>(opts: RequestOptions): Promise<T> {
	const fetchImpl = opts.fetchImpl ?? providerFetch;
	const res = await fetchImpl(`${ZERNIO_API_BASE}${opts.path}`, {
		method: opts.method ?? 'GET',
		headers: {
			Authorization: `Bearer ${opts.apiKey}`,
			Accept: 'application/json',
			...(opts.body === undefined ? {} : { 'Content-Type': 'application/json' }),
			...(opts.headers ?? {})
		},
		...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) })
	});
	if (!res.ok) throw zernioHttpError(opts.prefix, res.status, await res.text());
	return (await res.json()) as T;
}

/** Zernio caps a page at 100 rows, so every list is read to its last page. */
async function listAll<T>(opts: {
	apiKey: string;
	path: string;
	params?: Record<string, string | undefined>;
	prefix: string;
	fetchImpl?: FetchLike;
}): Promise<T[]> {
	const { params = {}, path, ...rest } = opts;
	const query = new URLSearchParams({ limit: '100' });
	for (const [name, value] of Object.entries(params)) if (value) query.set(name, value);
	const rows: T[] = [];
	for (;;) {
		const page = await request<{ data: T[]; pagination: { nextCursor: string | null } }>({
			...rest,
			path: `${path}?${query}`
		});
		rows.push(...page.data);
		if (!page.pagination.nextCursor) return rows;
		query.set('cursor', page.pagination.nextCursor);
	}
}

export async function listProfiles(opts: {
	apiKey: string;
	fetchImpl?: FetchLike;
}): Promise<ZernioProfile[]> {
	return listAll({ ...opts, path: '/profiles', prefix: 'list profiles' });
}

export async function listAccounts(opts: {
	apiKey: string;
	profileId?: string;
	platform?: string;
	fetchImpl?: FetchLike;
}): Promise<ZernioAccount[]> {
	return listAll({
		apiKey: opts.apiKey,
		fetchImpl: opts.fetchImpl,
		path: '/accounts',
		params: { profileId: opts.profileId, platform: opts.platform ?? ZERNIO_PLATFORMS },
		prefix: 'list accounts'
	});
}

export interface ZernioConnection {
	id: string;
	profileId?: string;
	status: string;
	accountIds?: string[];
	error?: { message?: string } | null;
}

/** Opens a login. Its id reads how the login ended: see `getConnection`. */
export async function startConnection(opts: {
	apiKey: string;
	platform: string;
	profileId: string;
	redirectUrl: string;
	fetchImpl?: FetchLike;
}): Promise<{ id: string; authUrl: string }> {
	const data = await request<{ id?: string; authUrl?: string }>({
		apiKey: opts.apiKey,
		fetchImpl: opts.fetchImpl,
		path: '/connections',
		method: 'POST',
		body: {
			platform: opts.platform,
			profileId: opts.profileId,
			redirectUrl: opts.redirectUrl,
			// Zernio shows its own Page or organization picker; without this it
			// sends the visitor back here to choose, and CogSend has no picker.
			hostedSelection: true
		},
		prefix: 'connect'
	});
	if (!data.id || !data.authUrl) {
		throw new ProviderError('Zernio connect returned no authorization URL');
	}
	let parsed: URL;
	try {
		parsed = new URL(data.authUrl);
	} catch {
		throw new ProviderError('Zernio connect returned an invalid authorization URL');
	}
	if (parsed.protocol !== 'https:') {
		throw new ProviderError('Zernio connect returned a non-HTTPS authorization URL');
	}
	return { id: data.id, authUrl: data.authUrl };
}

export async function getConnection(opts: {
	apiKey: string;
	connectionId: string;
	fetchImpl?: FetchLike;
}): Promise<ZernioConnection> {
	return request({
		apiKey: opts.apiKey,
		fetchImpl: opts.fetchImpl,
		path: `/connections/${encodeURIComponent(opts.connectionId)}`,
		prefix: 'read connection'
	});
}

function checkedPost(post: ZernioPost | null | undefined): ZernioPost {
	if (typeof post?.id !== 'string') throw new ProviderError('Zernio returned no post');
	return post;
}

export async function createPost(opts: {
	apiKey: string;
	body: Record<string, unknown>;
	idempotencyKey: string;
	fetchImpl?: FetchLike;
}): Promise<ZernioPost> {
	return checkedPost(
		await request<ZernioPost>({
			apiKey: opts.apiKey,
			fetchImpl: opts.fetchImpl,
			path: '/posts',
			method: 'POST',
			body: opts.body,
			headers: { 'Idempotency-Key': opts.idempotencyKey },
			prefix: 'create post'
		})
	);
}

export async function getPost(opts: {
	apiKey: string;
	postId: string;
	fetchImpl?: FetchLike;
}): Promise<ZernioPost> {
	return checkedPost(
		await request<ZernioPost>({
			apiKey: opts.apiKey,
			fetchImpl: opts.fetchImpl,
			path: `/posts/${encodeURIComponent(opts.postId)}?include=metadata`,
			prefix: 'read post'
		})
	);
}

export async function findPost(opts: {
	apiKey: string;
	externalId: string;
	fetchImpl?: FetchLike;
}): Promise<ZernioPost | null> {
	const query = new URLSearchParams({
		externalId: opts.externalId,
		limit: '1'
	});
	const page = await request<{ data: ZernioPost[] }>({
		apiKey: opts.apiKey,
		fetchImpl: opts.fetchImpl,
		path: `/posts?${query}`,
		prefix: 'find post'
	});
	return page.data[0] ?? null;
}
