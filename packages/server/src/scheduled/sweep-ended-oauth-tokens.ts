/**
 * Ended OAuth token sweep.
 *
 * `oauth_tokens` keeps a row for every access and refresh token the gateway
 * issues, including each refresh rotation and every short-lived internal
 * service token, so without a sweep it only grows. Once a token has ended
 * (revoked or expired), nothing needs its row for long: verification, refresh,
 * and the live-login paths all require `revoked_at IS NULL AND expires_at >
 * now()`. The one exception is a public client's rotated refresh token, which
 * refresh still matches so a retry within 30 seconds gets the same successor
 * and a later replay is logged. Deleting that row 30 days on turns such a
 * replay into the same `invalid_grant` without the log line.
 *
 * This deletes rows revoked or expired more than 30 days ago, in batches, until
 * none remain. A live token never matches: it has `revoked_at IS NULL` and a
 * future `expires_at`. `parent_token_id` is ON DELETE SET NULL, so a live
 * successor of a swept parent survives with no parent. The audit trail in
 * `events` is untouched.
 *
 * The connected-apps inventory lists a registration while any token row names
 * the workspace, so an app tied to a workspace only through tokens swept here
 * drops off that workspace's list. An app homed in a workspace
 * (`oauth_clients.organization_id`) would stay listed, but the list takes its
 * owner from token rows, so it would turn into an ownerless entry that cannot
 * be grouped with its siblings. The sweep therefore also ends the home of an
 * app it leaves with no token row and no unexpired authorization or device
 * code, as Remove does. The app's next authenticated request re-homes it
 * (`touchClientActivity`). A grant committed while this runs can be missed by
 * that check; the worst case is a live app detached until that next request,
 * and the inventory still lists it through its token rows meanwhile.
 *
 * Single-claimant per tick via the runs-queue; pure Postgres, so it is correct
 * under N>1 app replicas. A row ended this long ago never becomes live again,
 * so an overlapping run only finds fewer rows to delete.
 */

import { getDb } from '../db/client';

const DEFAULT_BATCH_SIZE = 5_000;

export async function sweepEndedOAuthTokens(
  batchSize = DEFAULT_BATCH_SIZE,
): Promise<{ deletedTokens: number; detachedClients: number }> {
  const sql = getDb();
  let deletedTokens = 0;
  for (;;) {
    const batch = await sql`
      DELETE FROM oauth_tokens
      WHERE id IN (
        SELECT id FROM oauth_tokens
        WHERE revoked_at < now() - interval '30 days'
           OR expires_at < now() - interval '30 days'
        LIMIT ${batchSize}
      )
    `;
    deletedTokens += batch.count;
    if (batch.count < batchSize) break;
  }

  const detached = await sql`
    UPDATE oauth_clients oc
    SET organization_id = NULL, updated_at = now()
    WHERE oc.organization_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.client_id = oc.id)
      AND NOT EXISTS (
        SELECT 1 FROM oauth_authorization_codes ac
        WHERE ac.client_id = oc.id AND ac.expires_at > now()
      )
      AND NOT EXISTS (
        SELECT 1 FROM oauth_device_codes dc
        WHERE dc.client_id = oc.id AND dc.expires_at > now()
      )
  `;
  return { deletedTokens, detachedClients: detached.count };
}
