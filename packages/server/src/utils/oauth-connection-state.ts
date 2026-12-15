import { getDb, type DbClient } from '../db/client';
import { withTransaction } from '../db/transaction';
import { assertOAuthAccountGrant, oauthAccountAppMismatch, oauthAccountGrantError, oauthAccountOwnershipError } from '../authz/oauth-account-ownership';
import { getAuthProfileById, updateAuthProfile } from './auth-profiles';
import { getOAuthAuthMethods, normalizeConnectorAuthSchema } from './connector-auth';
import logger from './logger';
import {
  declaredOAuthScopes,
  getFeedRequiredScopes,
  hasAllScopes,
  normalizeScopeList,
  withOfflineAccessEvidence,
} from '../auth/oauth/scopes';
import {
  feedOperations,
  type FeedDefinition,
} from '../tools/admin/helpers/feed-helpers';

export const OAUTH_SCOPE_PAUSE_LAST_ERROR =
  'Required OAuth scopes are missing; reconnect the connection to grant access.';
export const OAUTH_MISSING_PERMISSIONS_ERROR_PREFIX =
  'Sign-in did not grant the required permissions: ';

/** Serialize consent against the account owner and its existing app binding. */
export async function lockOAuthAccountBinding(
  tx: DbClient,
  binding: {
    organizationId: string;
    authProfileId: number;
    appAuthProfileId: number | null;
    ownerUserId: string | null;
    reservePending?: boolean;
  },
): Promise<boolean> {
  const { organizationId, authProfileId, appAuthProfileId, ownerUserId, reservePending = false } = binding;
  const refuse = (reason:
    | 'missing_account_profile'
    | 'profile_owner'
    | 'backing_account_absent'
    | 'backing_account_owner'
    | 'backing_account_provider'
    | 'stored_app_mismatch'
    | 'live_connection_app_mismatch'
  ): false => {
    logger.warn({ reason, authProfileId, appAuthProfileId }, 'OAuth account binding refused');
    return false;
  };
  const [profile] = await tx`
    SELECT auth_data, account_id, profile_kind, created_by, provider FROM auth_profiles
    WHERE organization_id = ${organizationId} AND id = ${authProfileId}
      AND profile_kind = 'oauth_account'
    FOR UPDATE
  `;
  if (!profile) return refuse('missing_account_profile');
  if (oauthAccountOwnershipError(profile as { profile_kind: string; created_by: string | null }, ownerUserId)) return refuse('profile_owner');
  if (profile.account_id) {
    const [account] = await tx<{ userId: string; providerId: string }>`SELECT "userId", "providerId" FROM account WHERE id = ${profile.account_id}`;
    const error = oauthAccountGrantError(profile as { created_by: string | null; provider: string | null }, account);
    if (error) return refuse(error);
  }
  const stored = profile.auth_data?.app_auth_profile_id;
  if (oauthAccountAppMismatch(stored, appAuthProfileId)) return refuse('stored_app_mismatch');
  const conflicts = await tx`
    SELECT 1 FROM connections
    WHERE organization_id = ${organizationId} AND auth_profile_id = ${authProfileId}
      AND deleted_at IS NULL AND app_auth_profile_id IS NOT NULL
      AND app_auth_profile_id IS DISTINCT FROM ${appAuthProfileId}::bigint
    LIMIT 1
  `;
  if (conflicts.length > 0) return refuse('live_connection_app_mismatch');
  // Reserve the selected app on a pending account, so same-apply connection
  // creation and repeated consent links use it. Usable grants stay untouched.
  if (reservePending && !profile.account_id && appAuthProfileId !== null) {
    await tx`
      UPDATE auth_profiles
      SET auth_data = COALESCE(auth_data, '{}'::jsonb) || ${tx.json({ app_auth_profile_id: appAuthProfileId })}::jsonb
      WHERE organization_id = ${organizationId} AND id = ${authProfileId}
    `;
  }
  return true;
}

/**
 * SQL value for `connections.account_id`. The column marks the one live
 * connection per connector that owns an OAuth account
 * (`idx_connections_org_connector_account_live`). Further sources on the same
 * account (an explicit new slug or source config, or connections sharing one
 * auth profile) read credentials through their auth profile and stay unmarked,
 * so every write of the column goes through this rather than copying the
 * profile's account. `account`, `connectorKey` and `connectionId` take values
 * or SQL fragments; INSERTs omit `connectionId`.
 */
export function connectionAccountStamp(
  db: DbClient,
  target: { organizationId: string; connectorKey: unknown; account: unknown; connectionId?: unknown },
) {
  return db`(SELECT stamp.account_id FROM (SELECT (${target.account})::text AS account_id) stamp
    WHERE NOT EXISTS (
      SELECT 1 FROM connections holder
      WHERE holder.organization_id = ${target.organizationId}
        AND holder.connector_key = ${target.connectorKey}
        AND holder.account_id = stamp.account_id
        AND holder.deleted_at IS NULL
        ${target.connectionId === undefined ? db`` : db`AND holder.id <> ${target.connectionId}`}
    ))`;
}

