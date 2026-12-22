import { and, eq } from 'drizzle-orm';
import { LINKEDIN_MAX_CHARS } from './providers/linkedin';
import type { LinkedinOrganizationOption } from './providers/linkedin';
import { encryptJson } from './crypto';
import { newId, parseJson, type AppDb } from './db/client';
import { connections } from './db/schema';
import { findExistingConnection } from './oauth-callback';
import { forgetLinkedinLogoFailure } from './linkedin-logo-cache';

/** The org token plus the app pair that issued it, kept with the pick until
 *  the operator chooses pages, so page tokens never reach the browser. */
export interface LinkedinOrgPickBlob {
	accessToken: string;
	refreshToken?: string;
	expiresAt?: number;
	scopes?: string[];
	tokenType?: string;
	clientSecret: string;
	organizations: LinkedinOrganizationOption[];
}

export async function upsertLinkedinOrgConnection(input: {
	db: AppDb;
	userId: string;
	clientId: string;
	clientSecret: string;
	encryptionKey: string;
	token: Omit<LinkedinOrgPickBlob, 'clientSecret' | 'organizations'>;
	organization: LinkedinOrganizationOption;
}) {
	const handle = input.organization.vanityName ?? input.organization.name;
	const encrypted = await encryptJson(
		{
			accessToken: input.token.accessToken,
			refreshToken: input.token.refreshToken,
			expiresAt: input.token.expiresAt,
			tokenType: input.token.tokenType ?? 'Bearer',
			scopes: input.token.scopes,
			clientId: input.clientId,
			clientSecret: input.clientSecret
		},
		input.encryptionKey
	);
	const meta = {
		organizationUrn: input.organization.authorUrn,
		organizationId: input.organization.id,
		maxCharacters: LINKEDIN_MAX_CHARS
	};
	const now = new Date();
	const data = {
		displayName: input.organization.name,
		handle,
		credentialsEncrypted: encrypted,
		metaJson: JSON.stringify(meta),
		status: 'active' as const,
		updatedAt: now
	};
	// LinkedIn stores the logo's asset URN, not a URL: the Images API's
	// downloadUrl expires, the URN does not. listConnections resolves it. A
	// soft-failed profile fetch leaves avatarUrn absent, and an update must
	// never erase a previously stored URN with that absence.
	const avatarUrl = input.organization.avatarUrn ?? null;
	const linkedinRows = await input.db
		.select()
		.from(connections)
		.where(and(eq(connections.userId, input.userId), eq(connections.platform, 'linkedin')));
	// Only company-page rows are candidates: a member connection is a different
	// account, and this upsert taking it over — or the member callback taking an
	// org row over — would swap one kind of connection for the other. The org
	// rows are the ones whose meta carries an organizationUrn.
	const candidates = linkedinRows.filter((row) =>
		Boolean(parseJson<Record<string, unknown>>(row.metaJson, {}).organizationUrn)
	);
	const existing = findExistingConnection(
		candidates,
		handle,
		input.organization.id,
		'organizationId'
	);
	if (existing) {
		// A soft-failed profile fetch carries only the placeholder name: keep
		// the stored name and handle rather than overwrite them with it, the
		// same way the absence of a logo must not erase the stored URN.
		const keepStored = input.organization.nameFetched === false;
		const update = keepStored
			? {
					...data,
					displayName: existing.displayName ?? data.displayName,
					handle: existing.handle ?? data.handle
				}
			: data;
		await input.db
			.update(connections)
			.set(avatarUrl ? { ...update, avatarUrl } : update)
			.where(eq(connections.id, existing.id));
		const logoUrn = avatarUrl ?? existing.avatarUrl;
		if (logoUrn) await forgetLinkedinLogoFailure(input.db, logoUrn);
	} else {
		await input.db.insert(connections).values({
			id: newId(),
			userId: input.userId,
			platform: 'linkedin',
			...data,
			avatarUrl,
			createdAt: now
		});
	}
}
