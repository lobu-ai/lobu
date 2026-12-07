/**
 * Shared helpers for connection-related admin tools.
 *
 * Used by manage_connections, manage_feeds, and manage_auth_profiles.
 */

import { findLiveBrowserProfile, type LiveBrowserProfileParams } from '../../../utils/live-browser-profile';
import { getScopedConnectorDefinition, type ScopedConnectorDefinitionRow } from '../../../catalog/connector-definitions';
import { oauthAccountOwnershipError } from '../../../authz/oauth-account-ownership';
import { type DbClient, getDb } from '../../../db/client';
import { withTransaction } from '../../../db/transaction';
import { getErrorMessage } from '@lobu/core';
import { ToolUserError, withFailureCode } from '../../../utils/errors';
import logger from '../../../utils/logger';
import {
  type AuthProfileKind,
  type AuthProfileRow,
  browserSessionIsUsable,
  createAuthProfile,
  getAuthProfileBySlug,
  getAuthProfileById,
  getPrimaryAuthProfileForKind,
  oauthAppServesRoute,
  deriveAuthProfileSlug,
  normalizeAuthValues,
  resolveAuthProfileSlugToId,
  summarizeBrowserSessionAuthData,
  oauthClientKeys,
  readOAuthAppRouteStamp,
  releasedOAuthAppValues,
  updateAuthProfile,
} from '../../../utils/auth-profiles';
import { CONNECT_TOKEN_EXPIRED_ERROR, createConnectToken } from '../../../utils/connect-tokens';
import { getConfiguredPublicGatewayUrl } from '../../../utils/public-origin';
import {
  catalogDeclaresOAuthCredentialRoute,
  oauthCredentialRouteKey,
  type OAuthCredentialRoute,
} from '../../../utils/connector-catalog';
import {
  normalizeScopeList,
  readGrantedScopesFromAuthData,
  readRequestedScopesFromAuthData,
  selectReconnectOAuthScopes,
} from '../../../auth/oauth/scopes';
import { getWorkspaceRole } from '../../../utils/organization-access';
import { callerIsAdmin } from './db-helpers';
import { buildConnectionsUrl } from '../../../utils/url-builder';
import type { ToolContext } from '../../registry';
import { getOrgUrlContext } from '../../view-urls';
import { isAdminOrOwnerRole } from '../../access-control';
import {
  getClientMetadataDocumentUrl,
  getSharedOAuthCallbackUrl,
} from '../../../connect/oauth-providers';
import {
  registerMcpOAuthClient,
  supportsPublicMcpOAuthClient,
} from '../../../mcp-proxy/client';
import type { McpOAuthMetadata } from '../../../mcp-proxy/types';

// ============================================
// Not-found guidance
// ============================================

// A missing and a hidden connection read the same, so these name where a valid
// id comes from without revealing whether the requested one exists.
const CONNECTIONS_LIST_HINT =
  'Use a connection_id returned by `client.connections.list()` in this workspace.';
export const CONNECTION_NOT_FOUND_ERROR = `Connection not found. ${CONNECTIONS_LIST_HINT}`;
export const CONNECTION_ALREADY_DELETED_ERROR = `Connection not found or already deleted. ${CONNECTIONS_LIST_HINT}`;
export const OPERATION_TARGET_NOT_FOUND_ERROR =
  'Connection not found or not visible. Use the connection_id of an `execution_targets` entry returned by `client.operations.listAvailable()`.';

// ============================================
// Auth Schema Types
// ============================================

type OAuthAuthMethod = {
  type: 'oauth';
  provider: string;
  requiredScopes?: string[];
  optionalScopes?: string[];
  resource?: string;
  loginScopes?: string[];
  authorizationUrl?: string;
  tokenUrl?: string;
  userinfoUrl?: string;
  authParams?: Record<string, string>;
  tokenEndpointAuthMethod?: 'client_secret_post' | 'client_secret_basic' | 'none';
  usePkce?: boolean;
  clientIdKey?: string;
  clientSecretKey?: string;
  setupInstructions?: string;
  loginProvisioning?: {
    autoCreateConnection?: boolean;
  };
};

type EnvKeyAuthMethod = {
  type: 'env_keys';
  required?: boolean;
  fields?: Array<{
    key: string;
    label?: string;
    description?: string;
    secret?: boolean;
    required?: boolean;
    example?: string;
  }>;
};

type BrowserAuthMethod = {
  type: 'browser';
  mode?: 'cookies' | 'live';
  required?: boolean;
  description?: string;
};

type InteractiveAuthMethod = {
  type: 'interactive';
  required?: boolean;
  scope?: 'connection' | 'org';
  expectedArtifact?: 'qr' | 'code' | 'redirect' | 'prompt';
  timeoutSec?: number;
  description?: string;
};

type AuthSchema =
  | { methods?: Array<Record<string, unknown>> }
  | Record<string, unknown>
  | null
  | undefined;

// ============================================
// Auth Schema Helpers
// ============================================

function getAuthMethods(authSchema: AuthSchema): Array<Record<string, unknown>> {
  const methods = (authSchema as { methods?: unknown } | null)?.methods;
  return Array.isArray(methods) ? methods : [];
}

export function getOAuthMethods(authSchema: AuthSchema): OAuthAuthMethod[] {
  return getAuthMethods(authSchema).filter(
    (method): method is OAuthAuthMethod =>
      method.type === 'oauth' && typeof method.provider === 'string'
  );
}

export function getEnvKeyMethods(authSchema: AuthSchema): EnvKeyAuthMethod[] {
  return getAuthMethods(authSchema).filter(
    (method): method is EnvKeyAuthMethod => method.type === 'env_keys'
  );
}

export function getBrowserMethods(authSchema: AuthSchema): BrowserAuthMethod[] {
  return getAuthMethods(authSchema).filter(
    (method): method is BrowserAuthMethod => method.type === 'browser'
  );
}

export function getInteractiveMethods(authSchema: AuthSchema): InteractiveAuthMethod[] {
  return getAuthMethods(authSchema).filter(
    (method): method is InteractiveAuthMethod => method.type === 'interactive'
  );
}

export function getOAuthCredentialKeys(method: OAuthAuthMethod): {
  clientIdKey: string;
  clientSecretKey: string;
} {
  const providerUpper = method.provider.toUpperCase();
  return {
    clientIdKey:
      typeof method.clientIdKey === 'string' && method.clientIdKey.trim().length > 0
        ? method.clientIdKey
        : `${providerUpper}_CLIENT_ID`,
    clientSecretKey:
      typeof method.clientSecretKey === 'string' && method.clientSecretKey.trim().length > 0
        ? method.clientSecretKey
        : `${providerUpper}_CLIENT_SECRET`,
  };
}

/**
 * The client an OAuth connect or callback uses for one route. A selected app is
 * authoritative: filling missing fields from deployment credentials could
 * substitute another client or pair one app's ID with another app's secret.
 * `deploymentCredentials` says whether the trusted catalog declares this route
 * (`catalogDeclaresOAuthCredentialRoute`); see `releasedOAuthAppValues` for
 * what each kind of profile releases.
 */
