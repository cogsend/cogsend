import type { RequestHandler } from './$types';
import { listMedia } from '#lib/server/api/operations.js';
import { handleError, ok } from '#lib/server/http.js';
import { LIBRARY_PAGE_LIMIT, LIBRARY_PAGE_MAX_LIMIT } from '#lib/server/media-library.js';
import { parseListLimit } from '#lib/server/post-list.js';
import { requireScope, requireUser } from '#lib/server/require.js';

export const GET: RequestHandler = async ({ locals, url }) => {
	try {
		const user = requireUser(locals.user);
		requireScope(locals, 'read');
		const limit = parseListLimit(
			url.searchParams.get('limit'),
			LIBRARY_PAGE_LIMIT,
			LIBRARY_PAGE_MAX_LIMIT
		);
		return ok(
			await listMedia(locals, user.id, {
				limit,
				before: url.searchParams.get('before')
			})
		);
	} catch (err) {
		return handleError(err);
	}
};
