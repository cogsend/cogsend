import { describe, expect, it } from 'vitest';
import { buildAgentPrompt } from '#lib/domain/agent-prompt.js';
import { PLATFORM_SETUP, callbackUri, type OAuthPlatformId } from '#lib/domain/platform-setup.js';

/**
 * The prompt an operator hands to a browser agent. It is only useful if the
 * agent cannot get the redirect URI wrong, and only safe if it keeps secrets out
 * of the chat and stops where a person has to act.
 */
describe('agent prompt', () => {
	const ids = Object.keys(PLATFORM_SETUP) as OAuthPlatformId[];

	it.each(ids)('gives %s the exact redirect URI and console', (id) => {
		const prompt = buildAgentPrompt(id, 'https://cogsend.example.workers.dev/', 'My Instance');
		expect(prompt).toContain(callbackUri(id, 'https://cogsend.example.workers.dev'));
		expect(prompt).not.toContain('workers.dev//');
		expect(prompt).toContain(PLATFORM_SETUP[id].consoleUrl);
		expect(prompt).toContain(PLATFORM_SETUP[id].redirectField);
		expect(prompt).toContain('https://cogsend.example.workers.dev/accounts');
		expect(prompt).toContain('My Instance');
	});

	it.each(ids)('keeps %s credentials out of the chat and stops for the person', (id) => {
		const prompt = buildAgentPrompt(id, 'https://a.example', 'CogSend');
		expect(prompt).toMatch(/Never paste, repeat or summarise any client secret/);
		expect(prompt).toContain('"Save and connect", and stop there');
		for (const step of ['signing in', 'phone verification', 'CAPTCHAs', 'costs money']) {
			expect(prompt).toContain(step);
		}
		// Field labels, never environment variable names: the agent types into a form.
		expect(prompt).not.toMatch(/[A-Z]+_(CLIENT|APP)_(ID|SECRET)/);
	});

	it('marks optional fields, follows the LinkedIn connect action, and carries the platform note', () => {
		const prompt = buildAgentPrompt('x', 'https://a.example', 'CogSend');
		expect(prompt).toContain('Client secret (optional)');
		expect(prompt).toContain('pay-per-use API credits');
		expect(prompt).toContain('Set up an X developer app');
		// The LinkedIn dialog's tabs name the app, so its fields read plainly and
		// the agent is sent to the matching tab: the profile tab collects the
		// member pair, the Page tab the second app's pair. Both prompts send the
		// agent through the credentials step first — the fields are collapsed
		// until it is opened.
		const member = buildAgentPrompt('linkedin', 'https://a.example', 'CogSend');
		expect(member).toContain('- Client ID');
		expect(member).toContain('Community Management API');
		expect(member).toContain(
			'LinkedIn Page posting needs an app with only the Community Management API product.'
		);
		// The member prompt's fields are the member pair, so the note's second-app
		// names keep their app context instead of reading like those fields.
		expect(member).toContain("Page app's Client ID and Page app's Client secret come from");
		expect(member).toContain('open "Enter the app\'s credentials"');
		expect(member).not.toContain('"LinkedIn Page" tab');
		const org = buildAgentPrompt('linkedin', 'https://a.example', 'CogSend', 'organization');
		expect(org).toContain('- Client ID');
		expect(org).not.toContain('- Org client ID');
		// The Page prompt collects the page pair, so its note names read plainly.
		expect(org).toContain('Client ID and Client secret come from an app');
		expect(org).toContain('open "Enter the app\'s credentials"');
		expect(org).toContain('switch to the "LinkedIn Page" tab');
		// Both prompts name the second app's own callback: registering only the
		// member URI on it makes the Page authorize hit a redirect mismatch.
		const orgCallback = 'https://a.example/api/connections/linkedin/org/callback';
		expect(member).toContain(orgCallback);
		expect(org).toContain(orgCallback);
	});

	it("names only the Page app's product in the org prompt", () => {
		// The Page app carries the Community Management API alone: the member
		// products in step 2 would send the agent to add them to an app that
		// must not carry anything else.
		const org = buildAgentPrompt('linkedin', 'https://a.example', 'CogSend', 'organization');
		expect(org).not.toContain('Share on LinkedIn');
		expect(org).not.toContain('Sign In with LinkedIn using OpenID Connect');
		expect(org).toContain(PLATFORM_SETUP.linkedin.orgConsoleRequirement);
		expect(org).toContain('add only the Community Management API product');
		// The member prompt keeps its products and the second-app rule beside
		// the member redirect URI.
		const member = buildAgentPrompt('linkedin', 'https://a.example', 'CogSend');
		expect(member).toContain('Share on LinkedIn');
		expect(member).toContain('Sign In with LinkedIn using OpenID Connect');
		expect(member).toContain(
			'LinkedIn Page posting needs an app with only the Community Management API product.'
		);
	});
});
