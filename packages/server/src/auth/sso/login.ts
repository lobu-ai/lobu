/**
 * Signing in through a company's identity provider (SAML or OIDC).
 *
 * Better Auth's SSO plugin speaks the protocols. This file decides who may
 * come in: which Lobu account a verified identity belongs to, and that the
 * session it opens reaches only the workspace that owns the provider.
 */

import { decrypt, encrypt } from '@lobu/core';
import { sso, type SSOOptions, type SSOUserResolution } from '@better-auth/sso';
import type { BetterAuthPlugin, User } from 'better-auth';
import { getDb } from '../../db/client';
import logger from '../../utils/logger';
import { updateMemberEntityStatus } from '../../utils/member-entity';
import { addWorkspaceMember } from '../../workspace/add-member';
import { carriesDeletionMarker } from '../../workspace/deletion-state';

/** Also the DNS record's name, `_lobu-<provider id>`, which must fit in 63 characters. */
const DOMAIN_TOKEN_PREFIX = 'lobu';

type ResolveUser = NonNullable<SSOOptions['resolveUser']>;

export function emailDomain(email: string): string {
  return email.slice(email.lastIndexOf('@') + 1).trim().toLowerCase();
}

/**
 * Runs on every sign-in, in the transaction that creates the session. Queries
 * go through `database`: taking a second connection while holding the first can
 * leave many sign-ins at once waiting for each other.
 */
const resolveUser: ResolveUser = async (identity, { database }) => {
  try {
    return await findLobuAccount(identity, database);
  } catch (err) {
    // The plugin replaces whatever is thrown here with a fixed message.
    logger.error({ err, providerId: identity.providerId }, '[SSO] Could not match the identity to an account');
    throw err;
  }
};

async function findLobuAccount(
  { providerId, accountKey, providerUser }: Parameters<ResolveUser>[0],
  database: Parameters<ResolveUser>[1]['database'],
): Promise<SSOUserResolution> {
  const provider = await database.findOne<{ domain: string; domainVerified: boolean; organizationId: string }>({
    model: 'ssoProvider',
    where: [{ field: 'providerId', value: providerId }],
    select: ['domain', 'domainVerified', 'organizationId'],
  });
  const organization = provider && await database.findOne<{ metadata: string | null }>({
    model: 'organization',
    where: [{ field: 'id', value: provider.organizationId }],
    select: ['metadata'],
  });
  if (!provider?.domainVerified || !organization || carriesDeletionMarker(organization.metadata)) {
    return { action: 'reject', code: 'sso_unavailable', message: 'Company sign-in is not available for this workspace.' };
  }
  // The company proved it owns this domain, so it may speak for no other.
  if (emailDomain(providerUser.email) !== provider.domain) {
    return {
      action: 'reject',
      code: 'sso_email_domain',
      message: `Company sign-in works only with ${provider.domain} email addresses.`,
    };
  }

  const account = await database.findOne<{ userId: string }>({
    model: 'account',
    where: [
      { field: 'providerId', value: providerId },
      { field: 'accountId', value: accountKey.accountId },
    ],
  });
  if (account) return { action: 'link', userId: account.userId, profile: 'preserve' };

  const user = await database.findOne<User>({
    model: 'user',
    where: [{ field: 'email', value: providerUser.email.trim().toLowerCase() }],
  });
  if (!user) return { action: 'continue' };
  // Anyone can sign up with an address they do not own. Joining this person to
  // such an account would share it with whoever holds its password.
  if (!user.emailVerified) {
    return {
      action: 'reject',
      code: 'sso_email_unverified',
      message: 'This email already has a Lobu account that was never confirmed. Sign in once with an email link, then try company sign-in again.',
    };
  }
  return { action: 'link', userId: user.id, profile: 'preserve' };
}

/** Runs after every sign-in, so a person whose join failed is repaired by the next one. */
async function joinWorkspace(user: User, assertedEmail: string, organizationId: string): Promise<void> {
  const sql = getDb();
  // The provider vouched for this address, which is in the domain it proved.
  await sql`
    UPDATE "user" SET "emailVerified" = true
    WHERE id = ${user.id} AND NOT "emailVerified" AND lower(email) = lower(${assertedEmail.trim()})
  `;
  const [invitation] = await sql<{ id: string; role: string | null }>`
    SELECT id, role FROM invitation
    WHERE "organizationId" = ${organizationId} AND lower(email) = lower(${user.email})
      AND status = 'pending' AND "expiresAt" > NOW()
    ORDER BY "expiresAt" DESC LIMIT 1
  `;
  const membership = await addWorkspaceMember({
    organizationId,
    user,
    role: invitation?.role ?? 'member',
    summary: `Member "${user.name || 'a member'}" joined with company sign-in`,
  });
  if (!membership) throw new Error('The workspace membership was removed during sign-in');
  if (invitation) {
    await sql`UPDATE invitation SET status = 'accepted' WHERE id = ${invitation.id} AND status = 'pending'`;
    await updateMemberEntityStatus(organizationId, user.email, 'active');
  }
}

export function companySignIn(guardProviderMutation: SSOOptions['guardProviderMutation']): BetterAuthPlugin {
  const plugin = sso({
    guardProviderMutation,
    domainVerification: { enabled: true, tokenPrefix: DOMAIN_TOKEN_PREFIX },
    // `joinWorkspace` does it, for the workspace that owns the provider only.
    organizationProvisioning: { disabled: true },
    // Counted per person across workspaces; the database allows one per workspace.
    providersLimit: Number.MAX_SAFE_INTEGER,
    resolveUser,
    provisionUser: async ({ user, userInfo, provider }) => {
      if (!provider.organizationId) throw new Error('SSO provider has no workspace');
      await joinWorkspace(user, String(userInfo.email), provider.organizationId);
    },
    provisionUserOnEveryLogin: true,
    saml: { requireTimestamps: true, allowIdpInitiated: false },
  }) as unknown as BetterAuthPlugin;

  const encrypted = {
    input: (value: unknown) => (typeof value === 'string' ? encrypt(value) : value),
    output: (value: unknown) => (typeof value === 'string' ? decrypt(value) : value),
  };
  const fields = plugin.schema?.ssoProvider?.fields;
  if (!fields?.oidcConfig || !fields.samlConfig) throw new Error('The SSO plugin no longer declares its config columns');
  fields.oidcConfig.transform = encrypted as typeof fields.oidcConfig.transform;
  fields.samlConfig.transform = encrypted as typeof fields.samlConfig.transform;
  return plugin;
}
