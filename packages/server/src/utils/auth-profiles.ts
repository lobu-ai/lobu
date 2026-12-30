import { createHash } from 'node:crypto';
import { slugify } from '@lobu/core';
import { HttpAuthBindingSchema, type HttpAuthBinding } from '@lobu/core/contracts/tools/manage-auth-profiles';
import { Value } from '@sinclair/typebox/value';
import { getDb, type DbClient } from '../db/client';
import { withTransaction } from '../db/transaction';
import { assertOAuthAccountGrant } from '../authz/oauth-account-ownership';
import { persistAuthCredentials } from './auth-credential-secrets';
import { ToolUserError } from './errors';
import { isUniqueViolation } from './pg-errors';
import {
  catalogDeclaresOAuthCredentialRoute,
  catalogOAuthMethods,
  findBundledConnectorFile,
  oauthCredentialRouteKey,
  type OAuthCredentialRoute,
} from './connector-catalog';
import { getOAuthAuthMethods, normalizeConnectorAuthSchema } from './connector-auth';
import logger from './logger';

export const HTTP_AUTH_TRANSPORT_HEADERS = new Set([
  'host', 'connection', 'content-length', 'transfer-encoding', 'upgrade',
  'proxy-authorization', 'proxy-authenticate', 'te', 'trailer', 'keep-alive',
]);

export function validateHttpAuthBinding(value: unknown): HttpAuthBinding {
  if (!Value.Check(HttpAuthBindingSchema, value)) {
    throw new ToolUserError('Invalid HTTP credential binding');
  }
  let url: URL;
  try { url = new URL(value.origin); } catch {
    throw new ToolUserError('HTTP credential origin must be an HTTPS origin');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new ToolUserError('HTTP credential origin must be an HTTPS origin without a path or userinfo');
  }
  const headers: Record<string, string> = {};
  for (const [name, field] of Object.entries(value.headers)) {
    const lower = name.toLowerCase();
    if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(lower) || HTTP_AUTH_TRANSPORT_HEADERS.has(lower) || !field.trim() || headers[lower]) {
      throw new ToolUserError('Invalid or duplicate HTTP credential header');
    }
    headers[lower] = field;
  }
  return { origin: url.origin, headers };
}

function assertHttpBoundFields(binding: HttpAuthBinding, authData?: Record<string, unknown>): void {
  if (Object.keys(authData ?? {}).some((key) => !Object.values(binding.headers).includes(key))) {
    throw new ToolUserError('Every HTTP-bound credential must be mapped to a header; put public configuration on the connection');
  }
}

export function readHttpAuthBinding(metadata?: Record<string, unknown>): HttpAuthBinding | null {
  // Malformed stored bindings must fail closed, never fall back to raw env delivery.
  return metadata && Object.hasOwn(metadata, 'http') ? validateHttpAuthBinding(metadata.http) : null;
}

/**
 * Thrown when an INSERT into auth_profiles with status='pending_auth' collides
 * with the partial unique index `auth_profiles_pending_oauth_account_unique`
 * (one pending oauth_account profile per org+connector+provider+user).
 * Carries the existing row so callers can choose to recover (return the
 * existing profile) instead of surfacing the error.
 */
export class PendingAuthConflictError extends ToolUserError {
  readonly existing: AuthProfileRow;

  constructor(existing: AuthProfileRow) {
    super(
      `An ${existing.profile_kind} auth profile for connector '${existing.connector_key ?? ''}'${existing.provider ? ` (${existing.provider})` : ''} is already pending authorization (slug: '${existing.slug}'). Finish authorizing it or delete it before creating a new one.`,
      409
    );
    this.name = 'PendingAuthConflictError';
    this.existing = existing;
  }
}

export type AuthProfileKind =
  | 'env'
  | 'oauth_app'
  | 'oauth_account'
  | 'browser_session'
  | 'interactive';
export type AuthProfileStatus = 'active' | 'pending_auth' | 'error' | 'revoked';

export type BrowserKind = 'chrome' | 'brave' | 'arc' | 'edge';

export interface AuthProfileRow {
  id: number;
  organization_id: string;
  slug: string;
  display_name: string;
  connector_key: string | null;
  profile_kind: AuthProfileKind;
  status: AuthProfileStatus;
  auth_data: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  account_id: string | null;
  provider: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  device_worker_id: string | null;
  browser_kind: BrowserKind | null;
  is_default_for_connector: boolean;
}

interface BrowserSessionSummary {
  auth_mode: 'cookies' | 'live' | 'empty';
  cookie_count: number;
  captured_at: string | null;
  auth_cookie_name: string | null;
  expires_at: string | null;
  is_expired: boolean;
}

interface BrowserSessionReadiness extends BrowserSessionSummary {
  usable: boolean;
}

/**
 * `auth_profiles.metadata` key binding an `oauth_app` profile to the one OAuth
 * route its client may be sent to: `{ route, catalog, deployment }`.
 *  - `route`: `oauthCredentialRouteKey` of the OAuth method the credentials
 *    were entered or provisioned for.
 *  - `catalog`: the trusted catalog declared that route for the profile's
 *    connector when it was stamped. A bundled catalog update moves only such
 *    stamps to the catalog's new route (`restampCatalogOAuthAppRoutes`).
 *  - `deployment`: the profile stores no client; the deployment env backs it.
 * Credential writes stamp it (`createAuthProfile` / `updateAuthProfile`);
 * metadata-only edits keep it. A profile without it is a legacy row whose
 * route is derived at use time (`legacyOAuthAppRoute`).
 */
export const OAUTH_APP_ROUTE_METADATA_KEY = 'oauth_app_route';

export interface OAuthAppRouteStamp {
  route: string;
  catalog: boolean;
  deployment: boolean;
}

/** What an OAuth method is entered or provisioned for, as `createAuthProfile` / `updateAuthProfile` take it. */
export interface OAuthAppRouteInput {
  method: OAuthCredentialRoute;
  /** The deployment env backs the app; the profile stores no client. */
  deployment?: boolean;
}