/** The grant a reconciliation judged under the profile lock. */
interface OAuthGrantReconciliation {
  grantedScopes: string[];
  /** The connector's required scopes that grant does not cover. */
  missingScopes: string[];
}

/**
 * Reconcile profile, connection and feed status with the account's grant.
 * Returns the grant it judged, or null when it judged none (no account, or a
 * rebind since the first read, which reconciles on its own).
 */
export async function syncOAuthConnectionsForAuthProfile(
  organizationId: string,
  authProfileId: number
): Promise<OAuthGrantReconciliation | null> {
  const sql = getDb();
  const authProfile = await getAuthProfileById(organizationId, authProfileId);
  if (!authProfile || authProfile.profile_kind !== 'oauth_account') return null;
  await assertOAuthAccountGrant(sql, authProfile);

  if (!authProfile.account_id) {
    await sql`
      UPDATE connections
      SET status = CASE WHEN status = 'paused' THEN status ELSE 'pending_auth' END,
          account_id = NULL, updated_at = NOW()
      WHERE organization_id = ${organizationId}
        AND auth_profile_id = ${authProfileId}
        AND deleted_at IS NULL
    `;
    await sql`
      UPDATE feeds f
      SET status = 'paused',
          next_run_at = NULL,
          last_error = CASE
            WHEN f.status = 'active'
              THEN ${OAUTH_SCOPE_PAUSE_LAST_ERROR}
            ELSE f.last_error
          END,
          last_error_code = CASE
            WHEN f.status = 'active' THEN NULL
            ELSE f.last_error_code
          END,
          updated_at = NOW()
      FROM connections c
      WHERE f.connection_id = c.id
        AND c.organization_id = ${organizationId}
        AND c.auth_profile_id = ${authProfileId}
        AND c.deleted_at IS NULL
        AND f.deleted_at IS NULL
    `;
    return null;
  }

  const [connectorRow] = await sql`
    SELECT auth_schema, feeds_schema
    FROM connector_definitions
    WHERE organization_id = ${organizationId}
      AND key = ${authProfile.connector_key}
      AND status = 'active'
    ORDER BY updated_at DESC
    LIMIT 1
  `;

  const authSchema = normalizeConnectorAuthSchema(
    (connectorRow as { auth_schema?: unknown } | undefined)?.auth_schema ?? null
  );
  const oauthMethod = getOAuthAuthMethods(authSchema).find(
    (method) => method.provider.toLowerCase() === (authProfile.provider ?? '').toLowerCase()
  );
  const feedsSchema =
    (connectorRow as { feeds_schema?: Record<string, unknown> } | undefined)?.feeds_schema ??
    null;
  const declaredScopes = declaredOAuthScopes(oauthMethod, feedsSchema);
  const requiredScopes = normalizeScopeList(oauthMethod?.requiredScopes);
  // The account's current grant. Read again under the profile lock below,
  // since a consent may replace it after this first read.
  const readGrant = async (db: DbClient, accountId: string) => {
    const [accountRow] = await db<{ scope: string | null; accountId: string; hasRefreshToken: boolean }>`
      SELECT scope, "accountId", "refreshToken" IS NOT NULL AS "hasRefreshToken"
      FROM "account"
      WHERE id = ${accountId}
      LIMIT 1
    `;
    const accountGrantedScopes = withOfflineAccessEvidence(
      normalizeScopeList(accountRow?.scope),
      accountRow?.hasRefreshToken === true,
      declaredScopes
    );
    // Shared social-login accounts need per-connector attribution. Isolated
    // connector accounts keep their own grants, including scopes removed from
    // the manifest. Reconnect separately filters which scopes to request again.
    const grantedScopes = accountRow?.accountId?.startsWith('lobu-connector:')
      ? accountGrantedScopes
      : accountGrantedScopes.filter((scope) => hasAllScopes(declaredScopes, [scope]));
    // Optional permissions affect the capabilities that declare them, not the
    // health of every operation/feed backed by this account.
    return { grantedScopes, connectorScopesOk: hasAllScopes(grantedScopes, requiredScopes) };
  };
  const { grantedScopes, connectorScopesOk } = await readGrant(sql, authProfile.account_id);

  const feedRows = await sql`
    SELECT f.id, f.feed_key, f.status, f.last_error, c.id AS connection_id
    FROM feeds f
    JOIN connections c ON c.id = f.connection_id
    WHERE c.organization_id = ${organizationId}
      AND c.auth_profile_id = ${authProfileId}
      AND c.deleted_at IS NULL
      AND f.deleted_at IS NULL
  `;

  for (const row of feedRows as Array<{
    id: number;
    feed_key: string;
    status: string;
    last_error: string | null;
    connection_id: number;
  }>) {
    const feedScopesOk = hasAllScopes(
      grantedScopes,
      getFeedRequiredScopes(feedsSchema, row.feed_key)
    );
    const feedEligible = connectorScopesOk && feedScopesOk;
    const canSync = feedOperations(
      feedsSchema as Record<string, FeedDefinition> | null,
      row.feed_key
    ).includes('sync');
    const scopePaused = row.last_error === OAUTH_SCOPE_PAUSE_LAST_ERROR;
    if (row.status === 'active' && !feedEligible) {
      await sql`
        UPDATE feeds
        SET status = 'paused',
            next_run_at = NULL,
            last_error = ${OAUTH_SCOPE_PAUSE_LAST_ERROR},
            last_error_code = NULL,
            updated_at = NOW()
        WHERE id = ${row.id}
          AND status = 'active'
      `;
    } else if (row.status === 'paused' && feedEligible && scopePaused) {
      await sql`
        UPDATE feeds
        SET status = 'active',
            next_run_at = CASE
              WHEN ${canSync} AND schedule IS NOT NULL THEN NOW()
              ELSE NULL
            END,
            last_error = NULL,
            last_error_code = NULL,
            updated_at = NOW()
        WHERE id = ${row.id}
          AND status = 'paused'
          AND last_error = ${OAUTH_SCOPE_PAUSE_LAST_ERROR}
      `;
    } else if (row.status === 'active' && feedEligible && scopePaused) {
      await sql`
        UPDATE feeds
        SET last_error = NULL,
            last_error_code = NULL,
            updated_at = NOW()
        WHERE id = ${row.id}
          AND status = 'active'
          AND last_error = ${OAUTH_SCOPE_PAUSE_LAST_ERROR}
      `;
    }
  }

  // Lock the profile, then its connections: the order consent and a rejected
  // refresh take. Decide from the profile as it is now, since either may have
  // committed after the read above.
  return withTransaction(undefined, async (tx) => {
    const [current] = await tx<{
      slug: string;
      status: string;
      auth_data: Record<string, unknown> | null;
      account_id: string | null;
      provider: string | null;
    }>`
      SELECT slug, status, auth_data, account_id, provider
      FROM auth_profiles
      WHERE id = ${authProfileId}
        AND organization_id = ${organizationId}
      FOR UPDATE
    `;
    // A rebind since the read above reconciles with its own account's scopes.
    if (!current?.account_id || current.account_id !== authProfile.account_id) return null;

    // A profile revoked because the provider rejected its grant stays revoked:
    // stored scopes still look sufficient, but only a reconnect, which sets the
    // profile active before reconciling, recovers it.
    const grant = await readGrant(tx, current.account_id);
    const nextStatus =
      current.status === 'revoked' ? 'revoked' : grant.connectorScopesOk ? 'active' : 'pending_auth';
    const currentGrantedScopes = normalizeScopeList(current.auth_data?.granted_scopes);
    if (current.status !== nextStatus || currentGrantedScopes.join(' ') !== grant.grantedScopes.join(' ')) {
      await updateAuthProfile({
        organizationId,
        slug: current.slug,
        authData: { ...(current.auth_data ?? {}), granted_scopes: grant.grantedScopes },
        status: nextStatus,
        accountId: current.account_id,
        provider: current.provider,
      }, tx);
    }

    const connectionRows = await tx<{ id: number; status: string }>`
      SELECT id, status
      FROM connections
      WHERE organization_id = ${organizationId}
        AND auth_profile_id = ${authProfileId}
        AND deleted_at IS NULL
      ORDER BY id
      FOR UPDATE
    `;
    for (const row of connectionRows) {
      // A paused connection was stopped for a lifecycle reason (uninstall,
      // unpair, channel removal), not a credential one — renewing the grant
      // must not silently restart it. 'revoked' IS a credential failure, so a
      // fresh grant is exactly what recovers it.
      if (row.status === 'paused') continue;
      await tx`
        UPDATE connections
        SET status = ${nextStatus},
            error_message = CASE
              WHEN ${nextStatus === 'active'} AND starts_with(error_message, ${OAUTH_MISSING_PERMISSIONS_ERROR_PREFIX})
                THEN NULL
              ELSE error_message
            END,
            account_id = ${connectionAccountStamp(tx, { organizationId,
              connectorKey: tx`connections.connector_key`, connectionId: row.id, account: current.account_id })},
            updated_at = NOW()
        WHERE id = ${row.id}
      `;
    }
    return {
      grantedScopes: grant.grantedScopes,
      missingScopes: requiredScopes.filter((scope) => !hasAllScopes(grant.grantedScopes, [scope])),
    };
  });
}