export async function resolveOAuthAppClientCredentials(params: {
  organizationId: string;
  connectorKey: string;
  appProfile: { connector_key: string | null; auth_data?: unknown; metadata?: unknown } | null | undefined;
  route: OAuthCredentialRoute;
  deploymentCredentials: boolean;
}): Promise<{ clientId: string | null; clientSecret: string | null }> {
  const { clientIdKey, clientSecretKey } = oauthClientKeys(params.route);
  const values = await releasedOAuthAppValues({
    organizationId: params.organizationId,
    connectorKey: params.connectorKey,
    appProfile: params.appProfile,
    route: params.route,
    catalogRoute: params.deploymentCredentials,
  });
  return { clientId: values[clientIdKey] || null, clientSecret: values[clientSecretKey] || null };
}

/**
 * Auto-provision an env-backed `oauth_app` profile from deployment env vars,
 * mirroring how GLOBAL LOGIN resolves its client (auth/config.ts
 * `resolveLoginProviderCredentials`). Only a method whose env-var names and
 * endpoints the trusted catalog declares qualifies: a workspace-authored
 * definition could otherwise copy any server secret into its own profile. The
 * connector OAuth-CONNECT path previously required a hand-created app profile
 * even when `GITHUB_CLIENT_ID`/`GITHUB_CLIENT_SECRET` were configured (the same
 * vars login already uses), failing with "Select or create an … app profile
 * first". This closes that gap: when the connector's `clientIdKey` /
 * `clientSecretKey` (defaulting to `${PROVIDER}_CLIENT_ID/_SECRET`) are present
 * in the environment AND no `oauth_app` profile serves this route, we persist
 * one so the existing connect + callback flow resolves the client with zero
 * manual entry. The profile stores no credential, only the catalog route it is
 * stamped for (`deployment: true`); `releasedOAuthAppValues` reads the env
 * client for that route alone, so a rotated or removed env is never shadowed
 * by a stale copy and no other route can reuse it.
 *
 * Idempotent + multi-replica safe: the profile is a Postgres row; a concurrent
 * racer reuses or adds a deployment-backed row for the same route. Returns the
 * profile when it resolved/created one, else null (env vars absent → caller
 * falls back to the original "create an app profile" message).
 */
export async function ensureEnvBackedOAuthAppProfile(params: {
  organizationId: string;
  connectorKey: string;
  connectorName: string;
  method: OAuthAuthMethod;
  createdBy?: string | null;
}): Promise<AuthProfileRow | null> {
  const { organizationId, connectorKey, method } = params;
  const provider = method.provider;

  // Already have an active app profile for this route? Honor it (manual entry wins).
  const existingActive = await getPrimaryAuthProfileForKind({
    organizationId,
    connectorKey,
    profileKind: 'oauth_app',
    route: method,
  });
  if (existingActive?.status === 'active') return existingActive;

  if (!(await catalogDeclaresOAuthCredentialRoute(connectorKey, method))) {
    return null;
  }
  const { clientIdKey, clientSecretKey } = getOAuthCredentialKeys(method);
  if (!process.env[clientIdKey] || !process.env[clientSecretKey]) return null;

  const slug = deriveAuthProfileSlug(`${connectorKey}-${provider}-app`);
  const displayName = `${params.connectorName} ${provider[0]?.toUpperCase() ?? ''}${provider.slice(1)} App`;
  const oauthAppRoute = { method, deployment: true };

  // The derived slug can name an app with its own client that connections
  // pin by id. Only a deployment-backed app for this same route is reused;
  // anything else keeps its client and a new profile takes the next slug.
  const existing = await getAuthProfileBySlug(organizationId, slug);
  const existingStamp = existing ? readOAuthAppRouteStamp(existing.metadata) : undefined;
  if (
    existing?.profile_kind === 'oauth_app' &&
    existing.connector_key === connectorKey &&
    existingStamp?.deployment &&
    existingStamp.route === oauthCredentialRouteKey(method)
  ) {
    return updateAuthProfile({
      organizationId,
      slug,
      displayName,
      authData: {},
      oauthAppRoute,
      status: 'active',
      provider,
    });
  }

  return createAuthProfile({
    organizationId,
    connectorKey,
    displayName,
    slug,
    profileKind: 'oauth_app',
    authData: {},
    oauthAppRoute,
    provider,
    createdBy: params.createdBy ?? 'env',
  });
}

export function resolveRequestedOAuthScopes(
  method: OAuthAuthMethod,
  requestedScopes?: string[] | null
): string[] {
  const loginScopes = Array.isArray(method.loginScopes)
    ? method.loginScopes.filter((scope): scope is string => typeof scope === 'string')
    : [];
  const requiredScopes = Array.isArray(method.requiredScopes)
    ? method.requiredScopes.filter((scope): scope is string => typeof scope === 'string')
    : [];
  const optionalScopes = new Set(
    Array.isArray(method.optionalScopes)
      ? method.optionalScopes.filter((scope): scope is string => typeof scope === 'string')
      : []
  );
  const requestedOptionalScopes = (requestedScopes ?? []).filter(
    (scope): scope is string => typeof scope === 'string' && optionalScopes.has(scope)
  );
  return Array.from(new Set([...loginScopes, ...requiredScopes, ...requestedOptionalScopes]));
}

export function buildOAuthConnectConfig(
  method: OAuthAuthMethod,
  requestedScopes?: string[] | null
): Record<string, unknown> {
  const authParams =
    method.authParams && typeof method.authParams === 'object'
      ? Object.fromEntries(
          Object.entries(method.authParams).filter(([, value]) => typeof value === 'string')
        )
      : undefined;

  return {
    provider: method.provider,
    scopes: resolveRequestedOAuthScopes(method, requestedScopes),
    ...getOAuthCredentialKeys(method),
    ...(typeof method.authorizationUrl === 'string'
      ? { authorizationUrl: method.authorizationUrl }
      : {}),
    ...(typeof method.tokenUrl === 'string' ? { tokenUrl: method.tokenUrl } : {}),
    ...(typeof method.userinfoUrl === 'string' ? { userinfoUrl: method.userinfoUrl } : {}),
    ...(authParams && Object.keys(authParams).length > 0 ? { authParams } : {}),
    ...(method.tokenEndpointAuthMethod
      ? { tokenEndpointAuthMethod: method.tokenEndpointAuthMethod }
      : {}),
    ...(typeof method.usePkce === 'boolean' ? { usePkce: method.usePkce } : {}),
    ...(typeof method.resource === 'string' ? { resource: method.resource } : {}),
  };
}

function splitAuthValuesBySchema(
  authSchema: AuthSchema,
  authValues: Record<string, string>
): {
  envValues: Record<string, string>;
  oauthAppProfiles: Array<{ method: OAuthAuthMethod; provider: string; credentials: Record<string, string> }>;
} {
  const oauthProfiles: Array<{ method: OAuthAuthMethod; provider: string; credentials: Record<string, string> }> = [];
  const claimedKeys = new Set<string>();

  for (const method of getOAuthMethods(authSchema)) {
    const { clientIdKey, clientSecretKey } = getOAuthCredentialKeys(method);
    const credentials: Record<string, string> = {};

    if (authValues[clientIdKey]) {
      credentials[clientIdKey] = authValues[clientIdKey];
      claimedKeys.add(clientIdKey);
    }
    if (authValues[clientSecretKey]) {
      credentials[clientSecretKey] = authValues[clientSecretKey];
      claimedKeys.add(clientSecretKey);
    }

    if (Object.keys(credentials).length > 0) {
      oauthProfiles.push({ method, provider: method.provider.toLowerCase(), credentials });
    }
  }

  const envValues = Object.fromEntries(
    Object.entries(authValues).filter(([key]) => !claimedKeys.has(key))
  );

  return { envValues, oauthAppProfiles: oauthProfiles };
}

