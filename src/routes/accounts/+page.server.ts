import type { PageServerLoad } from './$types';
import { connectErrorFrom } from '#lib/server/connect-error.js';
import { listConnections } from '#lib/server/connection-list.js';
import { requireUser } from '#lib/server/require.js';

export const load: PageServerLoad = async ({ locals, url }) => {
	const user = requireUser(locals.user);
	const connectError = await connectErrorFrom(url, locals.env.AUTH_SECRET);
	// A Deploy-button install has no checkout to run `secrets:put` from.
	const install = locals.bindings?.COGSEND_INSTALL === 'button' ? 'button' : 'other';
	try {
		return {
			...(await listConnections(locals.db, locals.env, user.id, {
				schedule: locals.waitUntil
			})),
			install,
			connectError,
			loadFailed: false
		};
	} catch (err) {
		// A transient D1 error must not turn the page into a 500: the client
		// keeps its retry path, which this flag arms.
		console.error('[accounts] list failed', err);
		return {
			connections: [],
			configured: {
				linkedin: false,
				threads: false,
				instagram: false,
				facebook: false,
				youtube: false,
				x: false
			},
			secrets: {},
			envSecrets: {},
			sources: {
				linkedin: null,
				threads: null,
				instagram: null,
				facebook: null,
				youtube: null,
				x: null
			},
			savedClientIds: {
				linkedin: null,
				threads: null,
				instagram: null,
				facebook: null,
				youtube: null,
				x: null
			},
			storedPairs: {
				linkedin: { required: false, optional: false },
				threads: { required: false, optional: false },
				instagram: { required: false, optional: false },
				facebook: { required: false, optional: false },
				youtube: { required: false, optional: false },
				x: { required: false, optional: false }
			},
			appUrl: locals.env.APP_URL,
			install,
			connectError,
			loadFailed: true
		};
	}
};
