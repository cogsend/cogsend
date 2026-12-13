import { describe, expect, it } from 'vitest';
import { accountsErrorUrl, connectErrorFrom } from '#lib/server/connect-error.js';
import { TEST_ENV } from '#lib/server/db/test.js';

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

	it('still explains the failures it knows, signed or not', async () => {
		const expired = await connectErrorFrom(
			new URL('https://cog.example/accounts?error=oauth_expired'),
			secret
		);
		expect(expired).toMatch(/connect attempt expired/);
		expect(await connectErrorFrom(new URL('https://cog.example/accounts'), secret)).toBeNull();
	});
});