// ============================================
// upsertConnectorAuthProfiles
// ============================================

export async function upsertConnectorAuthProfiles(params: {
  organizationId: string;
  connectorKey: string;
  connectorName: string;
  authSchema: AuthSchema;
  authValues: Record<string, string>;
  createdBy: string;
}, transaction?: DbClient): Promise<string[]> {
  const keysUpdated = new Set<string>();
  const { envValues, oauthAppProfiles } = splitAuthValuesBySchema(
    params.authSchema,
    params.authValues
  );

  for (const profile of oauthAppProfiles) {
    const profileSlug = deriveAuthProfileSlug(`${params.connectorKey}-${profile.provider}-app`);
    const displayName = `${params.connectorName} ${profile.provider[0]?.toUpperCase() ?? ''}${profile.provider.slice(1)} App`;
    // The credentials are entered for this method's route. They replace the
    // derived-slug app only when it is this connector's own stored client for
    // that same route (a rotation). Connections pin an app by id, so any other
    // row under the slug keeps its client and a new profile takes the next slug.
    const oauthAppRoute = { method: profile.method };
    const existing = await getAuthProfileBySlug(params.organizationId, profileSlug, transaction);
    if (
      existing?.profile_kind === 'oauth_app' &&
      existing.connector_key === params.connectorKey &&
      !readOAuthAppRouteStamp(existing.metadata)?.deployment &&
      (await oauthAppServesRoute(
        { organizationId: params.organizationId, route: profile.method, appProfile: existing },
        transaction
      ))
    ) {
      await updateAuthProfile({
        organizationId: params.organizationId,
        slug: profileSlug,
        displayName,
        authData: profile.credentials,
        oauthAppRoute,
        status: 'active',
        provider: profile.provider,
      }, transaction);
    } else {
      await createAuthProfile({
        organizationId: params.organizationId,
        connectorKey: params.connectorKey,
        displayName,
        slug: profileSlug,
        profileKind: 'oauth_app',
        authData: profile.credentials,
        oauthAppRoute,
        provider: profile.provider,
        createdBy: params.createdBy,
      }, transaction);
    }
    for (const key of Object.keys(profile.credentials)) {
      keysUpdated.add(key);
    }
  }

  if (Object.keys(envValues).length > 0) {
    const profileSlug = deriveAuthProfileSlug(`${params.connectorKey}-default`);
    const existing = await getAuthProfileBySlug(params.organizationId, profileSlug, transaction);
    if (existing) {
      await updateAuthProfile({
        organizationId: params.organizationId,
        slug: profileSlug,
        displayName: `${params.connectorName} Default`,
        authData: envValues,
        status: 'active',
      }, transaction);
    } else {
      await createAuthProfile({
        organizationId: params.organizationId,
        connectorKey: params.connectorKey,
        displayName: `${params.connectorName} Default`,
        slug: profileSlug,
        profileKind: 'env',
        authData: envValues,
        createdBy: params.createdBy,
      }, transaction);
    }
    for (const key of Object.keys(envValues)) {
      keysUpdated.add(key);
    }
  }

  return Array.from(keysUpdated);
}

// ============================================
// Shared Helpers
// ============================================

export function mapConnectionStatusToFeedStatus(status: string): 'active' | 'paused' {
  return status === 'active' ? 'active' : 'paused';
}

export function enrichWithAuthProfiles(
  row: Record<string, unknown>,
  authProfile: AuthProfileRow | null,
  appAuthProfile: AuthProfileRow | null
): Record<string, unknown> {
  return {
    ...row,
    auth_profile_slug: authProfile?.slug ?? null,
    auth_profile_name: authProfile?.display_name ?? null,
    auth_profile_status: authProfile?.status ?? null,
    app_auth_profile_slug: appAuthProfile?.slug ?? null,
    app_auth_profile_name: appAuthProfile?.display_name ?? null,
    app_auth_profile_status: appAuthProfile?.status ?? null,
  };
}

export function getConnectBaseUrl(ctx: ToolContext): string {
  const contextBase = ctx.baseUrl?.trim().replace(/\/+$/, '');
  if (contextBase) {
    try {
      const path = new URL(contextBase).pathname.replace(/\/+$/, '');
      if (path && path !== '/') return contextBase;
    } catch {
      return contextBase;
    }
  }

  const appBase = contextBase ?? (ctx.requestUrl ? new URL(ctx.requestUrl).origin : '');
  if (appBase) return new URL(appBase).origin.replace(/\/+$/, '');

  const configuredGateway = getConfiguredPublicGatewayUrl();
  return configuredGateway ? new URL(configuredGateway).origin.replace(/\/+$/, '') : '';
}

export function getGatewayBaseUrl(ctx: ToolContext): string {
  const contextBase = ctx.baseUrl?.trim().replace(/\/+$/, '');
  if (contextBase) {
    try {
      const path = new URL(contextBase).pathname.replace(/\/+$/, '');
      if (path && path !== '/') return contextBase;
    } catch {
      return contextBase;
    }
  }

  return (
    getConfiguredPublicGatewayUrl() ??
    contextBase ??
    (ctx.requestUrl ? new URL(ctx.requestUrl).origin : '')
  ).replace(/\/+$/, '');
}

const OAUTH_APP_ROUTE_MISMATCH_ERROR =
  'The selected OAuth app is bound to a different OAuth configuration than this connector uses. Enter the app credentials for this connector, or use an app created for it.';

/** Both connection edits and consent issuance must respect legacy grant bindings. */
async function oauthAppBindings(profile: AuthProfileRow): Promise<Set<number>> {
  const sql = getDb();
  const linked = await sql`
    SELECT app_auth_profile_id FROM connections
    WHERE organization_id = ${profile.organization_id} AND auth_profile_id = ${profile.id}
      AND deleted_at IS NULL AND app_auth_profile_id IS NOT NULL
  `;
  const ids = new Set(linked.map(row => Number(row.app_auth_profile_id)));
  const stored = profile.auth_data?.app_auth_profile_id;
  if (typeof stored === 'number') ids.add(stored);
  return ids;
}

