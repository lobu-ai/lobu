/**
 * OAuth 2.1 Server Provider
 *
 * Implements the OAuth 2.1 authorization server for MCP authentication.
 * Supports PKCE, token exchange, and refresh tokens.
 */

import { type DbClient, parsePgTextArray, pgTextArray } from '../../db/client';
import logger from '../../utils/logger';
import { deriveAppPrincipalId } from '../app-principal';
import { findExistingPersonalOrg } from '../personal-org-provisioning';
import { assertMayGrantWorkspaces } from '../sso/access';
import { PersonalAccessTokenService } from '../tokens';
import { organizationLiveSql, userLiveSql } from '../../workspace/deletion-state';
import { OAuthClientsStore } from './clients';
import {
  DEFAULT_SCOPES_STRING,
  DISCOVERY_SCOPES,
  NON_PUBLIC_OAUTH_SCOPES,
  stripNonPublicOAuthScopes,
} from './scopes';
import {
  listLiveGrantedMemberWorkspaces,
  normalizeStoredGrantedOrganizationIds,
} from './workspace-grants';
import type {
  AuthInfo,
  AuthorizationParams,
  DeviceAuthorizationResponse,
  OAuthClient,
  OAuthTokenResponse,
  StoredAuthorizationCode,
  StoredDeviceCode,
  StoredOAuthToken,
  TokenRequestParams,
} from './types';
import {
  ACCESS_TOKEN_LIFETIME_SECONDS,
  AUTHORIZATION_CODE_LIFETIME_SECONDS,
  calculateExpiry,
  createOAuthError,
  deriveRotatedRefreshToken,
  deviceCodeCorrelationId,
  DEVICE_CODE_LIFETIME_SECONDS,
  DEVICE_CODE_POLL_INTERVAL_SECONDS,
  generateAccessToken,
  generateAuthorizationCode,
  generateDeviceCode,
  generateId,
  generateRefreshToken,
  generateUserCode,
  hashToken,
  isConfidentialClient,
  TOKEN_ENDPOINT_AUTH_METHODS,
  type OAuthError,
  type OAuthRejectReason,
  parseScopes,
  refreshTokenLifetimeSeconds,
  verifyCodeChallenge,
} from './utils';

/** A live token that was not granted `profile:read`, with the scopes it was granted. */
interface InsufficientProfileScope {
  insufficientScope: true;
  grantedScopes: string[];
}

interface UserInfo {
  sub: string;
  email: string;
  name: string | null;
  picture: string | null;
  organization_slug: string | null;
  /**
   * Personal workspace for device clients, or null when it is unprovisioned
   * or outside the credential's live workspace grants.
   */
  personal_org_slug: string | null;
  organizations: {
    id: string;
    slug: string;
    name: string;
    /** True for the user's personal org (matches personal_org_slug). */
    personal: boolean;
  }[];
}

const PUBLIC_REFRESH_RETRY_SECONDS = 30;

class OAuthTransactionRollback extends Error {
  constructor(readonly response: OAuthError) {
    super(response.error_description ?? response.error);
    this.name = 'OAuthTransactionRollback';
  }
}

/**
 * OAuth 2.1 Server Provider
 */
export class OAuthProvider {
  public readonly clientsStore: OAuthClientsStore;

  constructor(
    private sql: DbClient,
    private baseUrl: string,
    private multiWorkspaceGrantIssuanceEnabled: boolean = false
  ) {
    this.clientsStore = new OAuthClientsStore(sql);
  }

  // ============================================
  // Authorization Code Flow
  // ============================================

  /**
   * Create an authorization code for a user
   *
   * Called after user authenticates and consents.
   *
   * @param params - Authorization request parameters
   * @param userId - Authenticated user ID
   * @param organizationId - User's active organization
   * @returns Authorization code
   */
  async createAuthorizationCode(
    params: AuthorizationParams,
    userId: string,
    organizationId: string | null,
    grantedOrganizationIds: readonly string[]
  ): Promise<string> {
    const code = generateAuthorizationCode();
    const expiresAt = calculateExpiry(AUTHORIZATION_CODE_LIFETIME_SECONDS);

    await this.sql.begin(async (tx) => {
      await assertMayGrantWorkspaces(tx, userId, grantedOrganizationIds);
      await tx`
        INSERT INTO oauth_authorization_codes (
          code, client_id, user_id, organization_id, granted_organization_ids,
          code_challenge, code_challenge_method,
          redirect_uri, scope, state, resource, expires_at
        ) VALUES (
          ${code},
          ${params.client_id},
          ${userId},
          ${organizationId},
          ${pgTextArray([...grantedOrganizationIds])}::text[],
          ${params.code_challenge},
          ${params.code_challenge_method},
          ${params.redirect_uri},
          ${params.scope || null},
          ${params.state || null},
          ${params.resource || null},
          ${expiresAt}
        )
      `;
    });

    return code;
  }

