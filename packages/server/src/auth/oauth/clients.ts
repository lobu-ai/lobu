/**
 * OAuth Clients Store
 *
 * Manages OAuth client registration and retrieval.
 * Implements RFC 7591 Dynamic Client Registration.
 */

import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { DbClient } from '../../db/client';
import { pgTextArray, parsePgTextArray } from '../../db/client';
import { recordLifecycleEvent } from '../../utils/insert-event';
import { deriveAppPrincipalId } from '../app-principal';
import { assertMayGrantWorkspaces } from '../sso/access';
import { ToolUserError } from '../../utils/errors';
import { organizationLiveSql } from '../../workspace/deletion-state';
import { canonicalizeOAuthScopeGrant } from './scopes';
import type { OAuthClient, OAuthClientMetadata, StoredOAuthClient } from './types';
import { generateClientId, generateClientSecret, parseScopes } from './utils';

export type OAuthMcpLevel = 'read' | 'write' | 'admin';

type OrganizationClient = OAuthClient & {
  metadata: Record<string, unknown>;
  user_name?: string;
  user_email?: string;
  owner_user_id: string | null;
  active_token_count: number;
  /** How the newest grant to this workspace was issued; keys the app's policy principal. */
  authorization_grant_type: 'authorization_code' | 'device_code' | null;
};

/** Keep the native inventory and the read tool on the same name and policy identity. */
export function connectedAppIdentity(client: OrganizationClient) {
  // initialize describes the driving process. It can change on every connection,
  // so it must never override the registered name or determine the policy key.
  const info = client.metadata.last_client_info;
  const name = info && typeof info === 'object' && 'name' in info ? info.name : null;
  const drivenBy = typeof name === 'string' ? name.trim() || null : null;
  return {
    title: client.client_name?.trim() || drivenBy,
    drivenBy,
    connected: client.active_token_count > 0,
    appKey: deriveAppPrincipalId({
      kind: 'oauth',
      clientId: client.client_id,
      clientName: client.client_name,
      authorizationGrantType: client.authorization_grant_type,
      redirectUris: client.redirect_uris,
    }),
  };
}

const MCP_LEVELS: readonly OAuthMcpLevel[] = ['read', 'write', 'admin'];

export type UpdateLoginResult =
  | { status: 'ok'; disconnected: boolean }
  | { status: 'not_found' }
  | { status: 'would_disconnect' }
  | { status: 'home_workspace'; organizationId: string }
  | { status: 'sso_required'; organizationId: string; message: string }
  | { status: 'too_many_workspaces'; limit: number };

export interface LiveLogin {
  clientId: string;
  clientName: string | null;
  redirectUris: string[];
  authorizationGrantType: 'authorization_code' | 'device_code' | null;
  createdAt: string;
  lastUsedAt: string | null;
  level: OAuthMcpLevel | null;
  grantedOrganizationIds: string[];
  /** Workspaces a live token is bound to (a device's home, a one-workspace login). */
  homeOrganizationIds: string[];
}

/**
 * The highest MCP level a stored scope string carries, read the way
 * authentication reads it (`parseScopes`): a missing scope is the default
 * grant, not none.
 */
export function mcpLevelOf(scope: string | null | undefined): OAuthMcpLevel | null {
  const scopes = new Set(parseScopes(scope));
  for (const level of [...MCP_LEVELS].reverse()) {
    if (scopes.has(`mcp:${level}`)) return level;
  }
  return null;
}

/**
 * Set a stored scope's MCP level, up or down, in the cumulative form consent
 * persists (`canonicalizeOAuthScopeGrant`). Other scopes are kept.
 */
function withMcpLevel(scope: string | null | undefined, level: OAuthMcpLevel | null): string | null {
  if (!level || mcpLevelOf(scope) === level) return scope ?? null;
  const others = parseScopes(scope).filter((value) => !value.startsWith('mcp:'));
  return canonicalizeOAuthScopeGrant([`mcp:${level}`, ...others].join(' '));
}

// Unauthenticated callers reach these checks; the synchronous form would hold
// the event loop for each one.
const scrypt = promisify<string, Buffer, number, Buffer>(scryptCallback);

/**
 * Hash a client secret using scrypt (similar security to bcrypt)
 * Format: salt:hash (both hex encoded)
 */
export async function hashClientSecret(secret: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(secret, salt, 64);
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}

/**
 * Verify a client secret against a stored hash
 */
async function verifyClientSecret(secret: string, storedHash: string): Promise<boolean> {
  try {
    const [saltHex, hashHex] = storedHash.split(':');
    if (!saltHex || !hashHex) return false;

    const salt = Buffer.from(saltHex, 'hex');
    const expectedHash = Buffer.from(hashHex, 'hex');
    const actualHash = await scrypt(secret, salt, 64);

    return timingSafeEqual(expectedHash, actualHash);
  } catch {
    return false;
  }
}

/**
 * Whether the organization still holds a grant this registration can use: a
 * live token, an unexpired authorization code, or a pending or approved device
 * code. `userId` narrows it to one person's grants. Callers hold the
 * registration lock, so no grant can land after the answer.
 */