/** Resolve account authorization without changing the app behind an existing grant. */
export async function resolveOAuthProfileApp(params: {
  ctx: ToolContext;
  connectorKey: string;
  method: OAuthAuthMethod;
  appAuthProfileSlug?: string;
  authProfile?: AuthProfileRow;
  /** The server has verified a managed-auth lender offer for this connector. */
  allowManagedApp?: boolean;
}): Promise<{ appAuthProfile: AuthProfileRow | null } | { error: string }> {
  const { ctx, connectorKey, method, authProfile } = params;
  const sql = getDb();
  const appIds = authProfile ? await oauthAppBindings(authProfile) : new Set<number>();
  if (appIds.size > 1) {
    return withFailureCode({ error: 'This account is linked to different OAuth apps. Use a separate account profile for each app before reconnecting.' }, 'VALIDATION');
  }
  const boundId = appIds.values().next().value;
  const selected = params.appAuthProfileSlug
    ? await getAuthProfileBySlug(ctx.organizationId, params.appAuthProfileSlug)
    : null;
  if (params.appAuthProfileSlug && !selected) return withFailureCode({ error: 'The selected OAuth app was not found in this workspace.' }, 'NOT_FOUND');
  if (boundId && selected && selected.id !== boundId) {
    return withFailureCode({ error: 'This account is already bound to a different OAuth app. Create a separate account profile to use another app; existing access has not changed.' }, 'VALIDATION');
  }
  const servesRoute = (row: AuthProfileRow) =>
    oauthAppServesRoute({ organizationId: ctx.organizationId, route: method, appProfile: row });
  let app = boundId ? await getAuthProfileById(ctx.organizationId, boundId) : selected;
  if (!app && !boundId) {
    const apps: AuthProfileRow[] = [];
    for (const row of await sql<AuthProfileRow>`
      SELECT * FROM auth_profiles
      WHERE organization_id = ${ctx.organizationId}
        AND profile_kind = 'oauth_app' AND status = 'active' AND LOWER(provider) = ${method.provider.toLowerCase()}
    `) {
      if (await servesRoute(row)) apps.push(row);
    }
    const workspaceDefault = apps.find(row => row.is_default_for_connector && row.connector_key === connectorKey);
    app = workspaceDefault ?? (apps.length === 1 ? apps[0]! : null);
    if (!app && params.allowManagedApp) {
      app = await getPrimaryAuthProfileForKind({
        organizationId: ctx.organizationId,
        connectorKey,
        profileKind: 'oauth_app',
        route: method,
      });
    }
    if (!app && apps.length > 1) {
      return withFailureCode({ error: 'Multiple OAuth apps are available. Choose app_auth_profile_slug explicitly or ask an administrator to set the workspace default.' }, 'VALIDATION');
    }
  }
  if (boundId || app) {
    if (!app || app.profile_kind !== 'oauth_app' || app.status !== 'active' ||
        app.provider?.toLowerCase() !== method.provider.toLowerCase()) {
      return withFailureCode({ error: 'The selected OAuth app is unavailable. Ask an administrator to restore that app configuration before reconnecting.' }, 'VALIDATION');
    }
    if (!(await servesRoute(app))) {
      return withFailureCode({ error: OAUTH_APP_ROUTE_MISMATCH_ERROR }, 'VALIDATION');
    }
    if (
      !boundId &&
      !params.allowManagedApp &&
      (!app.is_default_for_connector || app.connector_key !== connectorKey) &&
      !(await callerIsAdmin(sql, ctx))
    ) {
      return withFailureCode({ error: 'Members must use the workspace-default OAuth app. Ask an administrator to set the default before connecting your account.' }, 'PERMISSION');
    }
  }
  return { appAuthProfile: app };
}

/**
 * Reissue, or hand back, the OAuth connect link for a connection whose consent
 * never completed: a row parked at pending_auth, or one revoked or paused with
 * CONNECT_TOKEN_EXPIRED_ERROR before any account was linked. Shared by the
 * idempotent connect path and by reauthenticate on a profile-less connection,
 * so both keep one lock order, guard set, scope selection and token swap.
 * `connectTokenId` pins the token connect discovery found; without it the
 * connection's latest pending or expired OAuth token is used.
 */
export async function recoverPendingOAuthConnection(params: {
  connectionId: number;
  connectTokenId?: number;
  connector: ScopedConnectorDefinitionRow;
  connectorKey: string;
  ctx: ToolContext;
  requestedScopes?: string[];
  appAuthProfileSlug?: string;
}): Promise<
  | { error: string }
  | { action: 'connect'; connection_id: number; slug: string | undefined; status: 'active'; message: string }
  | {
      action: 'connect';
      connection_id: number;
      slug: string | undefined;
      status: 'pending_auth';
      auth_type: 'oauth';
      connect_url: string;
      connect_token: string;
      expires_at: string;
      instructions: string;
    }