  /**
   * Exchange authorization code for tokens
   *
   * Validates PKCE and issues access/refresh tokens.
   */
  async exchangeAuthorizationCode(
    params: TokenRequestParams
  ): Promise<OAuthTokenResponse | OAuthError> {
    if (!params.code || !params.code_verifier) {
      return createOAuthError('invalid_request', 'Missing code or code_verifier', { reason: 'parameter_missing' });
    }

    const clientValidation = await this.authenticateClient(
      params.client_id,
      params.client_secret
    );
    if ('error' in clientValidation) {
      return clientValidation;
    }
    const client = clientValidation;
    if (!client.grant_types?.includes('authorization_code')) {
      return createOAuthError('unauthorized_client', 'Client does not support authorization_code', { reason: 'grant_type_not_registered' });
    }

    // Atomically fetch and mark code as used to prevent replay attacks
    const codeResult = await this.sql`
      UPDATE oauth_authorization_codes
      SET used_at = NOW()
      WHERE code = ${params.code}
        AND expires_at > NOW()
        AND used_at IS NULL
        AND (resource IS NULL OR resource = ${params.resource || null})
      RETURNING *
    `;

    if (codeResult.length === 0) {
      return createOAuthError('invalid_grant', 'Invalid or expired authorization code', { reason: 'code_invalid' });
    }

    const authCode = codeResult[0] as StoredAuthorizationCode;

    // Validate client_id matches
    if (authCode.client_id !== params.client_id) {
      return createOAuthError('invalid_grant', 'Client ID mismatch', { reason: 'client_mismatch' });
    }

    // Validate redirect_uri matches (RFC 6749 Section 4.1.3)
    if (authCode.redirect_uri !== params.redirect_uri) {
      return createOAuthError('invalid_grant', 'Redirect URI mismatch', { reason: 'redirect_uri_mismatch' });
    }

    // Validate PKCE code_verifier
    if (
      !verifyCodeChallenge(
        params.code_verifier,
        authCode.code_challenge,
        authCode.code_challenge_method as 'S256' | 'plain'
      )
    ) {
      return createOAuthError('invalid_grant', 'Invalid code_verifier', { reason: 'pkce_mismatch' });
    }

    // Re-read and lock the claimed code while its tokens are inserted. A
    // connected-app workspace revoke may delete a bound code or narrow a
    // secondary grant after the initial claim; using the live row here makes
    // revoke and exchange serialize without resurrecting stale grants.
    return this.sql.begin(async (tx) => {
      await tx`
        SELECT id FROM oauth_clients WHERE id = ${authCode.client_id} FOR UPDATE
      `;
      const liveCodeRows = await tx`
        SELECT organization_id, granted_organization_ids, scope
        FROM oauth_authorization_codes
        WHERE code = ${authCode.code}
          AND used_at IS NOT NULL
        FOR UPDATE
      `;
      if (liveCodeRows.length === 0) {
        return createOAuthError('invalid_grant', 'Invalid or expired authorization code', { reason: 'code_invalid' });
      }
      const liveCode = liveCodeRows[0] as Pick<
        StoredAuthorizationCode,
        'organization_id' | 'granted_organization_ids' | 'scope'
      >;
      // Consume scope under the same mutex as workspace authority: the owner
      // may have raised it after this exchange initially claimed the code.
      // Keep stripping device-only scopes from legacy authorization codes.
      const authorizedScope = stripNonPublicOAuthScopes(
        liveCode.scope === null ? DEFAULT_SCOPES_STRING : liveCode.scope
      );
      if (!authorizedScope) {
        return createOAuthError('invalid_scope', 'Authorization code has no public scopes', { reason: 'scope_invalid' });
      }
      return this.issueTokens(
        authCode.client_id,
        authCode.user_id,
        authCode.organization_id,
        authorizedScope,
        authCode.resource,
        'authorization_code',
        normalizeStoredGrantedOrganizationIds(
          liveCode.granted_organization_ids
        ),
        tx
      );
    });
  }