async function hasLiveGrant(
  tx: DbClient,
  params: { clientId: string; organizationId: string; userId?: string | null }
): Promise<boolean> {
  const { clientId, organizationId, userId } = params;
  const organization = pgTextArray([organizationId]);
  const [grant] = await tx<{ live: boolean }>`
    SELECT (
      EXISTS (
        SELECT 1 FROM oauth_tokens
        WHERE client_id = ${clientId}
          AND (organization_id = ${organizationId} OR granted_organization_ids @> ${organization}::text[])
          AND revoked_at IS NULL
          AND expires_at > NOW()
          ${userId ? tx`AND user_id = ${userId}` : tx``}
      )
      OR EXISTS (
        SELECT 1 FROM oauth_authorization_codes
        WHERE client_id = ${clientId}
          AND (organization_id = ${organizationId} OR granted_organization_ids @> ${organization}::text[])
          AND expires_at > NOW()
          ${userId ? tx`AND user_id = ${userId}` : tx``}
      )
      OR EXISTS (
        SELECT 1 FROM oauth_device_codes
        WHERE client_id = ${clientId}
          AND (organization_id = ${organizationId} OR granted_organization_ids @> ${organization}::text[])
          AND status IN ('pending', 'approved')
          AND expires_at > NOW()
          ${userId ? tx`AND user_id = ${userId}` : tx``}
      )
    ) AS live
  `;
  return grant.live;
}

/**
 * OAuth Clients Store
 *
 * Handles dynamic client registration and client lookup.
 */
export class OAuthClientsStore {
  constructor(private sql: DbClient) {}

  async touchClientActivity(params: {
    clientId: string;
    organizationId?: string | null;
    userId?: string | null;
    userAgent?: string | null;
    clientInfo?: Record<string, unknown> | null;
    capabilities?: Record<string, unknown> | null;
  }): Promise<void> {
    const now = Date.now();
    const organizationId = params.organizationId ?? null;
    const userId = params.userId ?? null;
    const details: Record<string, unknown> = {};

    if (params.userAgent) details.last_user_agent = params.userAgent;
    if (params.clientInfo) details.last_client_info = params.clientInfo;
    if (params.capabilities) details.last_capabilities = params.capabilities;

    // This runs on every MCP request and each rewrite leaves a dead row behind,
    // so write only when a recorded detail changes or last_seen_at is more than
    // five minutes old.
    await this.sql`
      UPDATE oauth_clients
      SET
        organization_id = COALESCE(organization_id, ${organizationId}),
        user_id = COALESCE(user_id, ${userId}),
        metadata = COALESCE(metadata, '{}'::jsonb) || ${this.sql.json({ ...details, last_seen_at: now })}::jsonb,
        updated_at = NOW()
      WHERE id = ${params.clientId}
        AND (
          (organization_id IS NULL AND ${organizationId}::text IS NOT NULL)
          OR (user_id IS NULL AND ${userId}::text IS NOT NULL)
          OR COALESCE(metadata, '{}'::jsonb) IS DISTINCT FROM
            (COALESCE(metadata, '{}'::jsonb) || ${this.sql.json(details)}::jsonb)
          OR CASE
            WHEN jsonb_typeof(metadata->'last_seen_at') = 'number'
              THEN (metadata->>'last_seen_at')::numeric < ${now - 5 * 60_000}
            ELSE true
          END
        )
    `;
  }

  /**
   * Get a client by ID
   */
  async getClient(clientId: string): Promise<OAuthClient | null> {
    const result = await this.sql`
      SELECT * FROM oauth_clients WHERE id = ${clientId}
    `;

    if (result.length === 0) return null;

    const client = result[0] as StoredOAuthClient;
    return this.toOAuthClient(client);
  }

  /**
   * Register a new client (RFC 7591)
   *
   * @param metadata - Client metadata from registration request
   * @param userId - Optional user ID if client is user-owned
   * @param organizationId - Optional organization ID for scoping
   * @returns Full client info including credentials (shown once)
   */
  async registerClient(
    metadata: OAuthClientMetadata,
    userId?: string,
    organizationId?: string,
    extraMetadata?: Record<string, unknown>
  ): Promise<OAuthClient> {
    const clientId = generateClientId();
    const clientSecret = generateClientSecret();

    // Hash the client secret for storage
    const clientSecretHash = await hashClientSecret(clientSecret);

    // Client secret expires in 1 year
    const clientSecretExpiresAt = new Date(Date.now() + 365 * 24 * 3600 * 1000);

    await this.sql`
      INSERT INTO oauth_clients (
        id,
        client_secret,
        client_secret_expires_at,
        redirect_uris,
        token_endpoint_auth_method,
        grant_types,
        response_types,
        client_name,
        client_uri,
        logo_uri,
        scope,
        contacts,
        tos_uri,
        policy_uri,
        software_id,
        software_version,
        user_id,
        organization_id,
        metadata
      ) VALUES (
        ${clientId},
        ${clientSecretHash},
        ${clientSecretExpiresAt},
        ${pgTextArray(metadata.redirect_uris)}::text[],
        ${metadata.token_endpoint_auth_method || 'none'},
        ${pgTextArray(metadata.grant_types || ['authorization_code', 'refresh_token'])}::text[],
        ${pgTextArray(metadata.response_types || ['code'])}::text[],
        ${metadata.client_name || null},
        ${metadata.client_uri || null},
        ${metadata.logo_uri || null},
        ${metadata.scope || null},
        ${metadata.contacts ? pgTextArray(metadata.contacts) : null}::text[],
        ${metadata.tos_uri || null},
        ${metadata.policy_uri || null},
        ${metadata.software_id || null},
        ${metadata.software_version || null},
        ${userId || null},
        ${organizationId || null},
        ${this.sql.json(extraMetadata || {})}
      )
    `;

    if (organizationId) {
      recordLifecycleEvent({
        organizationId,
        entityType: 'client',
        op: 'created',
        entityId: clientId,
        summary: `Connected app "${metadata.client_name || clientId}" registered`,
        extra: { user_id: userId ?? null },
        createdBy: userId ?? null,
      });
    }

    return {
      ...metadata,
      client_id: clientId,
      client_secret: clientSecret, // Return plaintext, shown only during registration
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_secret_expires_at: Math.floor(clientSecretExpiresAt.getTime() / 1000),
    };
  }

