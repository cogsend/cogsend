import type { RequestHandler } from './$types';
import { createDraftShare, getDraftShare, revokeDraftShare } from '#lib/server/api/operations.js';
import { handleError, ok } from '#lib/server/http.js';
import { requireScope, requireUser } from '#lib/server/require.js';

export const GET: RequestHandler = async ({ params, locals }) => {
	try {
		const user = requireUser(locals.user);
		requireScope(locals, 'read');
		return ok(await getDraftShare(locals, user.id, params.id));
	} catch (err) {
		return handleError(err);
	}
};

export const POST: RequestHandler = async ({ params, locals, request }) => {
	try {
		const user = requireUser(locals.user);
		requireScope(locals, 'write');
		const body = (await request.json().catch(() => null)) as { expiresInDays?: unknown } | null;
		return ok(
			await createDraftShare(locals, user.id, params.id, {
				expiresInDays: body?.expiresInDays
			}),
			201
		);
	} catch (err) {
		return handleError(err);
	}
};

export const DELETE: RequestHandler = async ({ params, locals }) => {
	try {
		const user = requireUser(locals.user);
		requireScope(locals, 'write');
		return ok(await revokeDraftShare(locals, user.id, params.id));
	} catch (err) {
		return handleError(err);
	}
};
