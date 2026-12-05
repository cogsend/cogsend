import type { RequestHandler } from './$types';
import { reuseDraftMedia } from '#lib/server/api/operations.js';
import { fail, handleError, ok } from '#lib/server/http.js';
import { requireScope, requireUser } from '#lib/server/require.js';

/**
 * Attach a file another of the user's posts already uses. Nothing is stored
 * again: the new attachment points at the same file, with its own alt text
 * and place, and the file is deleted only with the last attachment.
 */
export const POST: RequestHandler = async ({ params, request, locals }) => {
	try {
		const user = requireUser(locals.user);
		requireScope(locals, 'write');
		let body: Record<string, unknown>;
		try {
			body = (await request.json()) as Record<string, unknown>;
		} catch {
			return fail('Invalid JSON');
		}
		if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('Invalid JSON');
		return ok(await reuseDraftMedia(locals, user.id, params.id, body), 201);
	} catch (err) {
		return handleError(err);
	}
};
