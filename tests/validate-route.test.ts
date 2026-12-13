import { describe, expect, it } from 'vitest';
import { POST as validatePOST } from '../src/routes/api/validate/+server';

/**
 * Five validators plus a grapheme scan run over `text` on every call, so the
 * body has to be bounded: this endpoint only needs a read-scoped key.
 */
describe('POST /api/validate limits', () => {
	const locals = {
		user: {
			id: 'u1',
			email: 'validate@localhost',
			timezone: 'UTC',
			totpEnabled: true,
			mfaVerified: true
		},
		apiKeyScopes: ['read']
	} as never;

	function call(body: string) {
		return validatePOST({
			request: new Request('http://localhost/api/validate', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body
			}),
			locals
		} as never) as Promise<Response>;
	}

	it('answers malformed JSON with 400', async () => {
		const res = await call('{"text":');
		expect(res.status).toBe(400);
	});

	it('refuses a body above the analysis cap', async () => {
		const res = await call(JSON.stringify({ text: 'x'.repeat(200_001) }));
		expect(res.status).toBe(413);
	});

	// Each of these took from seconds to minutes when a parser rescanned the
	// whole text per character or per entity; linear parsers answer in well
	// under a second, so the bound only catches a return to quadratic time.
	it.each([
		['a link ending in brackets', 'https://a' + ')'.repeat(199_990)],
		['a link ending in dots and brackets', 'https://a' + '.)'.repeat(99_995)],
		['a link ending in dots', 'https://a' + '.'.repeat(199_990) + 'x'],
		['many bare links', 'a.co '.repeat(40_000)],
		['many hashtags', '#a '.repeat(66_000)],
		['a hashtag with a punctuation tail', '#a' + '!'.repeat(199_990) + 'x'],
		['a mention with a dot tail', '@a' + '.'.repeat(199_990) + 'b'],
		['a long run of spaces', ' '.repeat(199_999) + 'x']
	])('analyses %s at the cap in linear time', async (_name, text) => {
		const started = performance.now();
		const res = await call(JSON.stringify({ text }));
		expect(res.status).toBe(200);
		expect(performance.now() - started).toBeLessThan(5_000);
	});

	it('still analyses a normal body', async () => {
		const res = await call(JSON.stringify({ text: 'hello' }));
		expect(res.status).toBe(200);
		const body = (await res.json()) as { graphemes: number };
		expect(body.graphemes).toBe(5);
	});
});
