/** Taking away what a workspace's company sign-in gave. */

import { type DbClient, pgTextArray } from '../../db/client';
import { OAuthClientsStore } from '../oauth/clients';
import type { AuditedAccessToken } from '../tokens';
import { ssoProviderIdOf } from './access';

/**
 * End the access that apps and personal tokens have to a workspace, for these
 * people or for everyone. Returns the personal tokens, to record once committed.
 */
export async function revokeTokens(tx: DbClient, organizationId: string, userIds: string[] | null): Promise<AuditedAccessToken[]> {
  const people = userIds ? tx`AND user_id = ANY(${pgTextArray(userIds)}::text[])` : tx``;
  const covered = tx`(organization_id = ${organizationId} OR granted_organization_ids @> ${pgTextArray([organizationId])}::text[])`;
  const tokens = await tx<AuditedAccessToken>`
    UPDATE personal_access_tokens SET revoked_at = NOW(), updated_at = NOW()
    WHERE organization_id = ${organizationId} AND revoked_at IS NULL ${people}
    RETURNING id, organization_id, name, worker_id
  `;
  // Ordered, so two of these never wait on each other's client locks.
  const grants = await tx<{ client_id: string; user_id: string | null }>`
    SELECT DISTINCT client_id, ${userIds ? tx`user_id` : tx`NULL::text AS user_id`} FROM (
      SELECT client_id, user_id FROM oauth_tokens WHERE revoked_at IS NULL AND ${covered} ${people}
      UNION ALL SELECT client_id, user_id FROM oauth_authorization_codes WHERE ${covered} ${people}
      UNION ALL SELECT client_id, user_id FROM oauth_device_codes WHERE ${covered} ${people}
      UNION ALL SELECT client_id, user_id FROM mcp_sessions WHERE client_id IS NOT NULL AND organization_id = ${organizationId} ${people}
    ) grants
    ORDER BY 1, 2
  `;
  const clients = new OAuthClientsStore(tx);
  for (const grant of grants) {
    await clients.revokeClientForOrganization(grant.client_id, organizationId, grant.user_id, tx);
  }
  return tokens;
}

/**
 * Delete the provider, the sessions it opened (by cascade), its people's
 * accounts with it and their tokens for the workspace. The caller holds the
 * provider and the workspace. Returns the personal tokens it revoked.
 */
export async function deleteCompanySignIn(tx: DbClient, organizationId: string): Promise<AuditedAccessToken[]> {
  const providerId = ssoProviderIdOf(organizationId);
  const people = await tx<{ userId: string }>`SELECT DISTINCT "userId" FROM account WHERE "providerId" = ${providerId}`;
  // `ssoWorkspaceOfToken` recognises a limited token by its holder's account
  // with the provider, so the tokens go before the accounts do.
  const tokens = await revokeTokens(tx, organizationId, people.map((row) => row.userId));
  await tx`DELETE FROM account WHERE "providerId" = ${providerId}`;
  await tx`DELETE FROM "ssoProvider" WHERE "providerId" = ${providerId}`;
  return tokens;
}