/** Provider and client env-var names of a stored route key, or null when it is not one. */
function parseOAuthRouteKey(route: string): { provider: string; clientIdKey: string; clientSecretKey: string } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(route);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 6) return null;
  const [provider, clientIdKey, clientSecretKey] = parsed;
  if (typeof provider !== 'string' || typeof clientIdKey !== 'string' || typeof clientSecretKey !== 'string') return null;
  if (!parsed.slice(3).every((endpoint) => endpoint === null || typeof endpoint === 'string')) return null;
  return { provider, clientIdKey, clientSecretKey };
}

/**
 * The route stamp of an `oauth_app` profile: `undefined` for a legacy profile
 * that carries none, `null` when the metadata or the stamp is malformed (the
 * profile is then released to no route).
 */
export function readOAuthAppRouteStamp(metadata: unknown): OAuthAppRouteStamp | null | undefined {
  if (metadata === null || metadata === undefined) return undefined;
  if (typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  if (!Object.hasOwn(metadata, OAUTH_APP_ROUTE_METADATA_KEY)) return undefined;
  const stamp = (metadata as Record<string, unknown>)[OAUTH_APP_ROUTE_METADATA_KEY];
  if (!stamp || typeof stamp !== 'object' || Array.isArray(stamp)) return null;
  const { route, catalog, deployment } = stamp as Record<string, unknown>;
  if (typeof route !== 'string' || !parseOAuthRouteKey(route)) return null;
  if (typeof catalog !== 'boolean' || typeof deployment !== 'boolean') return null;
  return { route, catalog, deployment };
}

function withOAuthAppRouteStamp(metadata: unknown, stamp: OAuthAppRouteStamp): Record<string, unknown> {
  const base = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata as Record<string, unknown> : {};
  return { ...base, [OAUTH_APP_ROUTE_METADATA_KEY]: stamp };
}

/** The stamp for credentials entered or provisioned for `input.method` under `connectorKey`. */
async function oauthAppRouteStamp(
  connectorKey: string | null,
  input: OAuthAppRouteInput,
  authData: Record<string, unknown> | undefined
): Promise<OAuthAppRouteStamp> {
  const catalog = !!connectorKey && (await catalogDeclaresOAuthCredentialRoute(connectorKey, input.method));
  const deployment = input.deployment === true;
  if (deployment && !catalog) {
    throw new Error('A deployment-backed OAuth app needs a route the trusted catalog declares for its connector');
  }
  if (deployment && Object.keys(normalizeAuthValues(authData ?? {})).length > 0) {
    throw new Error('A deployment-backed OAuth app stores no client credentials');
  }
  return { route: oauthCredentialRouteKey(input.method), catalog, deployment };
}

/** The client env-var names an OAuth route reads, defaulting by provider. */
export function oauthClientKeys(route: OAuthCredentialRoute): { clientIdKey: string; clientSecretKey: string } {
  const providerUpper = route.provider.toUpperCase();
  const text = (value: unknown) => (typeof value === 'string' && value.trim().length > 0 ? value : null);
  return {
    clientIdKey: text(route.clientIdKey) ?? `${providerUpper}_CLIENT_ID`,
    clientSecretKey: text(route.clientSecretKey) ?? `${providerUpper}_CLIENT_SECRET`,
  };
}

type OAuthAppProfileRef = {
  connector_key: string | null;
  provider?: string | null;
  auth_data?: unknown;
  metadata?: unknown;
};

/**
 * The route of a legacy `oauth_app` profile written before profiles were
 * stamped, derived without trusting anything an organization can redefine:
 *  - keyed to a bundled connector: the trusted catalog's route for that key,
 *    never the organization's current definition (a self-hosted install can
 *    override a built-in key with its own endpoints);
 *  - keyed to a workspace connector: the owner's active definition in the same
 *    organization (the workspace's own app), else none.
 * `deploymentCopy` says the stored client id is the deployment's own client id
 * for that route's env-var name: a copy the env-backed writer made. A rotated
 * secret keeps its client id, so the secret is not compared.
 */
export async function legacyOAuthAppRoute(params: {
  organizationId: string;
  appProfile: OAuthAppProfileRef;
  env?: Record<string, string | undefined>;
}, db: DbClient = getDb()): Promise<{ method: OAuthCredentialRoute; catalog: boolean; deploymentCopy: boolean } | null> {
  const owner = params.appProfile.connector_key;
  if (!owner) return null;
  const provider = params.appProfile.provider?.trim().toLowerCase() || null;
  const forProvider = (method: OAuthCredentialRoute) => !provider || method.provider.trim().toLowerCase() === provider;
  const catalog = findBundledConnectorFile(owner) !== null;
  let method: OAuthCredentialRoute | undefined;
  if (catalog) {
    method = (await catalogOAuthMethods(owner)).find(forProvider);
  } else {
    const [definition] = await db`
      SELECT auth_schema FROM connector_definitions
      WHERE organization_id = ${params.organizationId} AND key = ${owner} AND status = 'active'
      LIMIT 1
    `;
    method = definition
      ? getOAuthAuthMethods(normalizeConnectorAuthSchema(definition.auth_schema)).find(forProvider)
      : undefined;
  }
  if (!method) return null;
  const { clientIdKey } = oauthClientKeys(method);
  const storedClientId = normalizeAuthValues(params.appProfile.auth_data ?? {})[clientIdKey];
  const deploymentClientId = (params.env ?? process.env)[clientIdKey]?.trim();
  return { method, catalog, deploymentCopy: !!storedClientId && storedClientId === deploymentClientId };
}

/**
 * The one route an `oauth_app` profile may be released to, and whether the
 * deployment env backs it: its stamp, else the legacy route. A legacy copy of
 * the deployment client keyed to a workspace connector is released nowhere: a
 * workspace route is never a catalog route. Malformed metadata releases nothing.
 */
async function permittedOAuthAppRoute(params: {
  organizationId: string;
  appProfile: OAuthAppProfileRef;
  env?: Record<string, string | undefined>;
}, db: DbClient): Promise<{ route: string; deployment: boolean } | null> {
  const stamp = readOAuthAppRouteStamp(params.appProfile.metadata);
  if (stamp === null) return null;
  if (stamp) return { route: stamp.route, deployment: stamp.deployment };
  const legacy = await legacyOAuthAppRoute(params, db);
  if (!legacy || (legacy.deploymentCopy && !legacy.catalog)) return null;
  return { route: oauthCredentialRouteKey(legacy.method), deployment: false };
}

/**
 * Whether `appProfile` may be used for the OAuth `route`: only when the route
 * is the profile's one permitted route (`permittedOAuthAppRoute`), compared as
 * it goes on the wire. This holds for the connector the app is keyed to as
 * much as for any other: a connector's own definition can change, and sending
 * a client to the endpoints a definition now names would hand its secret to
 * whatever host that definition points at.
 */
export async function oauthAppServesRoute(params: {
  organizationId: string;
  route: OAuthCredentialRoute;
  appProfile: OAuthAppProfileRef;
  env?: Record<string, string | undefined>;
}, db: DbClient = getDb()): Promise<boolean> {
  const permitted = await permittedOAuthAppRoute(params, db);
  return permitted !== null && permitted.route === oauthCredentialRouteKey(params.route);
}

/**
 * The OAuth client values `connectorKey` receives for its OAuth `route`.
 * `catalogRoute` says whether the trusted catalog declares that route for the
 * connector (`catalogDeclaresOAuthCredentialRoute`).
 *  - Without a profile, the env backs a catalog route only.
 *  - A profile releases nothing unless `route` is its permitted route.
 *  - A deployment-backed profile releases the current env client, and only
 *    while the trusted catalog still declares that route for its connector.
 *  - Any other profile releases its stored client.
 * The values are one unit: the caller never fills a missing field from env.
 */
export async function releasedOAuthAppValues(params: {
  organizationId: string;
  connectorKey: string;
  appProfile: OAuthAppProfileRef | null | undefined;
  route: OAuthCredentialRoute;
  catalogRoute: boolean;
  env?: Record<string, string | undefined>;
}): Promise<Record<string, string>> {
  const env = params.env ?? process.env;
  const { clientIdKey, clientSecretKey } = oauthClientKeys(params.route);
  const fromEnv = () =>
    normalizeAuthValues({ [clientIdKey]: env[clientIdKey], [clientSecretKey]: env[clientSecretKey] });
  const appProfile = params.appProfile;
  if (!appProfile) return params.catalogRoute ? fromEnv() : {};
  const permitted = await permittedOAuthAppRoute({ organizationId: params.organizationId, appProfile, env }, getDb());
  if (!permitted || permitted.route !== oauthCredentialRouteKey(params.route)) {
    logger.warn(
      { organizationId: params.organizationId, connectorKey: params.connectorKey, appConnectorKey: appProfile.connector_key },
      'OAuth app withheld from a route it is not bound to'
    );
    return {};
  }
  if (permitted.deployment) {
    return appProfile.connector_key &&
      (await catalogDeclaresOAuthCredentialRoute(appProfile.connector_key, params.route))
      ? fromEnv()
      : {};
  }
  return normalizeAuthValues(appProfile.auth_data ?? {});
}

/** Whether a deployment-backed profile's client is present in the environment. */
export function deploymentCredentialsConfigured(
  metadata: unknown,
  env: Record<string, string | undefined> = process.env
): boolean {
  const stamp = readOAuthAppRouteStamp(metadata);
  const keys = stamp?.deployment ? parseOAuthRouteKey(stamp.route) : null;
  return !!keys && !!env[keys.clientIdKey]?.trim() && !!env[keys.clientSecretKey]?.trim();
}

/**
 * After the bundled catalog changes a built-in connector's OAuth routes, move
 * this organization's app profiles for that key whose stamp is a catalog route
 * the catalog no longer declares onto its current route for the same provider.
 * Only stamps written for a trusted catalog route (`catalog: true`) move; a
 * stamp for an organization's own override never does, and unstamped rows
 * follow the catalog already. `updated_at` is left alone: it orders app
 * selection, and nobody edited the profile.
 */
export async function restampCatalogOAuthAppRoutes(params: {
  organizationId: string;
  connectorKey: string;
  catalogMethods: OAuthCredentialRoute[];
}, db: DbClient): Promise<number> {
  const current = new Set(params.catalogMethods.map((method) => oauthCredentialRouteKey(method)));
  const byProvider = new Map<string, OAuthCredentialRoute>();
  for (const method of params.catalogMethods) {
    const provider = method.provider.trim().toLowerCase();
    if (!byProvider.has(provider)) byProvider.set(provider, method);
  }
  const rows = (await db`
    SELECT id, metadata FROM auth_profiles
    WHERE organization_id = ${params.organizationId}
      AND connector_key = ${params.connectorKey}
      AND profile_kind = 'oauth_app'
      AND metadata ? ${OAUTH_APP_ROUTE_METADATA_KEY}::text
    FOR UPDATE
  `) as unknown as Array<{ id: number; metadata: Record<string, unknown> }>;
  let moved = 0;
  for (const row of rows) {
    const stamp = readOAuthAppRouteStamp(row.metadata);
    if (!stamp?.catalog || current.has(stamp.route)) continue;
    const provider = parseOAuthRouteKey(stamp.route)?.provider;
    const next = provider ? byProvider.get(provider) : undefined;
    if (!next) continue;
    await db`
      UPDATE auth_profiles
      SET metadata = ${db.json(withOAuthAppRouteStamp(row.metadata, { ...stamp, route: oauthCredentialRouteKey(next) }) as never)}
      WHERE id = ${row.id}
    `;
    moved += 1;
  }
  return moved;
}

// `auth-credential-secrets` imports `normalizeAuthValues` from this module and
// this module imports the persist helpers back. The cycle is safe (both sides
// only call across at runtime, never during module init) and keeps the
// credential-at-rest policy in one file instead of splitting it.
export function normalizeAuthValues(raw: unknown): Record<string, string> {
  if (typeof raw === 'string') {
    try {
      return normalizeAuthValues(JSON.parse(raw));
    } catch {
      return {};
    }
  }

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};

  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    normalized[key] = trimmed;
  }

  return normalized;
}