  /**
   * Verify client credentials
   *
   * @param clientId - Client ID
   * @param clientSecret - Client secret to verify
   * @returns True if credentials are valid
   */
  async verifyClientCredentials(clientId: string, clientSecret: string): Promise<boolean> {
    const result = await this.sql`
      SELECT client_secret, client_secret_expires_at
      FROM oauth_clients
      WHERE id = ${clientId}
    `;

    if (result.length === 0) return false;

    const client = result[0] as Pick<
      StoredOAuthClient,
      'client_secret' | 'client_secret_expires_at'
    >;

    // Check if secret has expired
    if (client.client_secret_expires_at && new Date(client.client_secret_expires_at) < new Date()) {
      return false;
    }

    // Public clients (no secret)
    if (!client.client_secret) {
      return clientSecret === undefined || clientSecret === '';
    }

    // Verify the secret
    return verifyClientSecret(clientSecret, client.client_secret);
  }

  /**
   * Revoke a client's tokens and MCP sessions within one organization.
   *
   * A registration can hold grants for several people, so callers may scope
   * the operation to the owner displayed in the connected-apps inventory.
   * Omitting `userId` retains the org-wide operation used by administrative
   * cleanup paths. The registration remains intact for other organizations.
   *
   * A caller that must commit the revoke together with its own writes passes
   * its open `transaction`; otherwise the revoke runs in one of its own.
   */
  async revokeClientForOrganization(
    clientId: string,
    organizationId: string,
    userId?: string | null,
    transaction?: DbClient
  ): Promise<boolean> {
    const revoke = async (tx: DbClient): Promise<boolean> => {
      // Shared transaction mutex with auth-code/device exchange and refresh.
      // Once acquired, no token-issuing path for this registration can race
      // the grant narrowing below or re-mint a stale workspace snapshot.
      const clientLock = await tx`
        SELECT id FROM oauth_clients WHERE id = ${clientId} FOR UPDATE
      `;
      if (clientLock.length === 0) return false;

      const affectedUsers = await tx`
        SELECT DISTINCT user_id FROM (
          SELECT user_id
          FROM oauth_tokens
          WHERE client_id = ${clientId}
            AND (
              organization_id = ${organizationId}
              OR granted_organization_ids @> ${pgTextArray([organizationId])}::text[]
            )
            ${userId ? tx`AND user_id = ${userId}` : tx``}
          UNION ALL
          SELECT user_id
          FROM oauth_authorization_codes
          WHERE client_id = ${clientId}
            AND (
              organization_id = ${organizationId}
              OR granted_organization_ids @> ${pgTextArray([organizationId])}::text[]
            )
            ${userId ? tx`AND user_id = ${userId}` : tx``}
          UNION ALL
          SELECT user_id
          FROM oauth_device_codes
          WHERE client_id = ${clientId}
            AND (
              organization_id = ${organizationId}
              OR granted_organization_ids @> ${pgTextArray([organizationId])}::text[]
            )
            ${userId ? tx`AND user_id = ${userId}` : tx``}
          UNION ALL
          SELECT user_id
          FROM mcp_sessions
          WHERE client_id = ${clientId}
            AND organization_id = ${organizationId}
            ${userId ? tx`AND user_id = ${userId}` : tx``}
        ) affected_grants
        WHERE user_id IS NOT NULL
      `;
      const affectedUserIds = affectedUsers.map((row) => String(row.user_id));
      if (affectedUserIds.length === 0) return false;

      // Remove exhausted grants before narrowing so unrelated account-only
      // codes with an existing empty snapshot remain valid.
      const deletedAuthorizationCodes = await tx`
        DELETE FROM oauth_authorization_codes
        WHERE client_id = ${clientId}
          AND (
            organization_id = ${organizationId}
            OR (
              granted_organization_ids @> ${pgTextArray([organizationId])}::text[]
              AND cardinality(array_remove(granted_organization_ids, ${organizationId})) = 0
            )
          )
          ${userId ? tx`AND user_id = ${userId}` : tx``}
        RETURNING code
      `;
      const narrowedAuthorizationCodes = await tx`
        UPDATE oauth_authorization_codes
        SET granted_organization_ids = array_remove(granted_organization_ids, ${organizationId})
        WHERE client_id = ${clientId}
          AND organization_id IS DISTINCT FROM ${organizationId}
          AND granted_organization_ids @> ${pgTextArray([organizationId])}::text[]
          ${userId ? tx`AND user_id = ${userId}` : tx``}
        RETURNING code
      `;

      const deletedDeviceCodes = await tx`
        DELETE FROM oauth_device_codes
        WHERE client_id = ${clientId}
          AND (
            organization_id = ${organizationId}
            OR (
              granted_organization_ids @> ${pgTextArray([organizationId])}::text[]
              AND cardinality(array_remove(granted_organization_ids, ${organizationId})) = 0
            )
          )
          ${userId ? tx`AND user_id = ${userId}` : tx``}
        RETURNING device_code
      `;
      const narrowedDeviceCodes = await tx`
        UPDATE oauth_device_codes
        SET granted_organization_ids = array_remove(granted_organization_ids, ${organizationId})
        WHERE client_id = ${clientId}
          AND organization_id IS DISTINCT FROM ${organizationId}
          AND granted_organization_ids @> ${pgTextArray([organizationId])}::text[]
          ${userId ? tx`AND user_id = ${userId}` : tx``}
        RETURNING device_code
      `;

      const revokedTokens = await tx`
        UPDATE oauth_tokens
        SET
          granted_organization_ids = CASE
            WHEN organization_id = ${organizationId} THEN granted_organization_ids
            ELSE array_remove(granted_organization_ids, ${organizationId})
          END,
          revoked_at = CASE
            WHEN organization_id = ${organizationId}
              OR cardinality(array_remove(granted_organization_ids, ${organizationId})) = 0
            THEN NOW()
            ELSE revoked_at
          END
        WHERE client_id = ${clientId}
          AND (
            organization_id = ${organizationId}
            OR granted_organization_ids @> ${pgTextArray([organizationId])}::text[]
          )
          AND revoked_at IS NULL
          ${userId ? tx`AND user_id = ${userId}` : tx``}
        RETURNING id
      `;

      const deletedSessions = await tx`
        DELETE FROM mcp_sessions
        WHERE client_id = ${clientId}
          AND user_id = ANY(${pgTextArray(affectedUserIds)}::text[])
          -- Unscoped sessions may carry the removed workspace in their grant
          -- snapshot. Scoped sessions are pinned, so preserve a different org.
          AND (organization_id = ${organizationId} OR scoped_to_org = false)
        RETURNING session_id
      `;

      return (
        revokedTokens.length > 0 ||
        narrowedAuthorizationCodes.length > 0 ||
        deletedAuthorizationCodes.length > 0 ||
        narrowedDeviceCodes.length > 0 ||
        deletedDeviceCodes.length > 0 ||
        deletedSessions.length > 0
      );
    };
    return transaction ? revoke(transaction) : this.sql.begin(revoke);
  }

