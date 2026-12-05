import type { RequestHandler } from './$types';
import { getInsights } from '#lib/server/api/operations.js';
import { handleError, ok } from '#lib/server/http.js';
import { requireScope, requireUser } from '#lib/server/require.js';

export const GET: RequestHandler = async ({ locals, url }) => {
	try {
		const user = requireUser(locals.user);
		requireScope(locals, 'read');
		// The page sends the browser's zone, so days are the viewer's own even
		// before the stored zone has caught up with it.
		return ok(
			await getInsights(
				locals,
				user.id,
				{ days: url.searchParams.get('days'), tz: url.searchParams.get('tz') },
				user.timezone
			)
		);
	} catch (err) {
		return handleError(err);
	}
};