function normalizeAuthData(
  profileKind: AuthProfileKind,
  raw: unknown
): Record<string, unknown> {
  if (profileKind === 'env' || profileKind === 'oauth_app') {
    return normalizeAuthValues(raw);
  }

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }

  return raw as Record<string, unknown>;
}

type BrowserCookie = {
  name?: string;
  expires?: number;
};

function scoreAuthCookie(cookie: BrowserCookie, connectorKey?: string | null): number {
  const name = cookie.name?.toLowerCase() ?? '';
  if (!name) return Number.NEGATIVE_INFINITY;

  if (connectorKey === 'linkedin' && name === 'li_at') return 1_000;
  if (connectorKey === 'x' && name === 'auth_token') return 1_000;

  if (/^(lang|li_theme|timezone|theme|locale|tz|visitor_id|guest_id)$/.test(name)) {
    return Number.NEGATIVE_INFINITY;
  }

  let score = 0;
  if (/(auth|token|session|sess|sid|jwt)/.test(name)) score += 100;
  if (/_at$/.test(name)) score += 80;
  if ((cookie.expires ?? 0) > 0) score += 5;
  return score;
}

function findLikelyBrowserAuthCookie(
  authData: Record<string, unknown> | null | undefined,
  connectorKey?: string | null
): BrowserCookie | null {
  const cookies = Array.isArray(authData?.cookies) ? (authData.cookies as BrowserCookie[]) : [];
  const sorted = [...cookies].sort(
    (a, b) => scoreAuthCookie(b, connectorKey) - scoreAuthCookie(a, connectorKey)
  );
  const best = sorted[0];
  return best && scoreAuthCookie(best, connectorKey) > 0 ? best : null;
}

