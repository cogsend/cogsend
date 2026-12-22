import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { clickUntilVisible, d1 } from './e2e-env';

/**
 * The two LinkedIn connect paths that need credentials already on the
 * instance: a setup tab whose pair is set connects without retyping them, and
 * an expired Page row reconnects through the org flow.
 *
 * Every connect POST is intercepted and answered locally. The specs assert
 * which request the button makes; following a real authorize URL would start
 * a LinkedIn flow, and the suite never completes one.
 */
const MEMBER_PAIR = {
	LINKEDIN_CLIENT_ID: 'e2e-member-id',
	LINKEDIN_CLIENT_SECRET: 'e2e-member-secret'
};
const PAGE_PAIR = {
	LINKEDIN_PAGE_CLIENT_ID: 'e2e-page-id',
	LINKEDIN_PAGE_CLIENT_SECRET: 'e2e-page-secret'
};
const CONNECT_ROUTE = '**/api/connections/linkedin';

/** The CSRF hook refuses a mutating request that names no same-origin page and
 *  carries no JSON body; a bare DELETE is both, so the helpers send the origin
 *  a fetch from the UI would. */
const sameOrigin = (page: Page) => ({ origin: new URL(page.url()).origin });

async function saveCredentials(page: Page, body: Record<string, string>) {
	const res = await page.request.put('/api/settings/platform-apps/linkedin', {
		data: body,
		headers: sameOrigin(page)
	});
	expect(res.ok()).toBe(true);
}

async function clearCredentials(page: Page) {
	const res = await page.request.delete('/api/settings/platform-apps/linkedin', {
		headers: sameOrigin(page)
	});
	expect(res.ok()).toBe(true);
}