  /**
   * Refresh access token
   *
   * Public clients rotate once and can retrieve the same successor on a
   * matching retry for 30 seconds. Confidential clients renew in place.
   */
  async refreshAccessToken(params: TokenRequestParams): Promise<OAuthTokenResponse | OAuthError> {
    const presentedToken = params.refresh_token;
    if (!presentedToken) {
      return createOAuthError('invalid_request', 'Missing refresh_token', { reason: 'parameter_missing' });
    }

    const client = await this.authenticateClient(params.client_id, params.client_secret);
    if ('error' in client) {
      return client;
    }
    if (!client.grant_types?.includes('refresh_token')) {
      return createOAuthError('unauthorized_client', 'Client does not support refresh_token', { reason: 'grant_type_not_registered' });
    }

    const rotates = !isConfidentialClient(client);
    // Read ended rows too, so a refusal can say what happened to the token.
    const [match] = await this.sql<{
      id: string;
      client_id: string;
      user_id: string;
      revoked: boolean;
      rotated: boolean;
      expired: boolean;
    }>`
      SELECT t.id, t.client_id, t.user_id, t.revoked_at IS NOT NULL AS revoked,
        t.rotated_at IS NOT NULL AS rotated, t.expires_at <= statement_timestamp() AS expired
      FROM oauth_tokens t
      JOIN "user" u ON u.id = t.user_id
      WHERE t.token_hash = ${hashToken(presentedToken)}
        AND t.token_type = 'refresh'
        AND ${this.sql.unsafe(userLiveSql('u'))}
    `;
    const invalidGrant = (reason: OAuthRejectReason) =>
      createOAuthError(
        'invalid_grant',
        reason === 'refresh_token_replaced'
          ? 'This refresh token was already replaced by a newer one. Reload the newest saved ' +
              'refresh token and retry once; if that also fails, start a new sign-in'
          : 'Invalid or expired refresh token. Reload the saved login and retry once; ' +
              'if that also fails, start a new sign-in',
        // A token presented by another client must not name its owner.
        { reason, userId: match?.client_id === params.client_id ? match.user_id : null }
      );
    if (!match) {
      return invalidGrant('refresh_token_unknown');
    }
    if (!(rotates && match.rotated) && (match.revoked || match.expired)) {
      return invalidGrant(match.revoked ? 'refresh_token_revoked' : 'refresh_token_expired');
    }
    if (match.client_id !== params.client_id) {
      return createOAuthError('invalid_grant', 'Client ID mismatch', { reason: 'client_mismatch' });
    }

    return this.sql.begin(async (tx) => {
      // Share the registration-row lock with the grant issuance, scope upgrade
      // and disconnect paths. Read the grant and retry timing after taking it.
      await tx`
        SELECT id FROM oauth_clients WHERE id = ${params.client_id} FOR UPDATE
      `;
      const [current] = await tx<StoredOAuthToken & {
        unexpired: boolean;
        rotation_age_seconds: number | null;
      }>`
        SELECT *, expires_at > statement_timestamp() AS unexpired,
          EXTRACT(EPOCH FROM (statement_timestamp() - rotated_at))::double precision
            AS rotation_age_seconds
        FROM oauth_tokens WHERE id = ${match.id}
      `;
      if (!current) {
        return invalidGrant('refresh_token_revoked');
      }

      const rotationAge = rotates ? current.rotation_age_seconds : null;
      if (rotationAge === null && (current.revoked_at || !current.unexpired)) {
        return invalidGrant(current.revoked_at ? 'refresh_token_revoked' : 'refresh_token_expired');
      }
      if (rotationAge !== null && rotationAge >= PUBLIC_REFRESH_RETRY_SECONDS) {
        logger.info({
          event: 'oauth.refresh.reuse_observed',
          clientId: params.client_id,
          rotationRowId: current.id,
          secondsSinceRotation: Math.floor(rotationAge),
        }, 'OAuth public refresh token reused after retry window');
        return invalidGrant('refresh_token_replaced');
      }
      if (current.resource && params.resource !== current.resource) {
        return createOAuthError(
          'invalid_grant',
          'Refresh request resource must match the original resource. The refresh token is ' +
            'still valid: retry with the exact resource used at sign-in',
          { reason: 'resource_mismatch', userId: current.user_id }
        );
      }
      const resource = current.resource || params.resource || null;

      const grantedOrganizationIds = normalizeStoredGrantedOrganizationIds(
        current.granted_organization_ids
      );
      if (grantedOrganizationIds.length > 1 && !this.multiWorkspaceGrantIssuanceEnabled) {
        return createOAuthError('invalid_grant', 'Multiple-workspace authorization is not enabled', { reason: 'multi_workspace_disabled' });
      }

      // Legacy grants with device-only scopes need known device provenance.
      const originalScopes = parseScopes(current.scope);
      const hasNonPublicScope = originalScopes.some((scope) =>
        (NON_PUBLIC_OAUTH_SCOPES as readonly string[]).includes(scope)
      );
      if (hasNonPublicScope && current.authorization_grant_type !== 'device_code') {
        return createOAuthError('invalid_grant', 'Re-authorization required', { reason: 'reauthorization_required' });
      }

      // Scope validation failures leave an active refresh token usable.
      let scope = current.scope;
      if (params.scope !== undefined) {
        if (params.scope.trim().length === 0) {
          return createOAuthError('invalid_scope', 'Requested scope must not be empty', { reason: 'scope_invalid' });
        }
        const requestedScopesRaw = params.scope.split(' ').filter(Boolean);
        const requestedScopes = parseScopes(params.scope);
        if (requestedScopesRaw.length !== requestedScopes.length) {
          return createOAuthError('invalid_scope', 'Requested scope contains unsupported values', { reason: 'scope_invalid' });
        }
        const originalScopeSet = new Set(originalScopes);
        if (!requestedScopes.every((requestedScope) => originalScopeSet.has(requestedScope))) {
          return createOAuthError('invalid_scope', 'Requested scope exceeds originally granted scope', { reason: 'scope_invalid' });
        }
        scope = requestedScopes.join(' ');
      }

      let refreshToken = presentedToken;
      let accessParentId = current.id;
      if (rotationAge !== null) {
        const [successor] = await tx<StoredOAuthToken>`
          SELECT * FROM oauth_tokens
          WHERE parent_token_id = ${current.id}
            AND token_type = 'refresh'
            AND client_id = ${current.client_id}
            AND user_id = ${current.user_id}
            AND revoked_at IS NULL
            AND expires_at > statement_timestamp()
          LIMIT 1
        `;
        if (
          !successor ||
          successor.organization_id !== current.organization_id ||
          successor.authorization_grant_type !== current.authorization_grant_type ||
          successor.resource !== resource ||
          successor.scope !== scope ||
          JSON.stringify(normalizeStoredGrantedOrganizationIds(successor.granted_organization_ids)) !==
            JSON.stringify(grantedOrganizationIds)
        ) {
          return invalidGrant('refresh_retry_mismatch');
        }

        refreshToken = deriveRotatedRefreshToken(presentedToken, successor.id);
        if (hashToken(refreshToken) !== successor.token_hash) {
          return invalidGrant('refresh_retry_mismatch');
        }
        accessParentId = successor.id;
      } else {
        const refreshExpiresAt = calculateExpiry(
          refreshTokenLifetimeSeconds(current.authorization_grant_type)
        );
        if (rotates) {
          const [consumed] = await tx`
            UPDATE oauth_tokens
            SET revoked_at = statement_timestamp(), rotated_at = statement_timestamp()
            WHERE id = ${current.id}
              AND revoked_at IS NULL AND expires_at > statement_timestamp()
            RETURNING id
          `;
          if (!consumed) {
            return invalidGrant('refresh_token_revoked');
          }

          accessParentId = generateId();
          refreshToken = deriveRotatedRefreshToken(presentedToken, accessParentId);
          await tx`
            INSERT INTO oauth_tokens (
              id, token_type, token_hash,
              client_id, user_id, organization_id, granted_organization_ids,
              authorization_grant_type, scope, resource, parent_token_id, expires_at
            ) VALUES (
              ${accessParentId}, 'refresh', ${hashToken(refreshToken)},
              ${current.client_id}, ${current.user_id}, ${current.organization_id},
              ${pgTextArray(grantedOrganizationIds)}::text[], ${current.authorization_grant_type},
              ${scope}, ${resource}, ${current.id}, ${refreshExpiresAt}
            )
          `;
        } else {
          const [renewed] = await tx`
            UPDATE oauth_tokens SET expires_at = ${refreshExpiresAt}
            WHERE id = ${current.id}
              AND revoked_at IS NULL AND expires_at > statement_timestamp()
            RETURNING id
          `;
          if (!renewed) {
            return invalidGrant('refresh_token_revoked');
          }
        }
      }

      const accessToken = generateAccessToken();
      await tx`
        INSERT INTO oauth_tokens (
          id, token_type, token_hash,
          client_id, user_id, organization_id, granted_organization_ids,
          authorization_grant_type, scope, resource, parent_token_id, expires_at
        ) VALUES (
          ${generateId()}, 'access', ${hashToken(accessToken)},
          ${current.client_id}, ${current.user_id}, ${current.organization_id},
          ${pgTextArray(grantedOrganizationIds)}::text[], ${current.authorization_grant_type},
          ${scope}, ${resource}, ${accessParentId},
          ${calculateExpiry(ACCESS_TOKEN_LIFETIME_SECONDS)}
        )
      `;
      return {
        access_token: accessToken,
        token_type: 'Bearer' as const,
        expires_in: ACCESS_TOKEN_LIFETIME_SECONDS,
        refresh_token: refreshToken,
        scope: scope || undefined,
        ...(resource ? { resource } : {}),
      };
    });
  }