export function summarizeBrowserSessionAuthData(
  authData: Record<string, unknown> | null | undefined,
  connectorKey?: string | null
): BrowserSessionSummary {
  const cookies = Array.isArray(authData?.cookies) ? authData.cookies : [];
  const authCookie = findLikelyBrowserAuthCookie(authData, connectorKey);
  const expiresAt =
    authCookie && typeof authCookie.expires === 'number' && authCookie.expires > 0
      ? new Date(authCookie.expires * 1000).toISOString()
      : null;

  return {
    auth_mode: authData?.mode === 'live' ? 'live' : cookies.length > 0 ? 'cookies' : 'empty',
    cookie_count: cookies.length,
    captured_at: typeof authData?.captured_at === 'string' ? authData.captured_at : null,
    auth_cookie_name: typeof authCookie?.name === 'string' ? authCookie.name : null,
    expires_at: expiresAt,
    is_expired: expiresAt ? new Date(expiresAt).getTime() < Date.now() : false,
  };
}

export async function getBrowserSessionReadiness(
  authData: Record<string, unknown> | null | undefined,
  connectorKey?: string | null
): Promise<BrowserSessionReadiness> {
  const summary = summarizeBrowserSessionAuthData(authData, connectorKey);
  return {
    ...summary,
    usable: browserSessionIsUsable(authData, connectorKey),
  };
}

export function browserSessionIsUsable(
  authData: Record<string, unknown> | null | undefined,
  connectorKey?: string | null
): boolean {
  const summary = summarizeBrowserSessionAuthData(authData, connectorKey);
  return summary.auth_mode === 'live'
    ? typeof authData?.account_id === 'string' && !!authData.account_id && typeof authData?.verified_at === 'string' && Number.isFinite(Date.parse(authData.verified_at))
    : summary.cookie_count > 0 && !!summary.auth_cookie_name && !summary.is_expired;
}

const MAX_AUTH_PROFILE_SLUG_LENGTH = 80;

function sanitizeProfileSlug(value: string): string {
  const slug = slugify(value);
  if (!slug) {
    throw new Error('Auth profile slug must contain at least one letter or number');
  }
  if (slug.length > MAX_AUTH_PROFILE_SLUG_LENGTH) {
    throw new Error(`Auth profile slug must be at most ${MAX_AUTH_PROFILE_SLUG_LENGTH} characters`);
  }
  return slug;
}

/**
 * Slug for a name the platform composes itself (a connector key plus provider,
 * or a display name) rather than one a caller chose. Connector keys run to 200
 * characters, so an over-long name keeps a readable prefix plus a hash of the
 * full name instead of failing the flow; the same input always derives the
 * same slug.
 */
export function deriveAuthProfileSlug(value: string): string {
  const slug = slugify(value);
  if (slug.length <= MAX_AUTH_PROFILE_SLUG_LENGTH) return sanitizeProfileSlug(slug);
  // codeql[js/insufficient-password-hash]: hashes a public slug (connector key + provider name) only to shorten it; no secret is involved.
  const hash = createHash('sha256').update(slug).digest('hex').slice(0, 8);
  return `${slugify(slug.slice(0, MAX_AUTH_PROFILE_SLUG_LENGTH - hash.length - 1))}-${hash}`;
}

/** An explicit slug is validated as given; a missing one is derived from the fallback name. */
export function normalizeAuthProfileSlug(value?: string | null, fallback?: string | null): string {
  const explicit = value?.trim();
  return explicit ? sanitizeProfileSlug(explicit) : deriveAuthProfileSlug(fallback?.trim() ?? '');
}

export async function ensureUniqueAuthProfileSlug(params: {
  organizationId: string;
  slug: string;
  excludeId?: number | null;
}, db: DbClient = getDb()): Promise<string> {
  const sql = db;
  const baseSlug = sanitizeProfileSlug(params.slug);
  let candidate = baseSlug;
  let suffix = 2;

  for (;;) {
    const rows = await sql`
      SELECT id
      FROM auth_profiles
      WHERE organization_id = ${params.organizationId}
        AND slug = ${candidate}
        AND (${params.excludeId ?? null}::bigint IS NULL OR id <> ${params.excludeId ?? null}::bigint)
      LIMIT 1
    `;

    if (rows.length === 0) {
      return candidate;
    }

    const suffixText = `-${suffix}`;
    candidate = `${slugify(baseSlug.slice(0, MAX_AUTH_PROFILE_SLUG_LENGTH - suffixText.length))}${suffixText}`;
    suffix += 1;
  }
}