> {
  const { connectionId, connector, connectorKey, ctx } = params;
  const { organizationId, userId } = ctx;
  const sql = getDb();
  const recovered = await sql.begin(async (tx) => {
    // Match callback lock order: token, selected account profile, connection.
    // Discovery is only a hint; authorization and renewal use these live rows.
    const [token] = params.connectTokenId !== undefined
      ? await tx`SELECT * FROM connect_tokens
        WHERE id = ${params.connectTokenId} AND organization_id = ${organizationId} FOR UPDATE`
      : await tx`SELECT * FROM connect_tokens
        WHERE connection_id = ${connectionId} AND organization_id = ${organizationId}
          AND auth_type = 'oauth' AND status IN ('pending', 'expired')
        ORDER BY created_at DESC, id DESC LIMIT 1 FOR UPDATE`;
    if (!token) {
      return params.connectTokenId !== undefined
        ? { error: 'Connection setup changed. Retry connecting this account.' }
        : { error: 'Connection has no OAuth authorization to recover. Connect the account again.' };
    }
    const [targetHint] = await tx`SELECT auth_profile_id FROM connections
      WHERE id = ${connectionId} AND organization_id = ${organizationId} AND deleted_at IS NULL`;
    if (!targetHint) return withFailureCode({ error: CONNECTION_NOT_FOUND_ERROR }, 'NOT_FOUND');
    const [profile] = targetHint.auth_profile_id ? await tx`
      SELECT ap.*, a.scope AS account_scope FROM auth_profiles ap
      LEFT JOIN account a ON a.id = ap.account_id
      WHERE ap.id = ${targetHint.auth_profile_id} AND ap.organization_id = ${organizationId}
      FOR UPDATE OF ap` : [];
    const [target] = await tx`SELECT * FROM connections
      WHERE id = ${connectionId} AND organization_id = ${organizationId} AND deleted_at IS NULL FOR UPDATE`;
    if (!target || target.auth_profile_id !== targetHint.auth_profile_id) {
      return withFailureCode({ error: 'Connection setup changed. Retry connecting this account.' }, 'VALIDATION');
    }
    if (!userId || target.created_by !== userId) return withFailureCode({ error: 'You can only re-authenticate connections you created.' }, 'PERMISSION');
    if (target.auth_profile_id && profile?.profile_kind !== 'oauth_account') return withFailureCode({ error: 'The selected OAuth account profile is no longer available.' }, 'NOT_FOUND');
    if (profile) {
      const ownershipError = oauthAccountOwnershipError(profile as { profile_kind: string; created_by: string | null }, userId, target.created_by);
      if (ownershipError) return withFailureCode({ error: ownershipError }, 'PERMISSION');
    }
    if (target.status === 'active') return { active: true as const, target };
    if (token.status === 'expired') {
      // Another retry may have replaced the token while this one waited for its
      // lock. Rediscover that replacement instead of issuing a second live link.
      const [latest] = await tx`SELECT id FROM connect_tokens
        WHERE connection_id = ${target.id} AND organization_id = ${organizationId}
          AND auth_type = 'oauth' AND status IN ('pending', 'expired')
        ORDER BY created_at DESC, id DESC LIMIT 1`;
      if (latest?.id !== token.id) return withFailureCode({ error: 'Connection setup changed. Retry connecting this account.' }, 'VALIDATION');
    }
    // A paused unfinished row is the same case as a reaped one: its feeds never started.
    if (target.status !== 'pending_auth' && !((target.status === 'revoked' || target.status === 'paused') &&
        !target.auth_profile_id && !target.account_id && target.error_message === CONNECT_TOKEN_EXPIRED_ERROR)) {
      return withFailureCode({ error: 'This connection is no longer awaiting OAuth setup. Review the connection before reconnecting.' }, 'VALIDATION');
    }
    const oldConfig = (token.auth_config ?? {}) as Record<string, unknown>;
    const appId = target.app_auth_profile_id ?? profile?.auth_data?.app_auth_profile_id ?? oldConfig.appAuthProfileId ?? null;
    const [app] = appId ? await tx<AuthProfileRow>`SELECT * FROM auth_profiles
      WHERE id = ${appId} AND organization_id = ${organizationId} AND profile_kind = 'oauth_app'` : [];
    if (params.appAuthProfileSlug && params.appAuthProfileSlug !== app?.slug) {
      return withFailureCode({ error: 'A pending account connection uses a different OAuth app. Select that app on the connection before retrying.' }, 'VALIDATION');
    }
    const provider = String(profile?.provider ?? app?.provider ?? oldConfig.provider ?? '').toLowerCase();
    const oauthMethods = getOAuthMethods(connector.auth_schema);
    const method = oauthMethods.find((m) => m.provider.toLowerCase() === provider);
    if (!method) return withFailureCode({ error: 'The OAuth provider is no longer available. Review this connector’s app configuration.' }, 'NOT_FOUND');
    if (app && !(await oauthAppServesRoute({ organizationId, route: method, appProfile: app }, tx))) {
      return withFailureCode({ error: OAUTH_APP_ROUTE_MISMATCH_ERROR }, 'VALIDATION');
    }
    // Revalidate pending requests as well as grants against the active definition.
    const selection = selectReconnectOAuthScopes({
      method,
      feedsSchema: connector.feeds_schema,
      historicalScopes: [
        ...(String(oldConfig.provider ?? '').toLowerCase() === method.provider.toLowerCase()
          ? normalizeScopeList(oldConfig.requestedScopes ?? oldConfig.scopes) : []),
        ...normalizeScopeList(profile?.account_scope ?? profile?.auth_data?.granted_scopes),
      ],
      requestedScopes: params.requestedScopes,
    });
    const scopes = selection.requestedScopes;
    const scopeAudit = {
      droppedHistoricalScopes: selection.droppedHistoricalScopes,
      scopeSelection: `reconnect-preserve-declared@${connector.version}`,
    };
    const bindingsChanged = token.auth_profile_id !== target.auth_profile_id ||
      (appId !== null && oldConfig.appAuthProfileId !== appId);
    const needsRenewal = bindingsChanged || token.status !== 'pending' || new Date(token.expires_at).getTime() <= Date.now();
    if (needsRenewal) {
      // Provider endpoints and initialization belong to the current method.
      // Carry forward only deferred account metadata and the requested scopes.
      const pendingMeta = oldConfig.pendingProfileMeta as { displayName: string; slug: string } | undefined;
      const authConfig = { ...buildOAuthConnectConfig(method),
        ...(pendingMeta ? { pendingProfileMeta: { displayName: pendingMeta.displayName, slug: pendingMeta.slug,
          connectorKey: target.connector_key, provider: method.provider } } : {}),
        appAuthProfileId: appId,
        scopes, requestedScopes: scopes, ...scopeAudit };
      // Invalidate the old bearer link and issue its replacement atomically.
      await tx`UPDATE connect_tokens SET status = 'expired' WHERE id = ${token.id}`;
      const fresh = await createConnectToken({ connectionId: target.id, authProfileId: target.auth_profile_id,
        organizationId, connectorKey, authType: 'oauth', authConfig, createdBy: userId }, tx);
      await tx`UPDATE connections SET status = 'pending_auth', error_message = NULL, updated_at = NOW()
        WHERE id = ${target.id} AND organization_id = ${organizationId}`;
      return { token: fresh.token as string, expires_at: fresh.expires_at as string | Date, target };
    }
    await tx`UPDATE connect_tokens
      SET auth_config = COALESCE(auth_config, '{}'::jsonb) || ${tx.json({ scopes, requestedScopes: scopes, ...scopeAudit })}::jsonb
      WHERE id = ${token.id}`;
    return { token: token.token as string, expires_at: token.expires_at as string | Date, target };
  });
  if ('error' in recovered) return recovered as { error: string };
  if ('active' in recovered) return { action: 'connect', connection_id: recovered.target.id,
    slug: recovered.target.slug ?? undefined, status: 'active',
    message: 'This connection is already active. Check client.operations.listAvailable({ connection_id }) for the requested capabilities before resuming the original task.' };
  const { target } = recovered;
  // Existing profiles were checked as oauth_account above; unlinked pending
  // rows receive that kind on consent. Preserve the personal-scope warning.
  const pendingScopeWarning = personalConnectionScopeWarning({
    visibility: target.visibility,
    profileKind: 'oauth_account',
  });
  return {
    action: 'connect',
    connection_id: target.id,
    slug: target.slug ?? undefined,
    status: 'pending_auth',
    auth_type: 'oauth',
    connect_url: `${getConnectBaseUrl(ctx)}/connect/${recovered.token}/oauth/start`,
    connect_token: recovered.token,
    expires_at: new Date(recovered.expires_at).toISOString(),
    instructions:
      'A pending connection already exists. Send the connect_url to the user to complete OAuth authorization.' +
      (pendingScopeWarning ? ` ${pendingScopeWarning}` : '') +
      " Poll with client.connections.get(connection_id) via query_sdk until status='active', then check client.operations.listAvailable({ connection_id }) for the requested capabilities before resuming the original task. Reuse this connection; do not create duplicate connections or feeds.",
  };
}

export async function issueOAuthReconnectLink(params: {
  authProfile: AuthProfileRow;
  ctx: ToolContext;
  requestedScopes?: string[];
  connectionId?: number;
  appAuthProfileSlug?: string;
  transaction?: DbClient;
}): Promise<
  | { error: string }
  | {
      authProfile: AuthProfileRow;
      connectUrl: string;
      connectToken: string;
      expiresAt: string;
    }