  /**
   * Revoke one person's grants, or everyone's without `userId`, only while the
   * organization still holds a live one. Returns `disconnected`, changing
   * nothing, when it holds none, so a revoke never reports success for an app
   * that had already signed out. The check runs under the registration lock
   * every token-issuing path takes, so no grant can land between the two.
   */
  async revokeConnectedClientForOrganization(params: {
    clientId: string;
    organizationId: string;
    userId: string | null;
  }): Promise<'revoked' | 'disconnected'> {
    const { clientId, organizationId, userId } = params;
    return this.sql.begin(async (tx) => {
      const [client] = await tx`
        SELECT id FROM oauth_clients WHERE id = ${clientId} FOR UPDATE
      `;
      if (!client || !(await hasLiveGrant(tx, { clientId, organizationId, userId }))) {
        return 'disconnected';
      }
      await this.revokeClientForOrganization(clientId, organizationId, userId, tx);
      return 'revoked';
    });
  }

  /**
   * Remove a registration an organization no longer uses from its connected-
   * apps inventory, the explicit end of a revoked or expired login.
   *
   * The inventory lists a registration for as long as the organization is its
   * home or any token row, live or dead, still names it, so a finished login
   * otherwise stays listed as disconnected until the daily sweep deletes its
   * rows 30 days after they end (`scheduled/sweep-ended-oauth-tokens.ts`).
   * This drops the organization from those dead rows: a row that names another
   * organization too only loses this one, and the rest are deleted. The registration row
   * itself stays, because other organizations and the app's own cached client
   * ID may still use it, and events keep naming it.
   *
   * Refuses with `connected`, changing nothing, while the organization holds a
   * live token or an unexpired code, for any user. It takes the registration
   * mutex every token-issuing path takes, so no grant can land between that
   * check and the removal. When the same app authorizes again, its new grant
   * lists it as connected.
   */
  async forgetClientForOrganization(params: {
    clientId: string;
    organizationId: string;
    removedBy: string | null;
  }): Promise<'forgotten' | 'connected' | 'absent'> {
    const { clientId, organizationId } = params;
    const organization = pgTextArray([organizationId]);
    return this.sql.begin(async (tx) => {
      const [client] = await tx<{ client_name: string | null; software_id: string | null }>`
        SELECT client_name, software_id FROM oauth_clients WHERE id = ${clientId} FOR UPDATE
      `;
      if (!client) return 'absent';

      if (await hasLiveGrant(tx, { clientId, organizationId })) return 'connected';

      // A legacy row without a grant snapshot names only its organization_id.
      const narrowed = await tx<{ user_id: string; created_at: Date }>`
        UPDATE oauth_tokens
        SET
          granted_organization_ids = array_remove(granted_organization_ids, ${organizationId}),
          organization_id = NULLIF(organization_id, ${organizationId})
        WHERE client_id = ${clientId}
          AND (organization_id = ${organizationId} OR granted_organization_ids @> ${organization}::text[])
          AND cardinality(array_remove(
            array_remove(COALESCE(granted_organization_ids, ARRAY[]::text[]) || organization_id, ${organizationId}),
            NULL
          )) > 0
        RETURNING user_id, created_at
      `;
      const deleted = await tx<{ user_id: string; created_at: Date }>`
        DELETE FROM oauth_tokens
        WHERE client_id = ${clientId}
          AND (organization_id = ${organizationId} OR granted_organization_ids @> ${organization}::text[])
        RETURNING user_id, created_at
      `;
      const detached = await tx`
        UPDATE oauth_clients SET organization_id = NULL, updated_at = NOW()
        WHERE id = ${clientId} AND organization_id = ${organizationId}
        RETURNING id
      `;
      if (narrowed.length === 0 && deleted.length === 0 && detached.length === 0) {
        return 'absent';
      }
      // Without a live grant these sessions can no longer authenticate; drop
      // them so nothing in the organization still shows the app as active.
      await tx`
        DELETE FROM mcp_sessions
        WHERE client_id = ${clientId} AND organization_id = ${organizationId}
      `;

      // The token rows were the only record of who granted the app access and
      // when; the audit event carries that forward.
      const grants = [...narrowed, ...deleted];
      // A long-lived login leaves a token pair per refresh, so no spread here.
      const lastGrantAt = grants.reduce(
        (latest, row) => Math.max(latest, new Date(row.created_at).getTime()),
        0
      );
      await recordLifecycleEvent(
        {
          organizationId,
          entityType: 'client',
          op: 'deleted',
          entityId: clientId,
          summary: `Connected app "${client.client_name || clientId}" removed`,
          extra: {
            software_id: client.software_id,
            granted_by_user_ids: [...new Set(grants.map((row) => row.user_id))],
            last_granted_at: lastGrantAt > 0 ? new Date(lastGrantAt).toISOString() : null,
          },
          createdBy: params.removedBy,
        },
        tx
      );
      return 'forgotten';
    });
  }