const AUTH_PROFILE_COLUMNS = `
  id, organization_id, slug, display_name, connector_key,
  profile_kind, status, auth_data, metadata, account_id, provider,
  created_by, created_at, updated_at,
  device_worker_id, browser_kind,
  is_default_for_connector
` as const;

export async function listAuthProfiles(params: {
  organizationId: string;
  connectorKey?: string | null;
  profileKind?: AuthProfileKind | null;
  provider?: string | null;
}): Promise<AuthProfileRow[]> {
  const sql = getDb();

  // oauth_app profiles are provider-scoped — include them when filtering by connector_key
  // if the connector has an OAuth provider.
  // browser_session profiles are device-scoped resources; their connector_key is
  // optional, so they always show up regardless of the connector filter.
  const rows = await sql`
    SELECT ${sql.unsafe(AUTH_PROFILE_COLUMNS)}
    FROM auth_profiles
    WHERE organization_id = ${params.organizationId}
      AND (${params.profileKind ?? null}::text IS NULL OR profile_kind = ${params.profileKind ?? null})
      AND (${params.provider ?? null}::text IS NULL OR lower(provider) = lower(${params.provider ?? null}))
      AND (
        ${params.connectorKey ?? null}::text IS NULL
        OR connector_key = ${params.connectorKey ?? null}
        OR profile_kind = 'browser_session'
        OR (profile_kind = 'oauth_app' AND ${params.provider ?? null}::text IS NOT NULL AND lower(provider) = lower(${params.provider ?? null}))
      )
    ORDER BY connector_key ASC NULLS LAST, profile_kind ASC, display_name ASC, slug ASC
  `;

  return rows as unknown as AuthProfileRow[];
}

export async function getAuthProfileBySlug(
  organizationId: string,
  slug: string
, transaction?: DbClient): Promise<AuthProfileRow | null> {
  const sql = transaction ?? getDb();
  const rows = await sql`
    SELECT ${sql.unsafe(AUTH_PROFILE_COLUMNS)}
    FROM auth_profiles
    WHERE organization_id = ${organizationId}
      AND slug = ${slug}
    LIMIT 1
  `;

  return rows.length > 0 ? (rows[0] as AuthProfileRow) : null;
}

export async function getAuthProfileById(
  organizationId: string,
  id: number | null | undefined
): Promise<AuthProfileRow | null> {
  if (!id || !Number.isFinite(id)) return null;

  const sql = getDb();
  const rows = await sql`
    SELECT ${sql.unsafe(AUTH_PROFILE_COLUMNS)}
    FROM auth_profiles
    WHERE organization_id = ${organizationId}
      AND id = ${id}
    LIMIT 1
  `;

  return rows.length > 0 ? (rows[0] as AuthProfileRow) : null;
}

