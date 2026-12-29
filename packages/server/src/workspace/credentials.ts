/**
 * The credentials a workspace saved, and their removal.
 *
 * The deletion request removes them with the rest of its transaction. The
 * erase repeats the one part no organization key reaches (`account` rows).
 */

import type { DbClient } from '../db/client';

/**
 * Remove every credential the workspace saved and switch off its connections
 * and feeds, inside the deletion request's transaction, which holds the
 * organization row `FOR UPDATE`.
 *
 * Auth profiles are blanked, not deleted: `runs.auth_profile_id` cascades, so
 * deleting one would delete its sign-in history and wait on a run that is
 * still finishing.
 *
 * The statement order is the lock order of the writers that do not take the
 * organization row first, so none of them can deadlock with a delete:
 * - restarting a sign-in: connect link, profile, connection
 * - an install transfer: installation, connection
 * - a finishing sync: feed, connection
 * - a token refresh: `account`, held for the provider's whole answer
 *
 * `agent_secrets` follows the profiles because every profile credential is
 * written under the profile's row lock: once this holds the profiles nothing
 * more is written, and the delete sees what was.
 */
export async function removeWorkspaceCredentials(
  tx: DbClient,
  organizationId: string,
): Promise<void> {
  // Company sign-in: its secret, its claim on the email domain, which another
  // workspace may now make, and (by cascade) the sessions it opened. The
  // `account` rows stay, because they are what limits the tokens those sessions
  // made to this workspace (`ssoWorkspaceOfToken`).
  await tx`DELETE FROM "ssoProvider" WHERE "organizationId" = ${organizationId}`;
  // Open sign-in links hold the PKCE verifier and are what a callback claims.
  await tx`DELETE FROM connect_tokens WHERE organization_id = ${organizationId}`;
  // Lock every profile, including one that is already blank: a write to it may
  // be in progress.
  await tx`SELECT id FROM auth_profiles WHERE organization_id = ${organizationId} ORDER BY id FOR UPDATE`;
  await tx`
    UPDATE auth_profiles
    SET auth_data = '{}'::jsonb, account_id = NULL, status = 'revoked', updated_at = now()
    WHERE organization_id = ${organizationId}
      AND (auth_data <> '{}'::jsonb OR account_id IS NOT NULL OR status <> 'revoked')
  `;
  // At most one workspace holds an app install (`app_installations_active_tenant`),
  // so an install left active would keep that GitHub or Slack account from
  // ever being connected to another one. A Slack install that was claimed but
  // never activated still carries its bot token.
  await tx`
    UPDATE app_installations
    SET status = CASE WHEN status IN ('active', 'pending') THEN 'suspended' ELSE status END,
        metadata = metadata - 'bot_token_enc',
        updated_at = now()
    WHERE organization_id = ${organizationId}
      AND (status IN ('active', 'pending') OR metadata ? 'bot_token_enc')
  `;
  // A deleted workspace keeps its rows indefinitely, so its sources are
  // switched off rather than left to every reader to filter: syncs, live
  // listeners, webhooks, membership syncs and the health sweeps all act on
  // active rows only.
  await tx`
    UPDATE feeds SET status = 'paused', next_run_at = NULL, updated_at = now()
    WHERE organization_id = ${organizationId} AND status = 'active'
  `;
  // Not only the active ones: a sign-in that finishes later turns a waiting or
  // failed connection active, but leaves a paused one alone.
  await tx`
    UPDATE connections SET status = 'paused', updated_at = now()
    WHERE organization_id = ${organizationId} AND status <> 'paused'
  `;
  await tx`
    UPDATE connections SET account_id = NULL
    WHERE organization_id = ${organizationId} AND account_id IS NOT NULL
  `;
  // A row saved per agent has no `organization_id`, and agent ids repeat
  // across workspaces, so those rows stay. They hold references only; the
  // values they name go here.
  await tx`DELETE FROM user_auth_profiles WHERE organization_id = ${organizationId}`;
  await tx`DELETE FROM agent_secrets WHERE organization_id = ${organizationId}`;
  await deleteWorkspaceConnectorAccounts(tx, organizationId);
}

/**
 * Delete the workspace's connector sign-ins from `account`.
 *
 * The connect callback names each one
 * `lobu-connector:<organization>:<connector>:<target>`. Every other row is a
 * person's own Lobu sign-in and is never touched, nor is a connector sign-in
 * another workspace uses.
 */
export async function deleteWorkspaceConnectorAccounts(
  tx: DbClient,
  organizationId: string,
): Promise<number> {
  const deleted = await tx`
    DELETE FROM account a
    WHERE starts_with(a."accountId", ${`lobu-connector:${organizationId}:`})
      AND NOT EXISTS (
        SELECT 1 FROM auth_profiles p
        WHERE p.account_id = a.id AND p.organization_id <> ${organizationId}
      )
      AND NOT EXISTS (
        SELECT 1 FROM connections c
        WHERE c.account_id = a.id AND c.organization_id <> ${organizationId}
      )
  `;
  return deleted.count;
}