  /**
   * Change one person's live login for a client, all or nothing: add
   * workspaces, remove workspaces, and set its MCP level up or down. It edits
   * the live token rows (and any unexpired code still in flight) in place, so
   * the app's next request sees the change with no reconnect. It never touches
   * another person's grants or non-MCP scopes. Membership and role checks
   * belong to the caller.
   *
   * A change that leaves the login no workspace ends it, and needs
   * `disconnect`. A workspace a token is bound to cannot be dropped on its own.
   */
  async updateLogin(params: {
    clientId: string;
    userId: string;
    add: readonly string[];
    remove: readonly string[];
    level: OAuthMcpLevel | null;
    disconnect: boolean;
    maxWorkspaces: number;
  }): Promise<UpdateLoginResult> {
    const { clientId, userId, add, remove, level, disconnect, maxWorkspaces } = params;
    return this.sql.begin(async (tx) => {
      const readGrants = async () => {
        const live = await tx`
          SELECT id, scope, organization_id, granted_organization_ids
          FROM oauth_tokens
          WHERE client_id = ${clientId}
            AND user_id = ${userId}
            AND revoked_at IS NULL
            AND expires_at > NOW()
        `;
        const authorizationCodes = await tx`
          SELECT code, scope, organization_id, granted_organization_ids FROM oauth_authorization_codes
          WHERE client_id = ${clientId}
            AND user_id = ${userId}
            AND expires_at > NOW()
            AND granted_organization_ids IS NOT NULL
        `;
        const deviceCodes = await tx`
          SELECT device_code, scope, organization_id, granted_organization_ids FROM oauth_device_codes
          WHERE client_id = ${clientId}
            AND user_id = ${userId}
            AND expires_at > NOW()
            AND granted_organization_ids IS NOT NULL
        `;
        return { live, authorizationCodes, deviceCodes };
      };
      const grantedIds = (row: Record<string, unknown>) =>
        parsePgTextArray(row.granted_organization_ids as string | null);
      const workspacesToGrant = (rows: readonly Record<string, unknown>[]) => new Set([
        ...add,
        ...rows.flatMap((row) => {
          const current = mcpLevelOf(row.scope as string | null);
          if (!level || (current && MCP_LEVELS.indexOf(level) <= MCP_LEVELS.indexOf(current))) {
            return [];
          }
          return [...grantedIds(row), ...(row.organization_id ? [row.organization_id as string] : [])]
            .filter((id) => !remove.includes(id));
        }),
      ]);
      // A level-only save can widen an older token or a pending code even
      // when the login's highest retained level already matches the request.
      const before = level ? await readGrants() : null;
      const checkedWorkspaces = workspacesToGrant(before
        ? [...before.live, ...before.authorizationCodes, ...before.deviceCodes]
        : []);
      // Workspace before client, the order "require company sign-in" locks in,
      // and in id order so two saves cannot deadlock.
      for (const organizationId of [...checkedWorkspaces].sort()) {
        try {
          await assertMayGrantWorkspaces(tx, userId, [organizationId]);
        } catch (error) {
          if (!(error instanceof ToolUserError)) throw error;
          return { status: 'sso_required' as const, organizationId, message: error.message };
        }
      }
      // Same mutex as revoke, refresh, and code exchange.
      const clientLock = await tx`
        SELECT id FROM oauth_clients WHERE id = ${clientId} FOR UPDATE
      `;
      if (clientLock.length === 0) return { status: 'not_found' as const };

      // A code still in flight must not mint a token with the old grant
      // afterwards, so it changes too. That includes a code already claimed
      // whose exchange is waiting on this lock: the exchange re-reads the
      // code's grant and scope once it holds it.
      const { live, authorizationCodes, deviceCodes } = await readGrants();
      if (live.length === 0) return { status: 'not_found' as const };

      const grants = [...live, ...authorizationCodes, ...deviceCodes];
      // Re-read after the client lock, as refresh and code exchange do. Never
      // take another workspace lock in the opposite order if a concurrent
      // grant introduced a new target; abort before changing any access.
      if ([...workspacesToGrant(grants)].some((id) => !checkedWorkspaces.has(id))) {
        throw new Error('The login changed while checking grant permission. Retry the access update.');
      }
      const nextIds = (row: Record<string, unknown>) => [
        ...new Set([...grantedIds(row).filter((id) => !remove.includes(id)), ...add]),
      ];

      if (remove.length > 0) {
        // Only workspaces the person can still reach keep a login alive.
        const remaining = await tx`
          SELECT 1 FROM member m JOIN organization o ON o.id = m."organizationId"
          WHERE m."userId" = ${userId}
            AND o.id = ANY(${pgTextArray([...new Set(live.flatMap(nextIds))])}::text[])
            AND ${tx.unsafe(organizationLiveSql('o'))}
          LIMIT 1
        `;
        if (remaining.length === 0) {
          if (!disconnect) return { status: 'would_disconnect' as const };
          await tx`
            UPDATE oauth_tokens SET revoked_at = NOW()
            WHERE client_id = ${clientId} AND user_id = ${userId} AND revoked_at IS NULL
          `;
          await tx`DELETE FROM oauth_authorization_codes WHERE client_id = ${clientId} AND user_id = ${userId}`;
          await tx`DELETE FROM oauth_device_codes WHERE client_id = ${clientId} AND user_id = ${userId}`;
          await tx`DELETE FROM mcp_sessions WHERE client_id = ${clientId} AND user_id = ${userId}`;
          return { status: 'ok' as const, disconnected: true };
        }
        const home = live.find((row) => remove.includes(row.organization_id as string));
        if (home) {
          return { status: 'home_workspace' as const, organizationId: home.organization_id as string };
        }
      }

      // Every grant this widens must stay within the limit, or a pending code
      // would be widened into a grant its exchange then rejects.
      if (
        grants.some((row) => {
          const next = nextIds(row).length;
          return next > maxWorkspaces && next > grantedIds(row).length;
        })
      ) {
        return { status: 'too_many_workspaces' as const, limit: maxWorkspaces };
      }

      // Added workspaces go in before removed ones come out, so a connection
      // that swaps its only workspace survives.
      const widened = (row: Record<string, unknown>) =>
        pgTextArray([...new Set([...grantedIds(row), ...add])]);
      for (const row of live) {
        await tx`
          UPDATE oauth_tokens
          SET granted_organization_ids = ${widened(row)}::text[],
              scope = ${withMcpLevel(row.scope as string | null, level)}
          WHERE id = ${row.id as string}
        `;
      }
      for (const row of authorizationCodes) {
        await tx`
          UPDATE oauth_authorization_codes
          SET granted_organization_ids = ${widened(row)}::text[],
              scope = ${withMcpLevel(row.scope as string | null, level)}
          WHERE code = ${row.code as string}
        `;
      }
      for (const row of deviceCodes) {
        await tx`
          UPDATE oauth_device_codes
          SET granted_organization_ids = ${widened(row)}::text[],
              scope = ${withMcpLevel(row.scope as string | null, level)}
          WHERE device_code = ${row.device_code as string}
        `;
      }
      for (const organizationId of remove) {
        await this.revokeClientForOrganization(clientId, organizationId, userId, tx);
      }
      return { status: 'ok' as const, disconnected: false };
    });
  }