> {
  const { authProfile, ctx } = params;
  const ownershipError = oauthAccountOwnershipError(authProfile, ctx.userId);
  if (ownershipError) return withFailureCode({ error: ownershipError }, 'PERMISSION');
  if (
    authProfile.profile_kind !== 'oauth_account' ||
    !authProfile.provider ||
    !authProfile.connector_key
  ) {
    return withFailureCode({
      error: `Auth profile '${authProfile.slug}' is not a reconnectable OAuth account profile`,
    }, 'VALIDATION');
  }

  const connector = await getScopedConnectorDefinition({
    organizationId: ctx.organizationId,
    connectorKey: authProfile.connector_key,
  });
  if (!connector) {
    return withFailureCode({
      error: `Connector '${authProfile.connector_key}' not found or not active`,
    }, 'NOT_FOUND');
  }

  const provider = authProfile.provider.toLowerCase();
  const oauthMethod = getOAuthMethods(connector.auth_schema).find(
    (method) => method.provider.toLowerCase() === provider
  );
  if (!oauthMethod) {
    return withFailureCode({
      error: `Connector '${authProfile.connector_key}' no longer supports OAuth provider '${authProfile.provider}'`,
    }, 'VALIDATION');
  }

  const sql = params.transaction ?? getDb();
  if (params.connectionId) {
    const owned = await sql`
      SELECT 1 FROM connections
      WHERE organization_id = ${ctx.organizationId} AND id = ${params.connectionId}
        AND auth_profile_id = ${authProfile.id} AND deleted_at IS NULL
        AND created_by = ${ctx.userId}
    `;
    if (owned.length !== 1) {
      return withFailureCode({ error: 'Connection does not use this OAuth account profile.' }, 'VALIDATION');
    }
  }
  const appSelection = await resolveOAuthProfileApp({ ctx, connectorKey: authProfile.connector_key,
    method: oauthMethod, appAuthProfileSlug: params.appAuthProfileSlug, authProfile });
  if ('error' in appSelection) return appSelection;
  const appAuthProfileId = appSelection.appAuthProfile?.id;
  // A pending attempt must not change the requirements of a usable grant.
  // Keep selected scopes on the token; the callback commits them with credentials.
  // Historical scopes survive only where the active definition still declares
  // them. The callback records the scopes the provider actually grants.
  const selection = selectReconnectOAuthScopes({
    method: oauthMethod,
    feedsSchema: connector.feeds_schema,
    historicalScopes: readGrantedScopesFromAuthData(authProfile.auth_data),
    requestedScopes: [
      ...readRequestedScopesFromAuthData(authProfile.auth_data),
      ...(params.requestedScopes ?? []),
    ],
  });
  const requestedScopes = selection.requestedScopes;

  const connectToken = await createConnectToken({
    organizationId: ctx.organizationId,
    authProfileId: authProfile.id,
    connectionId: params.connectionId,
    connectorKey: authProfile.connector_key,
    authType: 'oauth',
    authConfig: {
      ...buildOAuthConnectConfig(oauthMethod, requestedScopes),
      scopes: requestedScopes,
      requestedScopes,
      ...(selection.droppedHistoricalScopes.length > 0
        ? { droppedHistoricalScopes: selection.droppedHistoricalScopes,
          scopeSelection: `reconnect-preserve-declared@${connector.version}` } : {}),
      ...(appAuthProfileId ? { appAuthProfileId } : {}),
    },
    createdBy: ctx.userId,
  }, params.transaction);

  return {
    authProfile,
    connectUrl: `${getConnectBaseUrl(ctx)}/connect/${connectToken.token}/oauth/start`,
    connectToken: connectToken.token,
    expiresAt: new Date(connectToken.expires_at).toISOString(),
  };
}

export async function buildViewUrl(
  ctx: ToolContext,
  connectorKey?: string | null
): Promise<string | undefined> {
  const { ownerSlug, baseUrl } = await getOrgUrlContext(ctx);
  if (!ownerSlug || !baseUrl) return undefined;
  return buildConnectionsUrl(ownerSlug, baseUrl, connectorKey);
}

/**
 * Default visibility for a newly created connection.
 *
 * A connection reads through ONE org-level credential (its auth profile's
 * token), not a per-reader credential — so an `org`-visible connection lets
 * EVERY org member read live through the connection owner's token. For a
 * personal login (`oauth_account` or `browser_session`, including captured
 * cookies) that means org-visible = the owner's private account exposed to
 * the whole org. So a personal-credential connection defaults to `private`
 * regardless of the creator's role — the credential being personal is a stronger
 * fact than "an admin made it". Other credential kinds (env secrets,
 * oauth_app client creds, service accounts) keep the role-based default
 * (admins/owners → `org`, members → `private`).
 */
export async function resolveConnectionVisibility(
  organizationId: string,
  userId?: string | null,
  profileKind?: string | null
): Promise<'org' | 'private'> {
  // Personal login → private, whatever the role. Checked BEFORE the role gate so
  // an admin attaching their own Gmail still defaults private.
  if (isPersonalCredentialKind(profileKind)) return 'private';
  if (!userId) return 'org';
  const sql = getDb();
  const role = await getWorkspaceRole(sql, organizationId, userId);
  return isAdminOrOwnerRole(role) ? 'org' : 'private';
}

/**
 * Is this auth-profile kind a PERSONAL credential — a single user's own login
 * whose account is not something the whole org should read through?
 * `oauth_account` and `browser_session` are personal, whether the latter uses
 * a live browser or captured cookies. Other kinds retain role-based defaults.
 *
 * A connection reads through ONE org-level credential, so an `org`-visible
 * connection on a personal credential exposes that user's private data to every
 * org member. This predicate is the single source of truth for "personal
 * credential ⇒ must default private", used at create AND at every later point a
 * connection can become personal-credential-backed (OAuth callback attach,
 * update re-point).
 */
export function isPersonalCredentialKind(profileKind?: string | null): boolean {
  return profileKind === 'oauth_account' || profileKind === 'browser_session';
}

/**
 * Explain who can reach a personal connection from an agent run.
 *
 * A private connection is visible only via `created_by = principal`
 * (`authz/connection-visibility.ts`). In a direct message, a chat turn's
 * principal is the member its sender is linked to, so the creator's own linked
 * DMs reach it; a group-conversation turn acts with no user and sees org-shared
 * connections only (`gateway/orchestration/chat-turn-actor.ts`). A headless
 * Automation run still acts as the AGENT OWNER (`workspace/multi-tenant.ts`), so only Automations
 * on agents the creator owns do. Runs acting as another member return
 * ZERO ROWS — not an error — and the agent behaves as if the connection does
 * not exist.
 *
 * Forcing personal credentials to `private` is correct and is NOT changed here
 * (org-visible would expose that user's inbox org-wide). This only makes the
 * consequence legible at connect time instead of silent at run time.
 */
export function personalConnectionScopeWarning(params: {
  visibility: 'org' | 'private';
  profileKind?: string | null;
}): string | undefined {
  if (params.visibility !== 'private') return undefined;
  if (!isPersonalCredentialKind(params.profileKind)) return undefined;
  return (
    'This personal connection is private to you. An agent can use it when you send a direct message to ' +
    'the agent from a chat account linked to your membership, and in Automations on ' +
    'agents YOU own, which run as the AGENT OWNER. Group conversations and runs that act as another member ' +
    'find nothing, and the agent behaves as if this connection does not exist.'
  );
}

/** The message the DB guard trigger raises when a personal-credential connection
 * is written with visibility='org'. Matched to translate the raw DB exception
 * into a clean tool error. Kept in sync with the migration
 * `20260703200000_connection_personal_cred_private_guard.sql`. */
export const PERSONAL_CRED_ORG_VISIBILITY_ERROR =
  'A personal-credential connection (your own OAuth login or browser session) cannot be org-visible — keep its visibility private.';

/** Does this DB error come from the personal-credential visibility guard trigger?
 * The trigger raises the distinctive substring under the check_violation SQLSTATE
 * (23514). We require BOTH the code AND the substring: 23514 alone is shared by
 * every real CHECK constraint (too broad), and the substring pins it to this
 * trigger. Lets any write path surface a friendly 400 instead of a raw 500. */
export function isPersonalCredVisibilityViolation(err: unknown): boolean {
  const e = err as { message?: string; code?: string };
  return e?.code === '23514' && (e?.message ?? '').includes('cannot be org-visible');
}

