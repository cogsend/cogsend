import { timingSafeEqual, utf8Bytes } from '#lib/domain/bytes.js';
import { humanizedCause } from '#lib/domain/human-error.js';
import { hmacHex } from './crypto';

/**
 * A connect callback hands its failure to /accounts in the URL, and the
 * provider's own words are often the most useful thing to show. Signing them
 * keeps that page from showing words a link's author chose instead.
 */
function signature(secret: string, message: string): Promise<string> {
	return hmacHex(secret, `connect-error:v1:${message}`);
}

export async function accountsErrorUrl(
	appUrl: string,
	secret: string,
	message: string
): Promise<string> {
	const sig = await signature(secret, message);
	return `${appUrl}/accounts?error=${encodeURIComponent(message)}&sig=${sig}`;
}

const UNSIGNED_FALLBACK = 'Could not connect that account — try again';

/**
 * What /accounts may show for its `?error=`: a message a callback signed, or
 * for anything else only the copy CogSend has for a failure it recognises.
 */
export async function connectErrorFrom(url: URL, secret: string): Promise<string | null> {
	const message = url.searchParams.get('error');
	if (!message) return null;
	const given = utf8Bytes(url.searchParams.get('sig') ?? '');
	const expected = utf8Bytes(await signature(secret, message));
	if (given.length === expected.length && timingSafeEqual(given, expected)) return message;
	return humanizedCause(message) ?? UNSIGNED_FALLBACK;
}