  /**
   * One person's live login for a client: the highest retained MCP level and
   * union of all live tokens' workspace grants, plus the client's registration.
   * A narrower refresh or reauthorization does not revoke older access tokens.
   * Null when the person holds no live token for it, so callers never confirm
   * that someone else's login exists.
   */
  async getLiveLogin(clientId: string, userId: string): Promise<LiveLogin | null> {
    const rows = await this.sql`
      SELECT
        t.scope, t.organization_id, t.granted_organization_ids, t.authorization_grant_type,
        c.client_name, c.redirect_uris, c.created_at, c.metadata
      FROM oauth_tokens t
      JOIN oauth_clients c ON c.id = t.client_id
      WHERE t.client_id = ${clientId}
        AND t.user_id = ${userId}
        AND t.revoked_at IS NULL
        AND t.expires_at > NOW()
      ORDER BY t.created_at DESC
    `;
    const row = rows[0];
    if (!row) return null;
    const metadata = (row.metadata ?? {}) as Record<string, unknown>;
    const levels = new Set(rows.map((token) => mcpLevelOf(token.scope as string | null)));
    const level = [...MCP_LEVELS].reverse().find((candidate) => levels.has(candidate)) ?? null;
    const grantedOrganizationIds = new Set(rows.flatMap((token) =>
      parsePgTextArray(token.granted_organization_ids as string | null)
    ));
    return {
      clientId,
      clientName: (row.client_name as string | null) ?? null,
      redirectUris: parsePgTextArray(row.redirect_uris as string | null),
      authorizationGrantType: (row.authorization_grant_type as LiveLogin['authorizationGrantType']) ?? null,
      createdAt: new Date(row.created_at as string | Date).toISOString(),
      lastUsedAt: typeof metadata.last_seen_at === 'number' ? new Date(metadata.last_seen_at).toISOString() : null,
      level,
      grantedOrganizationIds: [...grantedOrganizationIds],
      homeOrganizationIds: [...new Set(rows.flatMap((token) =>
        token.organization_id ? [token.organization_id as string] : []
      ))],
    };
  }