export async function createAuthProfile(params: {
  organizationId: string;
  connectorKey: string | null;
  displayName: string;
  slug?: string | null;
  profileKind: AuthProfileKind;
  authData?: Record<string, unknown>;
  http?: HttpAuthBinding;
  accountId?: string | null;
  provider?: string | null;
  status?: AuthProfileStatus;
  createdBy?: string | null;
  deviceWorkerId?: string | null;
  browserKind?: BrowserKind | null;
  /** `oauth_app` only: the OAuth route these credentials are entered or provisioned for. */
  oauthAppRoute?: OAuthAppRouteInput;
}, db: DbClient = getDb()): Promise<AuthProfileRow> {
  if (params.profileKind === 'oauth_account' && params.accountId && db === getDb()) {
    return withTransaction(undefined, tx => createAuthProfile(params, tx));
  }
  const sql = db;
  const http = params.http ? validateHttpAuthBinding(params.http) : null;
  if (http && params.profileKind !== 'env') {
    throw new ToolUserError('HTTP delivery requires an env auth profile');
  }
  if (http) assertHttpBoundFields(http, params.authData);
  if (params.oauthAppRoute && params.profileKind !== 'oauth_app') {
    throw new Error('Only an oauth_app profile is bound to an OAuth route');
  }
  const routeStamp = params.oauthAppRoute
    ? await oauthAppRouteStamp(params.connectorKey, params.oauthAppRoute, params.authData)
    : null;
  const normalizedProvider = params.provider ? params.provider.toLowerCase() : null;
  let createdBy = params.createdBy ?? null;
  if (params.profileKind === 'oauth_account' && params.accountId) {
    // Internal importers may omit the creator. Derive it from the stored grant,
    // never from a caller-supplied provider identity or email address.
    if (params.createdBy === undefined) {
      const [account] = await sql`SELECT "userId" FROM account WHERE id = ${params.accountId}`;
      createdBy = account?.userId ?? null;
    }
    await assertOAuthAccountGrant(sql, { account_id: params.accountId, created_by: createdBy, provider: normalizedProvider });
  }

  // ensureUniqueAuthProfileSlug is a non-locking SELECT loop: two concurrent
  // creates can resolve the SAME free slug and race auth_profiles_org_slug_unique.
  // ON CONFLICT (organization_id, slug) DO NOTHING makes the slug-race loser a
  // no-op (returns no row) WITHOUT aborting an enclosing transaction — a caller
  // (interactive-connection-setup) passes a `tx`, where a raw 23505 would poison
  // it (25P02). On a no-op we re-resolve to the next free suffix and retry.
  for (let attempt = 0; ; attempt++) {
    const slug = await ensureUniqueAuthProfileSlug({
      organizationId: params.organizationId,
      slug: normalizeAuthProfileSlug(params.slug, params.displayName),
    }, db);

    let rows: unknown[];
    try {
      rows = await sql`
        INSERT INTO auth_profiles (
          organization_id,
          slug,
          display_name,
          connector_key,
          profile_kind,
          status,
          auth_data,
          metadata,
          account_id,
          provider,
          created_by,
          device_worker_id,
          browser_kind
        ) VALUES (
          ${params.organizationId},
          ${slug},
          ${params.displayName},
          ${params.connectorKey ?? null},
          ${params.profileKind},
          ${params.status ?? 'active'},
          ${sql.json(
            params.profileKind === 'env'
              ? {}
              : normalizeAuthData(params.profileKind, params.authData ?? {})
          )},
          ${sql.json(routeStamp ? withOAuthAppRouteStamp({}, routeStamp) : http ? { http } : {})},
          ${params.accountId ?? null},
          ${normalizedProvider},
          ${createdBy},
          ${params.deviceWorkerId ?? null},
          ${params.browserKind ?? null}
        )
        ON CONFLICT (organization_id, slug) DO NOTHING
        RETURNING ${sql.unsafe(AUTH_PROFILE_COLUMNS)}
      `;
    } catch (err) {
      // Partial unique index `auth_profiles_pending_oauth_account_unique`
      // enforces one pending oauth_account row per (org, connector_key,
      // provider, created_by). Translate a raw 23505 into a structured error
      // carrying the existing row so callers can recover (idempotent reuse)
      // or surface a clean message instead of leaking the constraint name.
      if (isUniqueViolation(err, 'auth_profiles_pending_oauth_account_unique')) {
        if (
          params.profileKind === 'oauth_account' &&
          params.connectorKey !== null &&
          normalizedProvider !== null
        ) {
          const existing = await findPendingAuthProfile({
            organizationId: params.organizationId,
            connectorKey: params.connectorKey,
            profileKind: 'oauth_account',
            provider: normalizedProvider,
            createdBy: params.createdBy ?? null,
          });
          if (existing) throw new PendingAuthConflictError(existing);
        }
      }
      throw err;
    }

    if (rows.length === 0) {
      // Slug-race loser (ON CONFLICT DO NOTHING). Re-resolve to the next free
      // suffix and retry; each retry re-scans, so N attempts cover N concurrent
      // creators of the same base slug.
      if (attempt < 8) continue;
      throw new ToolUserError(
        'Could not allocate a unique auth profile slug under concurrent load; retry.',
        409
      );
    }

    const created = rows[0] as AuthProfileRow;

    // `env` credentials are inserted empty above (the secret name is namespaced
    // by profile id, which only exists after the INSERT), then written as
    // `secret://` refs here — so a raw credential never touches the column.
    // When the caller passed a transaction (`db !== getDb()`), secrets must
    // use that same handle so a rollback discards both. Otherwise omit `db`
    // and let persistAuthCredentials open its own transaction for the
    // put+update pair (a bare pool connection cannot hold FOR UPDATE).
    if (params.profileKind === 'env') {
      const values = normalizeAuthValues(params.authData ?? {});
      if (Object.keys(values).length > 0) {
        try {
          created.auth_data = await persistAuthCredentials({
            organizationId: params.organizationId,
            authProfileId: created.id,
            credentials: values,
            ...(db !== getDb() ? { db } : {}),
          });
        } catch (err) {
          // Default (non-transactional) path: the INSERT above already
          // committed, so a persist failure would strand an `env` profile with
          // empty auth_data (no compensating rollback). Delete the orphan row
          // before rethrowing. Transactional callers pass their own `db`; their
          // tx rolls back the INSERT (and is already aborted), so skip the
          // compensating delete for them.
          if (db === getDb()) {
            await sql`
              DELETE FROM auth_profiles
              WHERE id = ${created.id}
                AND organization_id = ${params.organizationId}
            `;
          }
          throw err;
        }
      }
    }

    return created;
  }
}

/**
 * Find the existing pending_auth profile that the partial unique index would
 * collide with. For `oauth_account`, that's keyed per-user; pass `createdBy`
 * so the lookup matches the index. Returns null when no pending row exists.
 */
export async function findPendingAuthProfile(params: {
  organizationId: string;
  connectorKey: string;
  profileKind: AuthProfileKind;
  provider: string;
  createdBy?: string | null;
}): Promise<AuthProfileRow | null> {
  const sql = getDb();
  const restrictByUser = params.profileKind === 'oauth_account';
  const rows = await sql`
    SELECT ${sql.unsafe(AUTH_PROFILE_COLUMNS)}
    FROM auth_profiles
    WHERE organization_id = ${params.organizationId}
      AND connector_key = ${params.connectorKey}
      AND profile_kind = ${params.profileKind}
      AND provider = ${params.provider.toLowerCase()}
      AND status = 'pending_auth'
      ${restrictByUser ? sql`AND created_by IS NOT DISTINCT FROM ${params.createdBy ?? null}` : sql``}
    LIMIT 1
  `;
  return rows.length > 0 ? (rows[0] as AuthProfileRow) : null;
}

