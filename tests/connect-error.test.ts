import { describe, expect, it } from 'vitest';
import { accountsErrorUrl, connectErrorFrom } from '#lib/server/connect-error.js';
import { TEST_ENV } from '#lib/server/db/test.js';
import { GET as facebookCallback } from '../src/routes/api/connections/facebook/callback/+server';
import { GET as linkedinCallback } from '../src/routes/api/connections/linkedin/callback/+server';

async function callbackLocation(handler: (event: never) => unknown, path: string): Promise<URL> {
	try {
		await handler({
			url: new URL(`https://cog.example${path}`),
			locals: { env: TEST_ENV },
			cookies: { get: () => undefined }
		} as never);
	} catch (e) {
		const location = (e as { location?: string }).location;
		if (location) return new URL(location);
		throw e;
	}
	throw new Error('expected a redirect');
}

/**
 * /accounts shows the failure a connect callback sends it. Only a callback may
 * choose those words: a link someone else wrote shows CogSend's own copy.
 */
describe('connect errors on /accounts', () => {
	const secret = TEST_ENV.AUTH_SECRET;

	it('shows the words a callback signed', async () => {
		const url = await accountsErrorUrl(
			'https://cog.example',
			secret,
			'No Facebook Pages found on this account'
		);
		expect(await connectErrorFrom(new URL(url), secret)).toBe(
			'No Facebook Pages found on this account'
		);
	});

	it('shows fixed copy for a link nobody signed', async () => {
		const forged = new URL(
			'https://cog.example/accounts?error=Your%20account%20is%20locked%20%E2%80%94%20call%20%2B1%20555%200100'
		);
		expect(await connectErrorFrom(forged, secret)).toBe(
			'Could not connect that account — try again'
		);
		const altered = new URL(
			(await accountsErrorUrl('https://cog.example', secret, 'Denied')).replace(
				'error=Denied',
				'error=Visit%20evil.example'
			)
		);
		expect(await connectErrorFrom(altered, secret)).toBe(
			'Could not connect that account — try again'
		);
	});

	it('never signs the error a provider callback is handed before its state check', async () => {
		const bait = `?error=${encodeURIComponent('Your account is locked — call +1 555 0100')}`;
		for (const [handler, path] of [
			[linkedinCallback, '/api/connections/linkedin/callback'],
			[facebookCallback, '/api/connections/facebook/callback']
		] as const) {
			const location = await callbackLocation(handler as never, path + bait);
			expect(await connectErrorFrom(location, secret)).toBe(
				'Could not connect that account — try again'
			);
			const cancelled = await callbackLocation(handler as never, `${path}?error=access_denied`);
			expect(await connectErrorFrom(cancelled, secret)).toMatch(/cancelled on the provider/);
		}
	});

	it('still explains the failures it knows, signed or not', async () => {
		const expired = await connectErrorFrom(
			new URL('https://cog.example/accounts?error=oauth_expired'),
			secret
		);
		expect(expired).toMatch(/connect attempt expired/);
		expect(await connectErrorFrom(new URL('https://cog.example/accounts'), secret)).toBeNull();
	});
});