  /**
   * List clients for an organization with user info and active token counts.
   * Discovers clients via tokens and unexpired approved grant codes since dynamic
   * client registration (RFC 7591) happens before user auth, so clients may
   * not have organization_id set.
   */
  async listClientsByOrganization(organizationId: string): Promise<OrganizationClient[]> {
    const result = await this.sql`
      SELECT
        oc.*,
        COALESCE(token_owner.user_name, code_owner.user_name) AS user_name,
        COALESCE(token_owner.user_email, code_owner.user_email) AS user_email,
        COALESCE(token_owner.token_user_id, code_owner.code_user_id) AS owner_user_id,
        COALESCE(token_counts.active_token_count, 0)::int AS active_token_count,
        CASE WHEN token_owner.token_user_id IS NOT NULL
          THEN token_owner.authorization_grant_type
          ELSE code_owner.authorization_grant_type
        END AS authorization_grant_type
      FROM oauth_clients oc
      LEFT JOIN LATERAL (
        -- Prefer a live grant so a connected row names the person whose access
        -- the revoke action can actually remove. Fall back to the newest stale
        -- grant for disconnected registrations.
        SELECT u.name AS user_name, u.email AS user_email, ot.user_id AS token_user_id,
          ot.authorization_grant_type
        FROM oauth_tokens ot
        LEFT JOIN "user" u ON u.id = ot.user_id
        WHERE ot.client_id = oc.id
          AND (
            ot.organization_id = ${organizationId}
            OR ot.granted_organization_ids @> ${pgTextArray([organizationId])}::text[]
          )
        ORDER BY
          (ot.revoked_at IS NULL AND ot.expires_at > NOW()) DESC,
          ot.created_at DESC,
          ot.id DESC
        LIMIT 1
      ) token_owner ON true
      LEFT JOIN LATERAL (
        SELECT u.name AS user_name, u.email AS user_email, grant_row.user_id AS code_user_id,
          grant_row.authorization_grant_type
        FROM (
          SELECT ac.user_id, ac.created_at, ac.code AS grant_id, 'authorization_code' AS authorization_grant_type
          FROM oauth_authorization_codes ac
          WHERE ac.client_id = oc.id
            AND ac.expires_at > NOW()
            AND (
              ac.organization_id = ${organizationId}
              OR ac.granted_organization_ids @> ${pgTextArray([organizationId])}::text[]
            )
          UNION ALL
          SELECT dc.user_id, dc.created_at, dc.device_code AS grant_id, 'device_code' AS authorization_grant_type
          FROM oauth_device_codes dc
          WHERE dc.client_id = oc.id
            AND dc.user_id IS NOT NULL
            AND dc.status = 'approved'
            AND dc.expires_at > NOW()
            AND (
              dc.organization_id = ${organizationId}
              OR dc.granted_organization_ids @> ${pgTextArray([organizationId])}::text[]
            )
        ) grant_row
        LEFT JOIN "user" u ON u.id = grant_row.user_id
        ORDER BY grant_row.created_at DESC, grant_row.grant_id DESC
        LIMIT 1
      ) code_owner ON true
      LEFT JOIN LATERAL (
        SELECT
          COUNT(*) FILTER (
            WHERE ot.revoked_at IS NULL AND ot.expires_at > NOW()
          )::int AS active_token_count
        FROM oauth_tokens ot
        WHERE ot.client_id = oc.id
          AND (
            ot.organization_id = ${organizationId}
            OR ot.granted_organization_ids @> ${pgTextArray([organizationId])}::text[]
          )
      ) token_counts ON true
      WHERE oc.organization_id = ${organizationId}
         OR EXISTS (
           SELECT 1 FROM oauth_tokens ot2
           WHERE ot2.client_id = oc.id
             AND (
               ot2.organization_id = ${organizationId}
               OR ot2.granted_organization_ids @> ${pgTextArray([organizationId])}::text[]
             )
         )
         OR code_owner.code_user_id IS NOT NULL
      ORDER BY oc.created_at DESC
    `;

    return result.map((row) => {
      const client = this.toOAuthClient(row as unknown as StoredOAuthClient);
      return {
        ...client,
        user_name: (row as Record<string, unknown>).user_name as string | undefined,
        user_email: (row as Record<string, unknown>).user_email as string | undefined,
        owner_user_id:
          ((row as Record<string, unknown>).owner_user_id as string | null) ?? null,
        active_token_count: (row as Record<string, unknown>).active_token_count as number,
        authorization_grant_type:
          ((row as Record<string, unknown>).authorization_grant_type as
            | 'authorization_code'
            | 'device_code'
            | null) ?? null,
      };
    });
  }

