import type { RequestHandler } from './$types';
import { isOAuthPlatform, type OAuthPlatformId } from '#lib/domain/platform-setup.js';
import { platformName } from '#lib/domain/platforms.js';
import { fail, handleError, ok } from '#lib/server/http.js';
import {
	configuredByEnv,
	deletePlatformCredentials,
	platformCredentialStatus,
	savePlatformCredentials,
	writesRequired
} from '#lib/server/platform-credentials.js';
import { requireSession } from '#lib/server/require.js';

/**
 * The accounts dialog's form for an OAuth app's credentials.
 *
 * Session only: a leaked API key or MCP client must not be able to point the
 * instance's connect flow at an app somebody else controls. Nothing here ever
 * returns a credential; the answer is the same presence map the accounts page
 * reads.
 */
async function statusFor(locals: App.Locals, id: OAuthPlatformId) {
	const status = await platformCredentialStatus(locals.db, locals.env);
	return {
		platform: id,
		configured: status.configured,
		secrets: status.secrets,
		envSecrets: status.envSecrets,
		sources: status.sources,
		storedPairs: status.storedPairs,
		savedClientIds: status.savedClientIds
	};
}

function platformFrom(param: string | undefined): OAuthPlatformId | null {
	return param && isOAuthPlatform(param) ? param : null;
}

export const PUT: RequestHandler = async ({ locals, params, request }) => {
	try {
		requireSession(locals.user, locals.authMethod);
		const id = platformFrom(params.platform);
		if (!id) return fail('Unknown platform', 404);
		const body = await request.json().catch(() => null);
		if (!body || typeof body !== 'object') return fail('Invalid JSON body', 400);
		// Worker secrets win for the names they cover, so the dialog must not
		// store values that can never resolve. The guard reads the names this
		// request writes: a LinkedIn save can carry just the Page pair, which
		// resolves on its own, so the member pair in env must not dead-end it.
		if (configuredByEnv(locals.env, id) && writesRequired(id, body as Record<string, unknown>)) {
			return fail(`${platformName(id)} is already set up with Worker secrets`, 409);
		}
		try {
			await savePlatformCredentials(locals.db, locals.env, id, body as Record<string, unknown>);
		} catch (err) {
			if (err instanceof Error && err.message.startsWith('Missing ')) return fail(err.message, 400);
			throw err;
		}
		return ok(await statusFor(locals, id));
	} catch (err) {
		return handleError(err);
	}
};

export const DELETE: RequestHandler = async ({ locals, params, request }) => {
	try {
		requireSession(locals.user, locals.authMethod);
		const id = platformFrom(params.platform);
		if (!id) return fail('Unknown platform', 404);
		// An optional body names the secret names to remove; the LinkedIn dialog
		// sends the open tab's pair so removing it leaves the other pair stored.
		const body = await request.json().catch(() => null);
		const names =
			body && typeof body === 'object' && Array.isArray((body as { names?: unknown }).names)
				? (body as { names: unknown[] }).names.filter(
						(name): name is string => typeof name === 'string'
					)
				: undefined;
		await deletePlatformCredentials(locals.db, locals.env, id, names);
		return ok(await statusFor(locals, id));
	} catch (err) {
		return handleError(err);
	}
};