export async function updateAuthProfile(params: {
  organizationId: string;
  slug: string;
  displayName?: string;
  nextSlug?: string | null;
  authData?: Record<string, unknown>;
  status?: AuthProfileStatus;
  accountId?: string | null;
  provider?: string | null;
  /**
   * `oauth_app` only, and required with `authData` there: the OAuth route the
   * new credentials are entered or provisioned for. Edits without credentials
   * keep the profile's route.
   */
  oauthAppRoute?: OAuthAppRouteInput;
}, transaction?: DbClient): Promise<AuthProfileRow | null> {
  if (!transaction && (params.accountId !== undefined || params.provider !== undefined)) {
    return withTransaction(undefined, tx => updateAuthProfile(params, tx));
  }
  const existing = await getAuthProfileBySlug(params.organizationId, params.slug, transaction);
  if (!existing) return null;

  const sql = transaction ?? getDb();
  if (params.oauthAppRoute && (existing.profile_kind !== 'oauth_app' || params.authData === undefined)) {
    throw new Error('An OAuth route is stamped only with the oauth_app credentials entered for it');
  }
  if (existing.profile_kind === 'oauth_app' && params.authData !== undefined && !params.oauthAppRoute) {
    throw new Error('Replacing OAuth app credentials must name the OAuth route they are entered for');
  }
  if (existing.profile_kind === 'oauth_account' && (params.accountId !== undefined || params.provider !== undefined)) {
    await assertOAuthAccountGrant(sql, {
      created_by: existing.created_by,
      provider: params.provider ?? existing.provider,
      account_id: params.accountId ?? existing.account_id,
    });
  }
  const nextSlug =
    params.nextSlug && params.nextSlug.trim().length > 0
      ? await ensureUniqueAuthProfileSlug({
          organizationId: params.organizationId,
          slug: normalizeAuthProfileSlug(params.nextSlug, existing.slug),
          excludeId: existing.id,
        }, sql)
      : existing.slug;

  // `env` profiles: a no-credential update (rename, status) leaves authData
  // undefined and keeps existing refs as-is. An explicit authData rewrite
  // always encrypts caller-supplied values (never trusts secret:// strings).
  if (
    existing.profile_kind === 'env' &&
    params.authData !== undefined
  ) {
    const http = readHttpAuthBinding(existing.metadata);
    if (http) assertHttpBoundFields(http, params.authData);
    await persistAuthCredentials({
      organizationId: params.organizationId,
      authProfileId: existing.id,
      credentials: normalizeAuthData(existing.profile_kind, params.authData),
      ...(transaction ? { db: transaction } : {}),
    });
  }

  const nextAuthData =
    existing.profile_kind === 'env'
      ? undefined // already written above (or left unchanged)
      : params.authData === undefined
        ? normalizeAuthData(existing.profile_kind, existing.auth_data)
        : normalizeAuthData(existing.profile_kind, params.authData);

  const nextMetadata = params.oauthAppRoute
    ? withOAuthAppRouteStamp(
        existing.metadata,
        await oauthAppRouteStamp(existing.connector_key, params.oauthAppRoute, params.authData)
      )
    : undefined;

  const rows = await sql`
    UPDATE auth_profiles
    SET slug = ${nextSlug},
        display_name = COALESCE(${params.displayName ?? null}, display_name),
        ${
          nextAuthData !== undefined
            ? sql`auth_data = ${sql.json(nextAuthData)},`
            : sql``
        }
        ${nextMetadata !== undefined ? sql`metadata = ${sql.json(nextMetadata)},` : sql``}
        status = COALESCE(${params.status ?? null}, status),
        account_id = COALESCE(${params.accountId ?? null}, account_id),
        provider = COALESCE(${params.provider ?? null}, provider),
        updated_at = NOW()
    WHERE organization_id = ${params.organizationId}
      AND id = ${existing.id}
    RETURNING ${sql.unsafe(AUTH_PROFILE_COLUMNS)}
  `;

  return rows.length > 0 ? (rows[0] as AuthProfileRow) : null;
}

export async function deleteAuthProfile(
  organizationId: string,
  slug: string
, transaction?: DbClient): Promise<AuthProfileRow | null> {
  // Profile row + its encrypted credential rows must leave together. Env
  // profiles write `agent_secrets` under `auth-profile/<id>/…`; leaving those
  // behind after a delete keeps decryptable bearer credentials (DSNs, API
  // keys) until manual GC. Both deletes run in one transaction so a partial
  // failure cannot orphan secrets or leave a profile without credentials.
  return await withTransaction(transaction, async (tx) => {
    const rows = await tx`
      DELETE FROM auth_profiles
      WHERE organization_id = ${organizationId}
        AND slug = ${slug}
      RETURNING ${tx.unsafe(AUTH_PROFILE_COLUMNS)}
    `;
    if (rows.length === 0) return null;
    const deleted = rows[0] as AuthProfileRow;
    // Numeric id → safe as a LIKE prefix; no caller-controlled wildcards.
    await tx`
      DELETE FROM agent_secrets
      WHERE organization_id = ${organizationId}
        AND name LIKE ${`auth-profile/${deleted.id}/%`}
    `;
    if (deleted.account_id) await clearUnusedConnectorTokens(tx, organizationId, deleted.account_id);
    return deleted;
  });
}

/**
 * Drop a connector sign-in's tokens once no profile uses it.
 *
 * The row stays. A live connection still pointing at it is what makes the
 * connect callback refuse a link issued before the removal, and deleting the
 * row would null that pointer. An `account` row without the
 * `lobu-connector:<organization>:` prefix may be how a person signs in to
 * Lobu, so it is never touched.
 */
async function clearUnusedConnectorTokens(
  tx: DbClient,
  organizationId: string,
  accountId: string
): Promise<void> {
  // Lock first, look second: a refresh in progress commits its new tokens
  // before this returns, and of two profiles removed together the later one
  // sees the other gone. Accounts lock last here, as in every other writer.
  await tx`SELECT id FROM account WHERE id = ${accountId} FOR UPDATE`;
  await tx`
    UPDATE account
    SET "accessToken" = NULL, "refreshToken" = NULL, "idToken" = NULL,
        "accessTokenExpiresAt" = NULL, "refreshTokenExpiresAt" = NULL, "updatedAt" = NOW()
    WHERE id = ${accountId}
      AND starts_with("accountId", ${`lobu-connector:${organizationId}:`})
      AND NOT EXISTS (SELECT 1 FROM auth_profiles WHERE account_id = ${accountId})
  `;
}