  /**
   * Convert stored client to OAuthClient (without secret)
   */
  private toOAuthClient(
    stored: StoredOAuthClient
  ): OAuthClient & { metadata: Record<string, unknown> } {
    return {
      client_id: stored.id,
      // Never return the secret after registration
      client_id_issued_at: Math.floor(new Date(stored.client_id_issued_at).getTime() / 1000),
      client_secret_expires_at: stored.client_secret_expires_at
        ? Math.floor(new Date(stored.client_secret_expires_at).getTime() / 1000)
        : undefined,
      // `text[]` columns arrive as the raw literal `{a,b}` because the pool
      // runs `fetch_types: false`. Parse at this boundary — it is the single
      // read path for both getClient() and listClientsByOrganization(), and
      // callers do membership tests (`redirect_uris.includes(...)`) that
      // silently degrade to substring matching against a string.
      redirect_uris: parsePgTextArray(stored.redirect_uris),
      token_endpoint_auth_method:
        (stored.token_endpoint_auth_method as
          | 'none'
          | 'client_secret_post'
          | 'client_secret_basic') || 'none',
      grant_types: parsePgTextArray(stored.grant_types),
      response_types: parsePgTextArray(stored.response_types),
      client_name: stored.client_name || undefined,
      client_uri: stored.client_uri || undefined,
      logo_uri: stored.logo_uri || undefined,
      scope: stored.scope || undefined,
      contacts: stored.contacts ? parsePgTextArray(stored.contacts) : undefined,
      tos_uri: stored.tos_uri || undefined,
      policy_uri: stored.policy_uri || undefined,
      software_id: stored.software_id || undefined,
      software_version: stored.software_version || undefined,
      metadata: stored.metadata || {},
    };
  }
}

/**
 * Settle one registration homed in an organization that is being deleted,
 * inside the caller's transaction. Returns null once none is homed there.
 *
 * `oauth_clients.organization_id` records only the first organization that
 * authorized a registration (`touchClientActivity`); one registration, such as
 * a CLI login, then holds grants for many. The organization foreign key
 * cascades, so a registration left homed there is deleted with the
 * organization, taking every other organization's tokens with it and
 * rewriting `events.client_id` for all of its events in one statement.
 *
 * The organization's own grants are revoked first, exactly as a connected-app
 * revoke does. A registration nothing else uses is then deleted. One that is
 * still used (a live grant or session, or an event that names it) only loses
 * its home, and the next organization to use it adopts it.
 *
 * Nothing here scales with a registration's event history: the event probe
 * stops at its first row. A registration is deleted only when no event names
 * it, which leaves its `events.client_id` ON DELETE SET NULL action nothing to
 * rewrite. The caller removes the organization's own events first.
 */
export async function releaseClientHomedInOrganization(
  tx: DbClient,
  organizationId: string
): Promise<'deleted' | 'detached' | null> {
  // The registration mutex every token-issuing path takes. Holding it from
  // here means no exchange or refresh can mint a grant the probes below
  // missed. It also blocks event writes that name the registration, so this
  // transaction has to stay short.
  const [homed] = await tx<{ id: string }>`
    SELECT id FROM oauth_clients
    WHERE organization_id = ${organizationId}
    LIMIT 1
    FOR UPDATE
  `;
  if (!homed) return null;
  const clientId = homed.id;

  await new OAuthClientsStore(tx).revokeClientForOrganization(clientId, organizationId, null, tx);

  // What is left after the revoke belongs to another organization or to an
  // account-only grant. Credentials are a few indexed rows per registration,
  // so they answer first; most shared registrations never reach the events.
  const [credentials] = await tx<{ live: boolean }>`
    SELECT (
      EXISTS (
        SELECT 1 FROM oauth_tokens
        WHERE client_id = ${clientId} AND revoked_at IS NULL AND expires_at > NOW()
      )
      OR EXISTS (
        SELECT 1 FROM oauth_authorization_codes
        WHERE client_id = ${clientId} AND expires_at > NOW()
      )
      OR EXISTS (
        SELECT 1 FROM oauth_device_codes
        WHERE client_id = ${clientId} AND expires_at > NOW()
      )
      OR EXISTS (
        SELECT 1 FROM mcp_sessions
        WHERE client_id = ${clientId} AND expires_at > NOW()
      )
    ) AS live
  `;
  if (credentials.live || (await anyEventNamesClient(tx, clientId))) {
    await tx`
      UPDATE oauth_clients SET organization_id = NULL, updated_at = NOW()
      WHERE id = ${clientId}
    `;
    return 'detached';
  }
  await tx`DELETE FROM oauth_clients WHERE id = ${clientId}`;
  return 'deleted';
}

/**
 * Whether any event names the registration, answered by one descent of
 * `idx_events_client_id`.
 *
 * A first-row probe is the query a sequential scan looks cheapest for: the
 * planner expects to meet a common registration's row within a few pages. When
 * that registration's events all sit late in the table, the scan reads
 * everything before them while this transaction holds the registration lock.
 * Ruling the sequential scan out makes the cost independent of the statistics.
 */
async function anyEventNamesClient(tx: DbClient, clientId: string): Promise<boolean> {
  await tx`SET LOCAL enable_seqscan = off`;
  const [probe] = await tx<{ named: boolean }>`
    SELECT EXISTS (SELECT 1 FROM events WHERE client_id = ${clientId}) AS named
  `;
  await tx`SET LOCAL enable_seqscan TO DEFAULT`;
  return probe.named;
}