  /**
   * Issue new access and refresh tokens
   */
  private async issueTokens(
    clientId: string,
    userId: string,
    organizationId: string | null,
    scope: string | null,
    resource: string | null,
    authorizationGrantType: 'authorization_code' | 'device_code',
    grantedOrganizationIds: readonly string[],
    sql: DbClient = this.sql
  ): Promise<OAuthTokenResponse | OAuthError> {
    if (grantedOrganizationIds.length > 1 && !this.multiWorkspaceGrantIssuanceEnabled) {
      return createOAuthError('invalid_grant', 'Multiple-workspace authorization is not enabled', { reason: 'multi_workspace_disabled' });
    }
    const accessToken = generateAccessToken();
    const refreshToken = generateRefreshToken();

    const accessTokenId = generateId();
    const refreshTokenId = generateId();

    const accessExpiresAt = calculateExpiry(ACCESS_TOKEN_LIFETIME_SECONDS);
    const refreshExpiresAt = calculateExpiry(refreshTokenLifetimeSeconds(authorizationGrantType));

    // Insert both tokens. The access token's parent is its refresh token, so
    // revoking that refresh token also revokes it.
    await sql`
      INSERT INTO oauth_tokens (
        id, token_type, token_hash,
        client_id, user_id, organization_id, granted_organization_ids,
        authorization_grant_type, scope, resource, parent_token_id, expires_at
      ) VALUES
        (${accessTokenId}, 'access', ${hashToken(accessToken)},
         ${clientId}, ${userId}, ${organizationId},
         ${pgTextArray([...grantedOrganizationIds])}::text[],
         ${authorizationGrantType}, ${scope}, ${resource}, ${refreshTokenId}, ${accessExpiresAt}),
        (${refreshTokenId}, 'refresh', ${hashToken(refreshToken)},
         ${clientId}, ${userId}, ${organizationId},
         ${pgTextArray([...grantedOrganizationIds])}::text[],
         ${authorizationGrantType}, ${scope}, ${resource}, NULL, ${refreshExpiresAt})
    `;

    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_LIFETIME_SECONDS,
      refresh_token: refreshToken,
      scope: scope || undefined,
      // RFC 8707: echo the authorized resource so MCP clients can confirm the
      // audience matches the protected resource they started from.
      ...(resource ? { resource } : {}),
    };
  }

  /**
   * Authenticate a client at a token-family endpoint. A confidential client's
   * secret is always verified when presented; `secretRequired: false` lets the
   * device authorization endpoint accept a confidential client that sends only
   * its client_id, because the device code it receives is redeemable only at
   * the token endpoint, which does require the secret.
   */
  async authenticateClient(
    clientId: string,
    clientSecret: string | undefined,
    { secretRequired = true }: { secretRequired?: boolean } = {}
  ): Promise<OAuthClient | OAuthError> {
    const client = await this.clientsStore.getClient(clientId);
    if (!client) {
      return createOAuthError('invalid_client', 'Unknown client_id', { reason: 'client_unknown' });
    }

    const requiresSecret = isConfidentialClient(client);

    if (requiresSecret && secretRequired && !clientSecret) {
      return createOAuthError('invalid_client', 'client_secret is required for this client', { reason: 'client_secret_missing' });
    }

    // Public clients (token_endpoint_auth_method: none) authenticate with PKCE,
    // not a secret — per OAuth 2.1 §2.2/§9.4. Some clients (e.g. Slack's MCP
    // client) still echo back a client_secret they were issued at registration;
    // ignore it for public clients rather than verifying, since PKCE is the
    // binding. Only confidential clients (client_secret_* auth) verify a secret.
    if (requiresSecret && clientSecret !== undefined) {
      const isValid = await this.clientsStore.verifyClientCredentials(clientId, clientSecret);
      if (!isValid) {
        return createOAuthError('invalid_client', 'Invalid client credentials', { reason: 'client_secret_invalid' });
      }
    }

    return client;
  }

  // ============================================
  // Token Verification
  // ============================================

  /**
   * Verify an access token and return auth info.
   *
   * Accepts both OAuth 2.1 access tokens (`oauth_tokens` rows) and Personal
   * Access Tokens (`personal_access_tokens` rows, prefix `owl_pat_`). The
   * `/oauth/userinfo` route delegates here, so making PATs work for OAuth
   * introspection lets a single bearer token authenticate against
   * `/oauth/userinfo`, `/api/<orgSlug>/*`, the gateway's `/lobu/api/v1/*`
   * via `createApiAuthMiddleware`, and the CLI's `lobu apply`
   * org-resolution call. Without this, `lobu chat -c local` against the
   * embedded server fails with a 404/401 even after a successful
   * `/api/local-init` because the gateway can't introspect the PAT.
   */
  async verifyAccessToken(token: string): Promise<AuthInfo | null> {
    if (token.startsWith('owl_pat_')) {
      return new PersonalAccessTokenService(this.sql).verify(token);
    }
    const tokenHash = hashToken(token);

    const result = await this.sql`
      SELECT t.*, u.email, u.name as user_name, c.redirect_uris AS client_redirect_uris, c.client_name
      FROM oauth_tokens t
      JOIN "user" u ON t.user_id = u.id
      LEFT JOIN oauth_clients c ON c.id = t.client_id
      WHERE t.token_hash = ${tokenHash}
        AND t.token_type = 'access'
        AND t.revoked_at IS NULL
        AND t.expires_at > NOW()
        AND ${this.sql.unsafe(userLiveSql('u'))}
    `;

    if (result.length === 0) return null;

    const tokenData = result[0] as StoredOAuthToken & {
      email: string;
      user_name: string;
      // text[] arrives as its raw literal: the pool runs with fetch_types off.
      client_redirect_uris: string | null;
      client_name: string | null;
    };

    const scopes = parseScopes(tokenData.scope);
    const hasNonPublicScope = scopes.some((scope) =>
      (NON_PUBLIC_OAUTH_SCOPES as readonly string[]).includes(scope)
    );
    if (hasNonPublicScope && tokenData.authorization_grant_type !== 'device_code') {
      return null;
    }

    return {
      userId: tokenData.user_id,
      organizationId: tokenData.organization_id,
      grantedOrganizationIds: normalizeStoredGrantedOrganizationIds(
        tokenData.granted_organization_ids
      ),
      authorizationGrantType: tokenData.authorization_grant_type,
      clientId: tokenData.client_id,
      appPrincipalId: deriveAppPrincipalId({
        kind: 'oauth',
        clientId: tokenData.client_id,
        clientName: tokenData.client_name,
        authorizationGrantType: tokenData.authorization_grant_type,
        redirectUris: parsePgTextArray(tokenData.client_redirect_uris),
      }),
      scopes,
      expiresAt: Math.floor(new Date(tokenData.expires_at).getTime() / 1000),
      resource: tokenData.resource || undefined,
      tokenType: 'access_token',
    };
  }

  // ============================================
  // User Info
  // ============================================

  /**
   * Get user info for a verified access token or PAT. Requires `profile:read`.
   */
  async getUserInfo(token: string): Promise<UserInfo | 'invalid_token' | InsufficientProfileScope> {
    const authInfo = await this.verifyAccessToken(token);
    // An access token always names its user; only the worker lane is userless.
    if (!authInfo?.userId) return 'invalid_token';

    if (!authInfo.scopes.includes('profile:read')) {
      return { insufficientScope: true, grantedScopes: [...authInfo.scopes] };
    }

    const isPat = authInfo.tokenType === 'pat';
    const hasMcpCapability = authInfo.scopes.some((scope) => scope.startsWith('mcp:'));
    const hasWorkspaceGrant = (authInfo.grantedOrganizationIds?.length ?? 0) > 0;
    // PATs bind to `organization_id` (not `granted_organization_ids`), so an
    // org-scoped PAT exposes only its live bound member workspace.
    const restrictOrganizationInventory = isPat || hasMcpCapability || hasWorkspaceGrant;
    const grantedOrganizationIds = isPat
      ? authInfo.organizationId
        ? [authInfo.organizationId]
        : []
      : (authInfo.grantedOrganizationIds ?? []);

    return this.buildUserInfoForUser({
      userId: authInfo.userId,
      organizationId: authInfo.organizationId,
      requireLiveBoundOrganization: isPat,
      restrictOrganizationInventory,
      grantedOrganizationIds,
    });
  }

  /**
   * Build the `/oauth/userinfo` payload for a verified Better Auth bearer
   * session token (e.g. local CLI logins minted by `POST /api/local-init`).
   * A company sign-in reads only its own workspace.
   */
  async getUserInfoForSession(
    userId: string,
    ssoWorkspace: string | null
  ): Promise<UserInfo | 'invalid_token'> {
    return this.buildUserInfoForUser({
      userId,
      organizationId: ssoWorkspace,
      requireLiveBoundOrganization: ssoWorkspace !== null,
      restrictOrganizationInventory: ssoWorkspace !== null,
      grantedOrganizationIds: ssoWorkspace ? [ssoWorkspace] : [],
    });
  }

  private async buildUserInfoForUser(params: {
    userId: string;
    organizationId: string | null;
    requireLiveBoundOrganization: boolean;
    restrictOrganizationInventory: boolean;
    grantedOrganizationIds: string[];
  }): Promise<UserInfo | 'invalid_token'> {
    const {
      userId,
      organizationId,
      requireLiveBoundOrganization,
      restrictOrganizationInventory,
      grantedOrganizationIds,
    } = params;

    const result = await this.sql`
      SELECT id, email, name, image FROM "user" WHERE id = ${userId}
    `;

    if (result.length === 0) return 'invalid_token';

    // Resolve the user's personal org once. Two consumers need it:
    //   - `organization_slug` falls back to it for tokens with no org binding
    //     (e.g. `device_worker:run` issued via the device-flow consent, which
    //     historically skipped org resolution) — matching where the worker
    //     upload path actually delivers data (see worker-api.ts:184).
    //   - `personal_org_slug` is exposed so device clients (Owletto Mac +
    //     Chrome) can target the personal workspace directly, independent of
    //     whatever org the token is bound to or the CLI has selected as active.
    const personalOrg = await findExistingPersonalOrg(userId, this.sql);

    // Any token carrying MCP capabilities OR a nonempty workspace snapshot is
    // limited to that snapshot. Refresh downscoping may remove every `mcp:*`
    // scope while retaining the original workspace consent; it must not turn a
    // selected-workspace token into a full membership-directory credential.
    // Initial profile-only grants intentionally store an empty snapshot and
    // keep their existing account-inventory semantics.
    const grantedOrgs = restrictOrganizationInventory
      ? await listLiveGrantedMemberWorkspaces({
          sql: this.sql,
          userId,
          grantedOrganizationIds,
        })
      : null;

    // Return the token-bound org (if any). For tokens with no org binding, fall
    // back to the personal org. PATs only expose `organization_slug` while the
    // bound workspace remains live and the user is still a member.
    let organizationSlug: string | null = null;
    if (organizationId) {
      if (requireLiveBoundOrganization) {
        organizationSlug =
          (grantedOrgs?.find((org) => org.id === organizationId)?.slug as string | undefined) ??
          null;
      } else {
        const orgResult = await this.sql`
          SELECT slug FROM "organization" WHERE id = ${organizationId} LIMIT 1
        `;
        organizationSlug = (orgResult[0]?.slug as string) ?? null;
      }
    } else {
      organizationSlug = personalOrg?.slug ?? null;
    }

    const orgs =
      grantedOrgs ??
      (await this.sql`
      SELECT o.id, o.slug, o.name
      FROM "member" m
      JOIN "organization" o ON o.id = m."organizationId"
      WHERE m."userId" = ${userId}
        AND ${this.sql.unsafe(organizationLiveSql('o'))}
      ORDER BY o.name ASC
    `);

    const user = result[0] as {
      id: string;
      email: string;
      name: string | null;
      image: string | null;
    };
    const personalOrgId = personalOrg?.id ?? null;
    return {
      sub: user.id,
      email: user.email,
      name: user.name,
      picture: user.image,
      organization_slug: organizationSlug,
      personal_org_slug:
        !restrictOrganizationInventory || grantedOrgs?.some((org) => org.id === personalOrgId)
          ? (personalOrg?.slug ?? null)
          : null,
      organizations: orgs.map((o) => ({
        id: o.id as string,
        slug: o.slug as string,
        name: o.name as string,
        personal: personalOrgId !== null && o.id === personalOrgId,
      })),
    };
  }

  // ============================================
  // Token Revocation
  // ============================================

  /**
   * Revoke a token
   */
  async revokeToken(token: string, clientId: string): Promise<boolean> {
    const tokenHash = hashToken(token);

    return this.sql.begin(async (tx) => {
      // Share refresh's client mutex, then take the revocation statement's
      // snapshot so it includes access tokens committed by an in-flight refresh.
      await tx`
        SELECT id FROM oauth_clients WHERE id = ${clientId} FOR UPDATE
      `;
      // Explicit revocation also ends any remaining retry window for the
      // presented token. Its already-issued successor is a separate token.
      // Revoking an active refresh token also revokes its direct access tokens.
      const [result] = await tx`
        WITH retry_revoked AS (
          UPDATE oauth_tokens
          SET rotated_at = NULL
          WHERE token_hash = ${tokenHash}
            AND client_id = ${clientId}
            AND token_type = 'refresh'
            AND revoked_at IS NOT NULL
            AND rotated_at > statement_timestamp() - ${PUBLIC_REFRESH_RETRY_SECONDS} * INTERVAL '1 second'
          RETURNING id
        ), revoked AS (
          UPDATE oauth_tokens
          SET revoked_at = NOW()
          WHERE token_hash = ${tokenHash}
            AND client_id = ${clientId}
            AND revoked_at IS NULL
          RETURNING id, token_type
        ), minted_access AS (
          -- Runs to completion although the result never reads it.
          UPDATE oauth_tokens
          SET revoked_at = NOW()
          WHERE client_id = ${clientId}
            AND token_type = 'access'
            AND revoked_at IS NULL
            AND parent_token_id IN (SELECT id FROM revoked WHERE token_type = 'refresh')
        )
        SELECT EXISTS (SELECT 1 FROM revoked UNION ALL SELECT 1 FROM retry_revoked) AS revoked
      `;

      return (result as { revoked: boolean }).revoked;
    });
  }


  // ============================================
  // Client Validation
  // ============================================

  /**
   * Get and validate a client for authorization
   */
  async getClientForAuthorization(
    clientId: string,
    redirectUri: string
  ): Promise<OAuthClient | OAuthError> {
    const client = await this.clientsStore.getClient(clientId);

    if (!client) {
      return createOAuthError('invalid_client', 'Unknown client');
    }

    // Validate redirect_uri
    if (!client.redirect_uris.includes(redirectUri)) {
      return createOAuthError('invalid_request', 'Redirect URI not registered for this client');
    }

    // Validate grant type
    if (!client.grant_types?.includes('authorization_code')) {
      return createOAuthError(
        'unauthorized_client',
        'Client not authorized for authorization_code grant'
      );
    }

    return client;
  }

  // ============================================
  // Device Authorization Grant (RFC 8628)
  // ============================================

  /**
   * Create a device authorization request
   *
   * Returns device_code and user_code for the device flow.
   */
  async createDeviceAuthorization(
    clientId: string,
    clientSecret: string | undefined,
    scope: string | null,
    resource: string | null
  ): Promise<DeviceAuthorizationResponse | OAuthError> {
    const client = await this.authenticateClient(clientId, clientSecret, {
      secretRequired: false,
    });
    if ('error' in client) return client;

    if (!client.grant_types?.includes('urn:ietf:params:oauth:grant-type:device_code')) {
      return createOAuthError('unauthorized_client', 'Client does not support device_code grant');
    }

    const deviceCode = generateDeviceCode();
    const userCode = generateUserCode();
    const expiresAt = calculateExpiry(DEVICE_CODE_LIFETIME_SECONDS);

    await this.sql`
      INSERT INTO oauth_device_codes (
        device_code, user_code, client_id,
        scope, resource, status, poll_interval, expires_at
      ) VALUES (
        ${deviceCode},
        ${userCode},
        ${clientId},
        ${scope},
        ${resource},
        'pending',
        ${DEVICE_CODE_POLL_INTERVAL_SECONDS},
        ${expiresAt}
      )
    `;

    // Joins the CLI's create to the browser's claim/approve and the CLI's own
    // token polls (issue #3623).
    logger.info(
      {
        event: 'oauth.device.created',
        clientId,
        deviceCodeRef: deviceCodeCorrelationId(deviceCode),
        scope,
        resource,
        expiresAt: expiresAt.toISOString(),
      },
      'Device authorization created'
    );

    const verificationUri = `${this.baseUrl}/oauth/device`;

    return {
      device_code: deviceCode,
      user_code: userCode,
      verification_uri: verificationUri,
      verification_uri_complete: `${verificationUri}?user_code=${userCode}`,
      expires_in: DEVICE_CODE_LIFETIME_SECONDS,
      interval: DEVICE_CODE_POLL_INTERVAL_SECONDS,
    };
  }

  /**
   * Approve a device code (called after user authenticates and consents).
   *
   * `scopeOverride` lets the consent layer narrow the granted scope based on
   * the user's role (e.g. drop `mcp:admin` for non-admin members) before the
   * device code is exchanged for tokens.
   */
  async approveDeviceCode(
    userCode: string,
    userId: string,
    organizationId: string | null,
    scopeOverride: string | null | undefined,
    grantedOrganizationIds: readonly string[]
  ): Promise<string | null> {
    // Logs the UPDATE's own result, so a later `authorization_pending` poll for
    // the same deviceCodeRef is provably a divergence rather than an approval
    // that never committed (issue #3623). The UPDATE matches on `user_code`, so
    // the device code comes from its own RETURNING clause — there is nothing to
    // correlate on when no row matched.
    const logApproveResult = (rows: { device_code: string; user_code: string }[]): string | null => {
      const approved = rows.length > 0;
      logger.info(
        {
          event: 'oauth.device.approve_result',
          deviceCodeRef: approved ? deviceCodeCorrelationId(rows[0].device_code) : null,
          approved,
          organizationId,
          grantedOrganizationCount: grantedOrganizationIds.length,
        },
        approved ? 'Device code approved' : 'Device code approval matched no pending row'
      );
      return approved ? rows[0].user_code : null;
    };
    const result = await this.sql.begin(async (tx) => {
      await assertMayGrantWorkspaces(tx, userId, grantedOrganizationIds);
      return tx`
        UPDATE oauth_device_codes
        SET status = 'approved',
            organization_id = ${organizationId},
            granted_organization_ids = ${pgTextArray([...grantedOrganizationIds])}::text[]
            ${scopeOverride === undefined ? tx`` : tx`, scope = ${scopeOverride}`}
        WHERE user_code = ${userCode}
          AND user_id = ${userId}
          AND status = 'pending'
          AND expires_at > NOW()
        RETURNING device_code, user_code
      `;
    });
    return logApproveResult(result);
  }

  /**
   * Deny a device code owned by the authenticated verifier. Returns the code's
   * client id, or null when no pending code matched.
   */
  async denyDeviceCode(userCode: string, userId: string): Promise<string | null> {
    const result = await this.sql`
      UPDATE oauth_device_codes
      SET status = 'denied'
      WHERE user_code = ${userCode}
        AND user_id = ${userId}
        AND status = 'pending'
        AND expires_at > NOW()
      RETURNING client_id
    `;
    return result.length > 0 ? (result[0].client_id as string) : null;
  }

  /**
   * Validate an unclaimed pending code before sending its consent email.
   *
   * Unauthenticated, so it must not confirm a code another user already owns:
   * once claimed, the email path reports the same miss as an unknown code.
   */
  async isUnclaimedDeviceCodePending(userCode: string): Promise<boolean> {
    const result = await this.sql`
      SELECT 1 FROM oauth_device_codes
      WHERE user_code = ${userCode}
        AND user_id IS NULL
        AND status = 'pending'
        AND expires_at > NOW()
    `;
    return result.length > 0;
  }

  /**
   * Atomically bind an unclaimed pending code to the authenticated verifier.
   *
   * Repeated verification by the same user is idempotent. Every other user
   * observes the same miss as an unknown or expired code.
   */
  async claimDeviceCodeForUser(
    userCode: string,
    userId: string
  ): Promise<StoredDeviceCode | null> {
    const result = await this.sql`
      UPDATE oauth_device_codes
      SET user_id = ${userId}
      WHERE user_code = ${userCode}
        AND (user_id IS NULL OR user_id = ${userId})
        AND status = 'pending'
        AND expires_at > NOW()
      RETURNING *
    `;
    if (result.length === 0) return null;
    return result[0] as StoredDeviceCode;
  }

  /**
   * Read a pending code only when it belongs to the authenticated verifier.
   */
  async getDeviceCodeForUser(
    userCode: string,
    userId: string
  ): Promise<StoredDeviceCode | null> {
    const result = await this.sql`
      SELECT * FROM oauth_device_codes
      WHERE user_code = ${userCode}
        AND user_id = ${userId}
        AND status = 'pending'
        AND expires_at > NOW()
    `;
    if (result.length === 0) return null;
    return result[0] as StoredDeviceCode;
  }

  /**
   * Exchange device code for tokens (polling endpoint)
   *
   * Returns tokens if approved, or appropriate error for pending/denied/expired.
   */
  async exchangeDeviceCode(params: TokenRequestParams): Promise<OAuthTokenResponse | OAuthError> {
    if (!params.device_code) {
      return createOAuthError('invalid_request', 'Missing device_code', { reason: 'parameter_missing' });
    }
    // Derived once from the narrowed value: the closure below cannot re-narrow
    // `params.device_code`, and both log sites must share one correlation key.
    const deviceCodeRef = deviceCodeCorrelationId(params.device_code);

    const clientValidation = await this.authenticateClient(
      params.client_id,
      params.client_secret
    );
    if ('error' in clientValidation) {
      return clientValidation;
    }

    // Atomically claim approved device codes to prevent TOCTOU race conditions.
    // DELETE...RETURNING ensures only one concurrent request can consume the code.
    // Returning an OAuth error from a postgres.js transaction would commit the
    // DELETE, so throw expected errors and translate them back after rollback.
    let approvedExchange: OAuthTokenResponse | null;
    try {
      approvedExchange = await this.sql.begin(async (tx) => {
        await tx`
          SELECT id FROM oauth_clients WHERE id = ${params.client_id} FOR UPDATE
        `;
        const approved = await tx`
          DELETE FROM oauth_device_codes
          WHERE device_code = ${params.device_code}
            AND client_id = ${params.client_id}
            AND status = 'approved'
            AND (resource IS NULL OR resource = ${params.resource || null})
            AND expires_at > NOW()
          RETURNING *
        `;

        if (approved.length === 0) return null;
        const deviceCode = approved[0] as StoredDeviceCode;
        if (!deviceCode.user_id) {
          throw new OAuthTransactionRollback(
            createOAuthError('server_error', 'Approved device code missing user_id', { reason: 'device_code_invalid_state' })
          );
        }
        const issued = await this.issueTokens(
          deviceCode.client_id,
          deviceCode.user_id,
          deviceCode.organization_id,
          deviceCode.scope,
          deviceCode.resource,
          'device_code',
          normalizeStoredGrantedOrganizationIds(
            deviceCode.granted_organization_ids
          ),
          tx
        );
        if ('error' in issued) {
          throw new OAuthTransactionRollback(issued);
        }
        return issued;
      });
    } catch (error) {
      if (error instanceof OAuthTransactionRollback) {
        return error.response;
      }
      throw error;
    }

    if (approvedExchange) {
      // The consume succeeded. Pairs with `oauth.device.approve_result` for the
      // same deviceCodeRef.
      logger.info(
        {
          event: 'oauth.device.exchange_result',
          clientId: params.client_id,
          deviceCodeRef,
          outcome: 'consumed',
        },
        'Device code exchanged for tokens'
      );
      return approvedExchange;
    }

    // Atomic claim returned nothing — check why (pending, denied, expired, or unknown)
    const result = await this.sql`
      SELECT status, client_id, expires_at, resource FROM oauth_device_codes
      WHERE device_code = ${params.device_code}
    `;

    // Records the status actually READ for this exact device_code. An
    // `authorization_pending` here for a deviceCodeRef that already logged
    // `approved: true` is the issue #3623 divergence, and is now visible
    // without a raw code in the logs.
    const logExchangeMiss = (outcome: string, storedStatus: string | null) => {
      logger.info(
        {
          event: 'oauth.device.exchange_result',
          clientId: params.client_id,
          deviceCodeRef,
          outcome,
          storedStatus,
        },
        'Device code exchange did not consume a row'
      );
    };

    if (result.length === 0) {
      logExchangeMiss('unknown_device_code', null);
      return createOAuthError('invalid_grant', 'Unknown device_code', { reason: 'device_code_unknown' });
    }

    const deviceCode = result[0] as Pick<StoredDeviceCode, 'status' | 'client_id' | 'expires_at' | 'resource'>;

    if (deviceCode.client_id !== params.client_id) {
      logExchangeMiss('client_mismatch', deviceCode.status);
      return createOAuthError('invalid_grant', 'Client ID mismatch', { reason: 'client_mismatch' });
    }

    if (deviceCode.resource && params.resource !== deviceCode.resource) {
      logExchangeMiss('resource_mismatch', deviceCode.status);
      return createOAuthError('invalid_grant', 'Token request resource must match the device authorization resource', { reason: 'resource_mismatch' });
    }

    if (new Date(deviceCode.expires_at) <= new Date()) {
      logExchangeMiss('expired', deviceCode.status);
      return createOAuthError('expired_token', 'Device code has expired', { reason: 'device_code_expired' });
    }

    switch (deviceCode.status) {
      case 'pending':
        logExchangeMiss('authorization_pending', deviceCode.status);
        return createOAuthError('authorization_pending', 'User has not yet authorized', { reason: 'device_authorization_pending' });
      case 'denied':
        logExchangeMiss('access_denied', deviceCode.status);
        return createOAuthError('access_denied', 'User denied the authorization request', { reason: 'device_access_denied' });
      default:
        logExchangeMiss('unexpected_status', deviceCode.status);
        return createOAuthError('server_error', 'Unexpected device code status', { reason: 'device_code_invalid_state' });
    }
  }

  // ============================================
  // Metadata
  // ============================================

  /**
   * Get Authorization Server Metadata (RFC 8414)
   */
  getAuthorizationServerMetadata() {
    return {
      issuer: this.baseUrl,
      authorization_endpoint: `${this.baseUrl}/oauth/authorize`,
      token_endpoint: `${this.baseUrl}/oauth/token`,
      registration_endpoint: `${this.baseUrl}/oauth/register`,
      revocation_endpoint: `${this.baseUrl}/oauth/revoke`,
      // Only scopes grantable to third-party auth-code MCP clients. Device-
      // only scopes stay off discovery so clients like Slack do not request
      // them (they often ask for every entry in scopes_supported).
      scopes_supported: [...DISCOVERY_SCOPES],
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      device_authorization_endpoint: `${this.baseUrl}/oauth/device_authorization`,
      grant_types_supported: [
        'authorization_code',
        'refresh_token',
        'urn:ietf:params:oauth:grant-type:device_code',
      ],
      token_endpoint_auth_methods_supported: [...TOKEN_ENDPOINT_AUTH_METHODS],
      code_challenge_methods_supported: ['S256'],
      userinfo_endpoint: `${this.baseUrl}/oauth/userinfo`,
      service_documentation: `${this.baseUrl}/docs`,
      // auth.md agent-registration discovery. We support the "user_claimed"
      // flow only: the agent supplies an email and the user confirms via a
      // magic link. The ID-JAG "agent_verified" zero-touch flow is not offered
      // yet, so it is intentionally absent from flows_supported. The human/
      // agent-readable walkthrough is the auth.md file linked below.
      agent_auth: {
        // Standard auth.md profile names first: skill is the registration
        // manifest; register_uri/claim_uri are the endpoints a generic
        // scanner reads. The *_endpoint names below are the same URLs under
        // the names our CLI and existing clients consume — keep both.
        skill: `${this.baseUrl}/auth.md`,
        register_uri: `${this.baseUrl}/oauth/register`,
        claim_uri: `${this.baseUrl}/oauth/device/email`,
        flows_supported: ['user_claimed'],
        claim_methods_supported: ['email'],
        registration_endpoint: `${this.baseUrl}/oauth/register`,
        device_authorization_endpoint: `${this.baseUrl}/oauth/device_authorization`,
        claim_email_endpoint: `${this.baseUrl}/oauth/device/email`,
        token_endpoint: `${this.baseUrl}/oauth/token`,
        auth_md: `${this.baseUrl}/auth.md`,
      },
    };
  }

  /**
   * Get Protected Resource Metadata (RFC 9728)
   */
  getProtectedResourceMetadata() {
    return {
      resource: `${this.baseUrl}/mcp`,
      authorization_servers: [this.baseUrl],
      scopes_supported: [...DISCOVERY_SCOPES],
      bearer_methods_supported: ['header'],
      resource_name: 'Lobu',
      resource_documentation: `${this.baseUrl}/docs`,
      // Pointer to the auth.md agent-registration walkthrough (RFC 9728 allows
      // extra members). Agents that hit a 401 here can follow this to learn how
      // to register on a user's behalf.
      auth_md: `${this.baseUrl}/auth.md`,
    };
  }
}
