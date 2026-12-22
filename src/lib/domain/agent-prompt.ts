import { platformName } from './platforms';
import {
	PLATFORM_SETUP,
	callbackUri,
	platformSecretNames,
	secretLabel,
	type OAuthPlatformId
} from './platform-setup';

/**
 * A prompt the operator pastes into a browser-driving agent (Claude in Chrome,
 * any computer-use agent) to create the platform's OAuth app for them.
 *
 * Built from the same data as the setup dialog, with this deployment's exact
 * redirect URI, so the agent has nothing to guess. Two rules are the point of
 * it: the credentials go straight into CogSend's own form and never into the
 * chat, and the agent hands control back at every step that is the person's to
 * take (signing in, verifying a phone, paying, solving a CAPTCHA).
 */
export function buildAgentPrompt(
	id: OAuthPlatformId,
	appUrl: string,
	instanceName: string,
	target: 'member' | 'organization' = 'member'
): string {
	const setup = PLATFORM_SETUP[id];
	const name = platformName(id);
	const origin = appUrl.replace(/\/+$/, '');
	// The dialog's LinkedIn tab decides which app's pair the fields collect: the
	// profile tab the member app, the Page tab the second app.
	const fieldNames =
		id === 'linkedin'
			? target === 'organization'
				? (setup.optionalSecrets ?? [])
				: setup.secrets
			: platformSecretNames(id);
	const fields = fieldNames
		.map((secret) => {
			// LinkedIn's fields sit under a tab that names the app, so they carry
			// no marker; other platforms mark their optional ones.
			const optional =
				id !== 'linkedin' && setup.optionalSecrets?.includes(secret) ? ' (optional)' : '';
			return `   - ${secretLabel(secret)}${optional}`;
		})
		.join('\n');
	// "an X app", "a LinkedIn app": X is read as "ex".
	const article = /^(?:[aeiou]|x$)/i.test(name) ? 'an' : 'a';
	// The note can name the other app's pair. Relabelled plainly, those names
	// would read exactly like this tab's fields and the note would name no
	// one, so a name this prompt does not collect keeps its app context:
	// "Page app's Client ID", not "Client ID".
	const note = setup.note?.replace(/\b[A-Z]+(?:_[A-Z]+)+\b/g, (secret) => {
		const label = secretLabel(secret);
		if (fieldNames.includes(secret)) return label;
		const context = secret.split('_')[1]?.toLowerCase();
		return context ? `${context.charAt(0).toUpperCase()}${context.slice(1)} app's ${label}` : label;
	});
	// A platform whose second flow lives on its own app (LinkedIn's company
	// pages) needs that app's redirect URI named too, or the agent registers
	// only the member one and the org authorize hits a redirect mismatch.
	const redirectLines = [
		`3. In ${setup.redirectField}, add exactly this redirect URI, character for character:`,
		`   ${callbackUri(id, origin)}`,
		...(setup.additionalCallbacks ?? []).flatMap((cb) => [
			`   For ${cb.label}, the second app, add this redirect URI instead:`,
			`   ${origin}${cb.path}`
		])
	];
	// The connect fields live inside the credentials step, and the Page tab
	// lives inside that step, so both LinkedIn prompts send the agent through
	// the step; only the org one adds the tab switch.
	const actionLine =
		id === 'linkedin'
			? `pick ${name}, open "Enter the app's credentials"${
					target === 'organization' ? ' and switch to the "LinkedIn Page" tab' : ''
				}`
			: `pick ${name}`;
	// The Page app takes a different product set than the profile app, so the
	// org prompt's step 2 names the Page app's own requirement: the member
	// products it replaces would send the agent to add them to an app that
	// must stay alone with the Community Management API. The extra paragraph
	// then says nothing the step does not, so it drops out.
	const orgConsole = target === 'organization' ? setup.orgConsoleRequirement : undefined;
	const lines = [
		`Set up ${article} ${name} developer app for my self-hosted ${instanceName} instance, so it can post to my ${name} account.`,
		'',
		'Steps:',
		`1. Open ${setup.consoleUrl} (${setup.consoleName}).`,
		`2. ${orgConsole ?? setup.consoleRequirement}`,
		...(setup.extraRequirement && !orgConsole ? [`   ${setup.extraRequirement}`] : []),
		...redirectLines,
		`4. Open ${origin}/accounts in a new tab, choose "Connect account", ${actionLine}, and type the app's credentials into these fields there:`,
		fields,
		'   Then press "Save and connect", and stop there: approving the connection on the next page is mine to do.',
		...(note ? [`   Note: ${note}`] : []),
		'',
		'Rules:',
		'- Never paste, repeat or summarise any client secret or app secret in this chat, in notes, or anywhere other than the field in step 4.',
		'- Stop and hand control back to me whenever a step needs me: signing in, two-factor or phone verification, identity checks, CAPTCHAs, accepting terms, or anything that costs money.',
		'- Do not change any other setting of an existing app or account.',
		'- When you are done, tell me which steps you completed and anything you could not finish.'
	];
	return lines.join('\n');
}