/** d1() wraps the SQL in double quotes for the shell, so JSON's own are escaped. */
const sqlJson = (value: unknown) => JSON.stringify(value).replace(/"/g, '\\"');

/** An expired Page connection, the row shape the org flow upserts. */
function seedExpiredOrgRow(connId: string, userId: string) {
	const now = Date.now();
	d1(
		`INSERT INTO connections (id, user_id, platform, display_name, handle, credentials_encrypted, meta_json, status, created_at, updated_at) VALUES ('${connId}', '${userId}', 'linkedin', 'E2E Page Row', 'e2e-page-row', 'enc', '${sqlJson({ organizationUrn: 'urn:li:organization:424242' })}', 'expired', ${now}, ${now})`
	);
}

async function openLinkedinPanel(page: Page) {
	await clickUntilVisible(
		page,
		page.getByRole('button', { name: 'Connect account' }),
		page.getByRole('heading', { name: 'Connect an account' })
	);
	// The LinkedIn tile is the only button whose heading is exactly the
	// platform name; the setup panel's own headings carry more words.
	await page
		.locator('button')
		.filter({ has: page.getByRole('heading', { name: 'LinkedIn', exact: true }) })
		.click();
	await expect(page.getByTestId('platform-setup-panel')).toBeVisible();
}

const credentialsStep = (page: Page) =>
	page.locator('details').filter({ has: page.getByTestId('setup-step-2') });

test('a LinkedIn tab whose pair is set connects without retyping credentials', async ({ page }) => {
	test.setTimeout(120_000);
	const connectPosts: string[] = [];
	await page.route(CONNECT_ROUTE, async (route) => {
		connectPosts.push(route.request().postData() ?? '');
		await route.fulfill({
			status: 500,
			contentType: 'application/json',
			body: JSON.stringify({ error: 'intercepted by the e2e spec' })
		});
	});
	try {
		// Navigate before the API helpers run: they derive the origin the CSRF
		// hook expects from the page, and about:blank has none.
		await page.goto('/accounts');
		// The Page pair alone: the shape an instance that only posts to
		// company pages has. The credentials step still opens on its own —
		// the tabs live inside it — but the profile tab offers no Connect
		// button, because the member pair is not set.
		await saveCredentials(page, PAGE_PAIR);
		await page.goto('/accounts');
		await openLinkedinPanel(page);
		await expect(credentialsStep(page)).toHaveAttribute('open', '');
		await expect(page.getByTestId('setup-connect')).toHaveCount(0);

		// The Page tab carries the button and connects as the organization.
		await page.getByTestId('linkedin-tab-page').click();
		await expect(page.getByTestId('setup-connect')).toBeVisible();
		await page.getByTestId('setup-connect').click();
		await expect.poll(() => connectPosts.length).toBe(1);
		expect(JSON.parse(connectPosts[0])).toEqual({ target: 'organization' });

		// With the member pair saved beside it, the profile tab grows the
		// button and connects as the member: no target in the body.
		await saveCredentials(page, MEMBER_PAIR);
		await page.goto('/accounts');
		await openLinkedinPanel(page);
		await expect(page.getByTestId('setup-connect')).toBeVisible();
		await page.getByTestId('setup-connect').click();
		await expect.poll(() => connectPosts.length).toBe(2);
		expect(JSON.parse(connectPosts[1])).toEqual({});
	} finally {
		await clearCredentials(page);
		await page.unroute(CONNECT_ROUTE);
	}
});

test('an expired LinkedIn Page row reconnects through the org flow', async ({ page }) => {
	test.setTimeout(120_000);
	await page.goto('/accounts');
	const me = await page.request.get('/api/auth/me').then((r) => r.json());
	expect(me.user?.id).toBeTruthy();
	const connId = randomUUID();
	const connectPosts: string[] = [];
	await page.route(CONNECT_ROUTE, async (route) => {
		connectPosts.push(route.request().postData() ?? '');
		await route.fulfill({
			status: 500,
			contentType: 'application/json',
			body: JSON.stringify({ error: 'intercepted by the e2e spec' })
		});
	});
	try {
		await saveCredentials(page, PAGE_PAIR);
		seedExpiredOrgRow(connId, me.user.id);
		await page.goto('/accounts');
		// A click that lands before Svelte hydrates is lost with no error; the
		// POST is the effect here, so clickUntilVisible does not fit. Retry the
		// click, checking after each one so a fired POST is never doubled.
		const reconnect = page
			.getByTestId(`account-${connId}`)
			.getByRole('button', { name: 'Reconnect' });
		let posted = false;
		for (let attempt = 0; attempt < 5 && !posted; attempt++) {
			await reconnect.click();
			try {
				await expect.poll(() => connectPosts.length, { timeout: 1500 }).toBe(1);
				posted = true;
			} catch {
				// Nothing posted yet: the click may have landed too early.
			}
		}
		await expect.poll(() => connectPosts.length).toBe(1);
		expect(JSON.parse(connectPosts[0])).toEqual({ target: 'organization' });
	} finally {
		d1(`DELETE FROM connections WHERE id='${connId}'`);
		await clearCredentials(page);
		await page.unroute(CONNECT_ROUTE);
	}
});

test('reconnecting a Page row checks the Page pair, not the member pair', async ({ page }) => {
	test.setTimeout(120_000);
	await page.goto('/accounts');
	const me = await page.request.get('/api/auth/me').then((r) => r.json());
	expect(me.user?.id).toBeTruthy();
	const connId = randomUUID();
	const connectPosts: string[] = [];
	await page.route(CONNECT_ROUTE, async (route) => {
		connectPosts.push(route.request().postData() ?? '');
		await route.fulfill({
			status: 500,
			contentType: 'application/json',
			body: JSON.stringify({ error: 'intercepted by the e2e spec' })
		});
	});
	try {
		// The member pair is set and the Page pair is not: the Page row must
		// not connect with the member pair, and must not treat it as ready.
		await saveCredentials(page, MEMBER_PAIR);
		seedExpiredOrgRow(connId, me.user.id);
		await page.goto('/accounts');
		// The panel is the effect here, so the shared retry-click helper
		// covers the click-before-hydration race e2e-env documents.
		await clickUntilVisible(
			page,
			page.getByTestId(`account-${connId}`).getByRole('button', { name: 'Reconnect' }),
			page.getByTestId('platform-setup-panel')
		);
		// The panel opens on the Page tab, where the missing pair is
		// collected; the credentials step is open, tabs and all.
		await expect(page.getByTestId('linkedin-tab-page')).toHaveAttribute('aria-selected', 'true');
		await expect(credentialsStep(page)).toHaveAttribute('open', '');
		expect(connectPosts).toHaveLength(0);
	} finally {
		d1(`DELETE FROM connections WHERE id='${connId}'`);
		await clearCredentials(page);
		await page.unroute(CONNECT_ROUTE);
	}
});