export async function resolveConnectionDisplayName(params: {
  explicitName?: string | null;
  connectorName: string;
  username?: string | null;
}): Promise<string> {
  if (params.explicitName?.trim()) return params.explicitName.trim();

  if (params.username) return `${params.connectorName} (${params.username})`;
  return params.connectorName;
}

// ============================================
// Auth Selection
// ============================================

interface AuthSelectionResult {
  selectedKind: 'none' | AuthProfileKind;
  pendingLiveBrowser?: LiveBrowserProfileParams;
  authProfile: AuthProfileRow | null;
  appAuthProfile: AuthProfileRow | null;
  oauthMethod: OAuthAuthMethod | null;
  envMethod: EnvKeyAuthMethod | null;
  browserMethod: BrowserAuthMethod | null;
  preferredMethodType: 'none' | 'oauth' | 'env_keys' | 'browser';
}

function getPreferredAuthMethodType(
  authSchema: AuthSchema
): AuthSelectionResult['preferredMethodType'] {
  for (const method of getAuthMethods(authSchema)) {
    if (method.type === 'oauth' || method.type === 'env_keys' || method.type === 'browser') {
      return method.type;
    }
  }
  return 'none';
}

const EMPTY_SELECTION = (params: {
  oauthMethod: OAuthAuthMethod | null;
  envMethod: EnvKeyAuthMethod | null;
  browserMethod: BrowserAuthMethod | null;
  preferredMethodType?: AuthSelectionResult['preferredMethodType'];
}): AuthSelectionResult => ({
  selectedKind: 'none',
  authProfile: null,
  appAuthProfile: null,
  oauthMethod: params.oauthMethod,
  envMethod: params.envMethod,
  browserMethod: params.browserMethod,
  preferredMethodType: params.preferredMethodType ?? 'none',
});

export function isExplicitNoAuthSelection(params: {
  authSchema: AuthSchema;
  authProfileSlug?: string | null;
  appAuthProfileSlug?: string | null;
}): boolean {
  return params.authProfileSlug === null && params.appAuthProfileSlug === null &&
    getAuthMethods(params.authSchema).some(method => method.type === 'none');
}

export async function resolveConnectionAuthSelection(params: {
  organizationId: string;
  connectorKey: string;
  authSchema:
    | { methods?: Array<Record<string, unknown>> }
    | Record<string, unknown>
    | null
    | undefined;
  authProfileSlug?: string | null;
  appAuthProfileSlug?: string | null;
  deviceWorkerId?: string | null;
  oauthAccountCreatedBy?: string | null;
  /** Updates retaining no account must not select an unrelated primary profile. */
  autoSelectAuthProfile?: boolean;
}): Promise<AuthSelectionResult> {
  const { organizationId, connectorKey } = params;
  const oauthMethod = getOAuthMethods(params.authSchema)[0] ?? null;
  const envMethod = getEnvKeyMethods(params.authSchema)[0] ?? null;
  const browserMethod = getBrowserMethods(params.authSchema)[0] ?? null;
  const preferredMethodType = getPreferredAuthMethodType(params.authSchema);
  if (isExplicitNoAuthSelection(params)) {
    return EMPTY_SELECTION({ oauthMethod, envMethod, browserMethod });
  }
  // Explicit null clears an account; only omission permits primary fallback.
  const autoSelect = params.autoSelectAuthProfile !== false && params.authProfileSlug !== null;

  // 0. An explicit app profile slug points at an `oauth_app` (local client
  //    credentials). Resolve it once so it can be honored as the oauth_account
  //    app profile (step 2).
  const explicitAppProfile = params.appAuthProfileSlug
    ? await resolveAuthProfileSlugToId({
        organizationId,
        slug: params.appAuthProfileSlug,
        connectorKey,
      })
    : null;

  if (params.appAuthProfileSlug && explicitAppProfile?.profile_kind !== 'oauth_app') {
    throw new ToolUserError('The selected OAuth app was not found for this connector.', 404, 'NOT_FOUND');
  }
  // An app is checked against this connector's method for the app's provider:
  // a connector can offer several providers, each with its own route.
  const assertServesRoute = async (app: AuthProfileRow | null) => {
    if (!app || !oauthMethod) return;
    const provider = app.provider?.trim().toLowerCase();
    const method = getOAuthMethods(params.authSchema).find((m) => !provider || m.provider.toLowerCase() === provider);
    if (!method || !(await oauthAppServesRoute({ organizationId, route: method, appProfile: app }))) {
      throw new ToolUserError(OAUTH_APP_ROUTE_MISMATCH_ERROR, 400, 'VALIDATION');
    }
  };
  await assertServesRoute(explicitAppProfile);

  const liveBrowserSetup = browserMethod?.mode === 'live' && params.deviceWorkerId
    && params.authProfileSlug === undefined && !params.appAuthProfileSlug
    ? { organizationId, connectorKey, deviceWorkerId: params.deviceWorkerId, userId: params.oauthAccountCreatedBy }
    : null;
  const liveBrowserProfile = liveBrowserSetup ? await findLiveBrowserProfile(liveBrowserSetup) : null;
  if (liveBrowserSetup && !liveBrowserProfile) {
    // Selection is read-only. Provision only with the accepted connection write.
    return { ...EMPTY_SELECTION({ oauthMethod, envMethod, browserMethod, preferredMethodType }),
      selectedKind: 'browser_session', pendingLiveBrowser: liveBrowserSetup };
  }

  // 1. Resolve explicitly selected auth profile, or auto-select the primary
  //    auth profile for the connector's preferred auth method.
  const authProfile = liveBrowserProfile ??
    (await resolveAuthProfileSlugToId({
      organizationId,
      slug: params.authProfileSlug,
      connectorKey,
    })) ??
    (autoSelect && preferredMethodType === 'env_keys' && envMethod
      ? await getPrimaryAuthProfileForKind({ organizationId, connectorKey, profileKind: 'env' })
      : null) ??
    (autoSelect && preferredMethodType === 'browser' && browserMethod && browserMethod.mode !== 'live'
      ? await getPrimaryAuthProfileForKind({
          organizationId,
          connectorKey,
          profileKind: 'browser_session',
          deviceWorkerId: params.deviceWorkerId ?? null,
        })
      : null) ??
    (autoSelect && preferredMethodType === 'oauth' && oauthMethod
      ? await getPrimaryAuthProfileForKind({
          organizationId,
          connectorKey,
          profileKind: 'oauth_account',
          provider: oauthMethod.provider,
          createdBy: params.oauthAccountCreatedBy,
        })
      : null);

  if (!authProfile) {
    return {
      ...EMPTY_SELECTION({ oauthMethod, envMethod, browserMethod, preferredMethodType }),
      appAuthProfile: explicitAppProfile,
    };
  }

  // 2. For OAuth accounts, also resolve the app credentials profile. Step 0
  //    already rejected an explicit slug that is not an `oauth_app` (local
  //    client credentials), so it can be honored as-is here.
  const needsAppAuth = authProfile.profile_kind === 'oauth_account' || !!params.appAuthProfileSlug;
  let appAuthProfile = needsAppAuth
    ? (explicitAppProfile ??
      (oauthMethod && authProfile.profile_kind === 'oauth_account'
        ? await getPrimaryAuthProfileForKind({
            organizationId,
            connectorKey,
            profileKind: 'oauth_app',
            route: oauthMethod,
          })
        : null))
    : null;

  const boundAppIds = authProfile.profile_kind === 'oauth_account'
    ? await oauthAppBindings(authProfile) : new Set<number>();
  if (boundAppIds.size > 1) {
    throw new ToolUserError('This account is linked to different OAuth apps. Use a separate account profile for each app.', 400, 'VALIDATION');
  }
  const boundAppId = boundAppIds.values().next().value;
  if (typeof boundAppId === 'number') {
    if (explicitAppProfile && explicitAppProfile.id !== boundAppId) {
      throw new ToolUserError('This account is already bound to a different OAuth app. Use a separate account profile for another app.', 400, 'VALIDATION');
    }
    appAuthProfile = await getAuthProfileById(organizationId, boundAppId);
    await assertServesRoute(appAuthProfile);
  }

  return {
    selectedKind: authProfile.profile_kind,
    authProfile,
    appAuthProfile,
    oauthMethod,
    envMethod,
    browserMethod,
    preferredMethodType,
  };
}