export async function getPrimaryAuthProfileForKind(params: {
  organizationId: string;
  connectorKey: string;
  deviceWorkerId?: string | null;
  createdBy?: string | null;
} & (
  /** `route` is the connector's own OAuth route; another connector's app must share it. */
  | { profileKind: 'oauth_app'; route: OAuthCredentialRoute }
  | { profileKind: Exclude<AuthProfileKind, 'oauth_app'>; provider?: string | null }
)): Promise<AuthProfileRow | null> {
  const sql = getDb();

  if (params.profileKind === 'oauth_app') {
    // Admins pin a default via is_default_for_connector; that's the strongest
    // preference. After that, prefer a profile bound to this specific
    // connector_key over a provider-only match, then fall back to recency.
    // A provider match is only a candidate: it must serve the same route.
    const rows = await sql`
      SELECT ${sql.unsafe(AUTH_PROFILE_COLUMNS)}
      FROM auth_profiles
      WHERE organization_id = ${params.organizationId}
        AND profile_kind = 'oauth_app'
        AND status = 'active'
        AND (
          connector_key = ${params.connectorKey}
          OR lower(provider) = lower(${params.route.provider})
        )
      ORDER BY
        CASE WHEN is_default_for_connector AND connector_key = ${params.connectorKey} THEN 0 ELSE 1 END,
        CASE WHEN connector_key = ${params.connectorKey} THEN 0 ELSE 1 END,
        updated_at DESC,
        id DESC
    `;

    for (const row of rows as unknown as AuthProfileRow[]) {
      if (await oauthAppServesRoute({ organizationId: params.organizationId, route: params.route, appProfile: row }, sql)) {
        return row;
      }
    }
    return null;
  }

  // Cookie-backed sessions can be shared by connectors on the same device.
  // Preserve the stored device scope when resolving an existing profile.
  if (params.profileKind === 'browser_session') {
    const deviceWorkerId = params.deviceWorkerId ?? null;
    const rows = await sql`
      SELECT ${sql.unsafe(AUTH_PROFILE_COLUMNS)}
      FROM auth_profiles
      WHERE organization_id = ${params.organizationId}
        AND profile_kind = 'browser_session'
        AND auth_data->>'mode' IS DISTINCT FROM 'live'
        AND status = 'active'
        AND (
          ${deviceWorkerId}::uuid IS NULL
          OR device_worker_id = ${deviceWorkerId}::uuid
          OR device_worker_id IS NULL
        )
      ORDER BY
        CASE WHEN device_worker_id = ${deviceWorkerId}::uuid THEN 0 ELSE 1 END,
        CASE WHEN connector_key = ${params.connectorKey} THEN 0 ELSE 1 END,
        updated_at DESC,
        id DESC
      LIMIT 1
    `;

    return rows.length > 0 ? (rows[0] as AuthProfileRow) : null;
  }

  const rows = await sql`
    SELECT ${sql.unsafe(AUTH_PROFILE_COLUMNS)}
    FROM auth_profiles
    WHERE organization_id = ${params.organizationId}
      AND profile_kind = ${params.profileKind}
      AND connector_key = ${params.connectorKey}
      AND status = 'active'
      ${
        params.profileKind === 'oauth_account' && params.createdBy !== undefined
          ? sql`AND created_by IS NOT DISTINCT FROM ${params.createdBy ?? null}`
          : sql``
      }
    ORDER BY updated_at DESC, id DESC
    LIMIT 1
  `;

  return rows.length > 0 ? (rows[0] as AuthProfileRow) : null;
}

/**
 * Atomically transition an oauth_app profile to a "broken" status (revoked or
 * error) while also flipping every connection that minted tokens against it
 * to pending_auth and clearing the connector default flag if set. Running
 * these three statements in one transaction prevents the window where a
 * connection still references a revoked profile, and is the only safe
 * substitute for the missing FK-level cascade.
 */
export async function revokeOAuthAppProfileAtomic(params: {
  organizationId: string;
  profileId: number;
  nextStatus: 'revoked' | 'error';
}, transaction?: DbClient): Promise<AuthProfileRow | null> {
  return withTransaction(transaction, async (tx) => {
    const profileRows = await tx`
      UPDATE auth_profiles
      SET status = ${params.nextStatus},
          is_default_for_connector = false,
          updated_at = NOW()
      WHERE organization_id = ${params.organizationId}
        AND id = ${params.profileId}
        AND profile_kind = 'oauth_app'
      RETURNING ${tx.unsafe(AUTH_PROFILE_COLUMNS)}
    `;

    if (profileRows.length === 0) return null;

    await tx`
      UPDATE connections
      SET status = 'pending_auth',
          updated_at = NOW()
      WHERE organization_id = ${params.organizationId}
        AND app_auth_profile_id = ${params.profileId}
        AND deleted_at IS NULL
        AND status <> 'paused'
    `;

    return profileRows[0] as AuthProfileRow;
  }) as Promise<AuthProfileRow | null>;
}

/**
 * Pin one oauth_app profile as the org default for its connector_key. Clears
 * the flag on any sibling profile for the same (org, connector_key) first so
 * the partial unique index never trips.
 *
 * Pass `slug: null` to clear the default for the connector entirely (no
 * profile pinned). Returns the row that ended up flagged, or null on clear.
 */
export async function setDefaultAuthProfileForConnector(params: {
  organizationId: string;
  connectorKey: string;
  slug: string | null;
}, transaction?: DbClient): Promise<AuthProfileRow | null> {

  return withTransaction(transaction, async (tx) => {
    await tx`
      UPDATE auth_profiles
      SET is_default_for_connector = false,
          updated_at = NOW()
      WHERE organization_id = ${params.organizationId}
        AND connector_key = ${params.connectorKey}
        AND profile_kind = 'oauth_app'
        AND is_default_for_connector
    `;

    if (params.slug === null) return null;

    const rows = await tx`
      UPDATE auth_profiles
      SET is_default_for_connector = true,
          updated_at = NOW()
      WHERE organization_id = ${params.organizationId}
        AND slug = ${params.slug}
        AND profile_kind = 'oauth_app'
        AND connector_key = ${params.connectorKey}
        AND status = 'active'
      RETURNING ${tx.unsafe(AUTH_PROFILE_COLUMNS)}
    `;

    return rows.length > 0 ? (rows[0] as AuthProfileRow) : null;
  }) as Promise<AuthProfileRow | null>;
}

export async function resolveAuthProfileSlugToId(params: {
  organizationId: string;
  slug?: string | null;
  expectedKind?: AuthProfileKind | null;
  connectorKey?: string | null;
}): Promise<AuthProfileRow | null> {
  if (!params.slug || params.slug.trim().length === 0) return null;
  const profile = await getAuthProfileBySlug(params.organizationId, params.slug.trim());
  if (!profile) return null;
  if (params.expectedKind && profile.profile_kind !== params.expectedKind) return null;
  // oauth_app profiles are provider-scoped, and browser_session profiles are
  // device-scoped; both opt out of the per-connector slug check.
  if (
    params.connectorKey &&
    profile.profile_kind !== 'oauth_app' &&
    (profile.profile_kind !== 'browser_session' || profile.auth_data?.mode === 'live') &&
    profile.connector_key !== params.connectorKey
  )
    return null;
  return profile;
}