// ============================================
// Serialization
// ============================================

export function serializeAuthProfile(authProfile: AuthProfileRow): Record<string, unknown> {
  const browserSummary =
    authProfile.profile_kind === 'browser_session'
      ? summarizeBrowserSessionAuthData(authProfile.auth_data, authProfile.connector_key)
      : null;

  return {
    id: authProfile.id,
    organization_id: authProfile.organization_id,
    slug: authProfile.slug,
    display_name: authProfile.display_name,
    connector_key: authProfile.connector_key,
    profile_kind: authProfile.profile_kind,
    status: authProfile.status,
    provider: authProfile.provider,
    created_by: authProfile.created_by,
    created_at: authProfile.created_at,
    updated_at: authProfile.updated_at,
    device_worker_id: authProfile.device_worker_id,
    browser_kind: authProfile.browser_kind,
    is_default_for_connector: authProfile.is_default_for_connector,
    ...(authProfile.metadata?.http ? { http: authProfile.metadata.http } : {}),
    ...(authProfile.profile_kind === 'oauth_account'
      ? {
          requested_scopes: readRequestedScopesFromAuthData(authProfile.auth_data),
          granted_scopes: readGrantedScopesFromAuthData(authProfile.auth_data),
        }
      : {}),
    ...(browserSummary ?? {}),
    ...(authProfile.profile_kind === 'browser_session'
      ? {
          has_auth_data:
            browserSessionIsUsable(authProfile.auth_data, authProfile.connector_key),
        }
      : {}),
  };
}

// ============================================
// Post-install Auth Upsert
// ============================================

export async function maybeUpsertAuthAfterInstall(
  installed: {
    connectorKey: string;
    name: string;
    authSchema: AuthSchema;
    mcpOAuth?: McpOAuthMetadata;
  },
  authValues: Record<string, string> | undefined,
  ctx: ToolContext,
  transaction?: DbClient
): Promise<void> {
  const normalized = normalizeAuthValues(authValues ?? {});
  if (Object.keys(normalized).length > 0) {
    await upsertConnectorAuthProfiles({
      organizationId: ctx.organizationId,
      connectorKey: installed.connectorKey,
      connectorName: installed.name,
      authSchema: installed.authSchema,
      authValues: normalized,
      createdBy: ctx.userId ?? 'api',
    }, transaction);
  }

  const oauthMetadata = installed.mcpOAuth;
  if (!oauthMetadata) return;
  const callbackBase = getConnectBaseUrl(ctx);
  // Without dynamic registration, a server that accepts a client metadata
  // document can use this install's published document URL as the client ID.
  // The server must fetch that URL, so it needs a public HTTPS origin, and the
  // document declares a secretless client.
  const usesMetadataDocument =
    !oauthMetadata.registrationUrl &&
    oauthMetadata.clientIdMetadataDocumentSupported &&
    callbackBase.startsWith('https://') &&
    supportsPublicMcpOAuthClient(oauthMetadata);
  if (!oauthMetadata.registrationUrl && !usesMetadataDocument) return;

  const oauthMethod = getOAuthMethods(installed.authSchema)[0];
  if (!oauthMethod) {
    throw new Error('OAuth-protected MCP connector is missing its OAuth auth method');
  }

  if (!callbackBase) {
    throw new Error('A public Lobu callback URL is required to register the MCP OAuth client');
  }
  const redirectUri = getSharedOAuthCallbackUrl(callbackBase);
  const { clientIdKey, clientSecretKey } = getOAuthCredentialKeys(oauthMethod);
  const provider = oauthMethod.provider.toLowerCase();

  // The connector-definition row is the existing durable install chokepoint.
  // Lock it while checking/creating the one org-scoped dynamic client so two
  // replicas cannot both register separate provider clients for one connector.
  await withTransaction(transaction, async (tx) => {
    const connectorRows = await tx`
      SELECT id
      FROM connector_definitions
      WHERE organization_id = ${ctx.organizationId}
        AND key = ${installed.connectorKey}
        AND status = 'active'
      FOR UPDATE
    `;
    if (connectorRows.length === 0) {
      throw new Error(`Installed connector '${installed.connectorKey}' was not found`);
    }

    // An app registered for another route (the server's endpoints changed)
    // cannot serve this one, so only an app bound to this route is kept.
    const existingRows = await tx<AuthProfileRow>`
      SELECT *
      FROM auth_profiles
      WHERE organization_id = ${ctx.organizationId}
        AND connector_key = ${installed.connectorKey}
        AND profile_kind = 'oauth_app'
        AND status = 'active'
        AND lower(provider) = ${provider}
    `;
    for (const row of existingRows) {
      if (await oauthAppServesRoute({ organizationId: ctx.organizationId, route: oauthMethod, appProfile: row }, tx)) return;
    }

    const registration: { clientId: string; clientSecret?: string } | null =
      usesMetadataDocument
        ? { clientId: getClientMetadataDocumentUrl(callbackBase) }
        : await registerMcpOAuthClient({
            metadata: oauthMetadata,
            redirectUris: [redirectUri],
            clientName: `Lobu - ${installed.name}`,
          }).catch((error) => {
            if (!getAuthMethods(installed.authSchema).some((method) => method.type === 'none')) {
              throw error;
            }
            // Optional sign-in setup must not prevent an otherwise usable anonymous install.
            logger.warn(
              { connector_key: installed.connectorKey, error: getErrorMessage(error) },
              'Optional MCP OAuth registration failed; configure an OAuth app or retry installation to sign in'
            );
            return null;
          });
    if (!registration) return;

    await createAuthProfile(
      {
        organizationId: ctx.organizationId,
        connectorKey: installed.connectorKey,
        displayName: `${installed.name} OAuth App`,
        slug: deriveAuthProfileSlug(`${installed.connectorKey}-${provider}-app`),
        profileKind: 'oauth_app',
        authData: {
          [clientIdKey]: registration.clientId,
          ...(registration.clientSecret
            ? { [clientSecretKey]: registration.clientSecret }
            : {}),
        },
        oauthAppRoute: { method: oauthMethod },
        provider,
        createdBy: ctx.userId ?? 'api',
      },
      tx
    );
  });
}
