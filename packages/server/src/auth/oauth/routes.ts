/**
 * OAuth 2.1 Routes
 *
 * HTTP endpoints for OAuth authorization server.
 * Implements RFC 8414 (AS Metadata), RFC 9728 (Protected Resource Metadata),
 * RFC 7591 (Dynamic Client Registration), and OAuth 2.1 core endpoints.
 */

import { isAPIError } from 'better-auth/api';
import { Hono } from 'hono';
import { type DbClient, getDb } from '../../db/client';
import logger from '../../utils/logger';
import type { Env } from '../../index';
import { getClientIP, getRateLimiter, RateLimitPresets } from '../../utils/rate-limiter';
import { resolveBaseUrl, safeOrigin, safeParseUrl } from '../base-url';
import { createAuth } from '../index';
import { requireWorkspaceAuth } from '../middleware';
import { findExistingPersonalOrg } from '../personal-org-provisioning';
import {
  createAuthorizationIntent,
  verifyAuthorizationIntent,
} from './authorization-intent';
import { buildAuthMd } from './auth-md';
import { OAuthProvider } from './provider';
import { canonicalizeMcpResource, publicMcpRequestUrl } from './resource-indicator';
import {
  AVAILABLE_SCOPES,
  canonicalizeOAuthScopeGrant,
  DEFAULT_SCOPES_STRING,
  DISCOVERY_SCOPES,
  filterRequestedScopes,
  filterScopeByRole,
  isOAuthScopeGrantWithinRequest,
  isTokenDerivedSession,
  narrowAuthorizationCodeScopes,
  NON_PUBLIC_OAUTH_SCOPES,
  normalizeOAuthScopeRequest,
  registrableScopesFor,
  stripNonPublicOAuthScopes,
} from './scopes';
import type { AuthorizationParams, OAuthClientMetadata, TokenRequestParams } from './types';
import {
  createOAuthError,
  deviceCodeCorrelationId,
  getOAuthRejection,
  isSupportedTokenEndpointAuthMethod,
  readBasicClientCredentials,
  type OAuthError,
  sanitizeClientAssetUrl,
  TOKEN_ENDPOINT_AUTH_METHODS,
  validateRedirectUri,
} from './utils';
import {
  canonicalizeGrantedOrganizationIds,
  type GrantedMemberWorkspace,
  isMultiWorkspaceGrantIssuanceEnabled,
  listLiveGrantedMemberWorkspaces,
  MAX_GRANTED_ORGANIZATIONS,
} from './workspace-grants';
import { getConfiguredPublicOrigin } from '../../utils/public-origin';
import { resolveSession } from '../resolve-session';
import { confinedWorkspaceOf, isExpiredSsoSession, ssoWorkspaceOfSession } from '../sso/access';
import { recordOAuthClient, recordOAuthConsentDecision } from '../span-attributes';
import { getWorkspaceRole } from '../../utils/organization-access';
import { organizationLiveSql } from '../../workspace/deletion-state';
import { isManagedAuthLenderSlug } from '../../workspace/managed-auth-discovery';
import { routeFailure } from '../../diagnostics';
import { ToolUserError } from '../../utils/errors';

const oauthRoutes = new Hono<{ Bindings: Env }>();
const DEVICE_CODE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const INVALID_DEVICE_CODE_MESSAGE = 'Invalid or expired user code';

function getAuthorizationIntentSecret(env: Env): string | null {
  const secret = env.JWT_SECRET || env.BETTER_AUTH_SECRET;
  return typeof secret === 'string' && secret.length > 0 ? secret : null;
}

/** Read a JSON object body. Throws on any other JSON value, as it does on malformed JSON. */
async function readJsonObject<T extends object>(req: { json: () => Promise<unknown> }): Promise<T> {
  const parsed = await req.json();
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new TypeError('Expected a JSON object');
  }
  return parsed as T;
}

/**
 * Parse a request body that may be application/x-www-form-urlencoded or JSON.
 * Returns the parsed key-value pairs, or an error response.
 */
async function parseRequestBody(c: {
  req: {
    header: (name: string) => string | undefined;
    parseBody: () => Promise<Record<string, unknown>>;
    json: () => Promise<unknown>;
  };
}): Promise<Record<string, unknown> | Response> {
  const contentType = c.req.header('content-type') || '';
  if (contentType.includes('application/x-www-form-urlencoded')) {
    return (await c.req.parseBody()) as Record<string, unknown>;
  }
  try {
    return await readJsonObject<Record<string, unknown>>(c.req);
  } catch {
    return new Response(
      JSON.stringify(createOAuthError('invalid_request', 'Invalid request body')),
      {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }
    );
  }
}


const MAX_TOKEN_REQUEST_BYTES = 32 * 1024;
const MAX_TOKEN_AUTHORIZATION_BYTES = 8 * 1024;
const TOKEN_PARAMETER_LIMITS = new Map<string, number>([
  ['grant_type', 256],
  ['client_id', 1024],
  ['client_secret', 4096],
  ['code', 4096],
  ['code_verifier', 128],
  ['refresh_token', 4096],
  ['device_code', 4096],
  ['redirect_uri', 8192],
  ['resource', 8192],
  ['scope', 8192],
]);

function invalidTokenRequest(message: string, status: 400 | 413 = 400): Response {
  return new Response(JSON.stringify(createOAuthError('invalid_request', message)), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Pragma: 'no-cache' },
  });
}

/**
 * Bound the original stream before any JSON/form decoding or credential work.
 * Content-Length is only an early rejection hint: chunked and understated
 * requests must pass the same byte count. Do not clone/tee an unbounded body.
 */
async function parseTokenRequestBody(request: Request): Promise<Record<string, unknown> | Response> {
  if (Number(request.headers.get('content-length')) > MAX_TOKEN_REQUEST_BYTES) {
    void request.body?.cancel().catch(() => {});
    return invalidTokenRequest('Token request body is too large', 413);
  }

  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_TOKEN_REQUEST_BYTES) {
          // Cancellation is best-effort; an underlying source must not delay
          // the error response while it finishes shutting down.
          void reader.cancel().catch(() => {});
          return invalidTokenRequest('Token request body is too large', 413);
        }
        chunks.push(value);
      }
    }
  } catch {
    return invalidTokenRequest('Invalid request body');
  } finally {
    reader?.releaseLock();
  }

  const text = Buffer.concat(chunks, size).toString('utf8');
  const contentType = request.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  let parsed: unknown;
  if (contentType === 'application/x-www-form-urlencoded') {
    const params: Record<string, string> = Object.create(null);
    for (const [name, value] of new URLSearchParams(text)) {
      if (Object.prototype.hasOwnProperty.call(params, name)) {
        return invalidTokenRequest('Token request parameters must not be repeated');
      }
      params[name] = value;
    }
    parsed = params;
  } else {
    // Retain JSON support (including callers without a content-type header).
    try {
      parsed = JSON.parse(text);
    } catch {
      return invalidTokenRequest('Invalid request body');
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return invalidTokenRequest('Token request body must be an object');
  }
  return parsed as Record<string, unknown>;
}

/**
 * One record per refused token request, naming the client and the branch that
 * refused it. Never log the credentials themselves. A device poll that is still
 * waiting is normal traffic, and `oauth.device.exchange_result` covers it.
 */
function logTokenRejection(
  c: { req: { header: (name: string) => string | undefined } },
  error: OAuthError,
  params?: TokenRequestParams
): void {
  if (error.error === 'authorization_pending') return;
  const rejection = getOAuthRejection(error);
  const resource = safeParseUrl(params?.resource);
  logger.info(
    {
      event: 'oauth.token.rejected',
      error: error.error,
      reason: rejection?.reason ?? null,
      grantType: params?.grant_type ?? null,
      clientId: params?.client_id ?? null,
      userId: rejection?.userId ?? null,
      // Only origin and path: a refused URL can carry credentials in spellings
      // the log scrubber does not recognise.
      resource:
        resource && /^https?:$/.test(resource.protocol)
          ? `${resource.origin}${resource.pathname}`.slice(0, 300)
          : null,
      userAgent: c.req.header('user-agent')?.slice(0, 200) ?? null,
    },
    'OAuth token request refused'
  );
}

function validateTokenRequestParameters(params: Record<string, unknown>): Response | null {
  for (const [name, value] of Object.entries(params)) {
    const maxBytes = TOKEN_PARAMETER_LIMITS.get(name);
    // Unknown JSON extensions were historically ignored. The raw body cap
    // bounds their cost while preserving extension compatibility.
    if (maxBytes === undefined) continue;
    if (typeof value !== 'string') {
      return invalidTokenRequest('Token request parameters must be strings');
    }
    if (Buffer.byteLength(value, 'utf8') > maxBytes) {
      return invalidTokenRequest('Token request parameter is too long');
    }
  }
  return null;
}

/**
 * Helper to get API base URL from a Hono-style context.
 * Delegates to the shared `resolveBaseUrl()` utility.
 *
 * Skips PUBLIC_GATEWAY_URL so OAuth discovery and endpoints always
 * reflect the domain that actually serves them (e.g. lobu.com), not a
 * downstream gateway domain that would need to proxy every /oauth/* request.
 */
function getBaseUrl(c: {
  env?: Env;
  req: { url: string; header?: (name: string) => string | undefined };
}): string {
  return resolveBaseUrl({
    header: c.req.header?.bind(c.req),
    url: c.req.url,
    skipEnvOverride: true,
  });
}

function isAllowedConsentOrigin(c: {
  env: Env;
  req: { url: string; header: (name: string) => string | undefined };
}): boolean {
  const allowedOrigins = new Set<string>([new URL(c.req.url).origin, getBaseUrl(c)]);

  const originHeader = safeOrigin(c.req.header('origin'));
  if (originHeader) {
    return allowedOrigins.has(originHeader);
  }

  const refererHeader = c.req.header('referer');
  if (refererHeader) {
    const refererOrigin = safeOrigin(refererHeader);
    return refererOrigin !== null && allowedOrigins.has(refererOrigin);
  }

  return false;
}

function getRequestedScopes(scope: string | undefined | null): string[] {
  return (scope || DEFAULT_SCOPES_STRING)
    .split(' ')
    .map((value) => value.trim())
    .filter(Boolean);
}

function hasMcpScopes(scope: string | undefined | null): boolean {
  return getRequestedScopes(scope).some((value) => value.startsWith('mcp:'));
}

function getOrgSlugFromResource(resource: string | undefined | null): string | null {
  const parsed = safeParseUrl(resource);
  if (!parsed) return null;
  const match = parsed.pathname.match(/^\/mcp\/([^/]+)$/);
  const slug = match?.[1]?.trim();
  return slug && slug.length > 0 ? slug : null;
}

function isBareMcpResource(resource: string | undefined | null): boolean {
  const parsed = safeParseUrl(resource);
  return parsed?.pathname === '/mcp';
}

type WorkspaceAccessMode = 'all_current' | 'selected';

async function resolveSubmittedWorkspaceGrant(params: {
  sql: DbClient;
  userId: string;
  organizationIds: unknown;
  workspaceAccess: unknown;
  multiWorkspaceGrantsEnabled: boolean;
}): Promise<
  | {
      grantedOrganizationIds: string[];
      liveGrantedWorkspaces: GrantedMemberWorkspace[];
    }
  | { error: ReturnType<typeof createOAuthError>; status: number }
> {
  if (params.workspaceAccess !== 'all_current' && params.workspaceAccess !== 'selected') {
    return {
      error: createOAuthError('invalid_request', 'A valid workspace access selection is required'),
      status: 400,
    };
  }
  if (
    !Array.isArray(params.organizationIds) ||
    !params.organizationIds.every((id): id is string => typeof id === 'string')
  ) {
    return {
      error: createOAuthError(
        'invalid_request',
        'organization_ids must be an array of workspace IDs'
      ),
      status: 400,
    };
  }

  const grantedOrganizationIds = canonicalizeGrantedOrganizationIds(params.organizationIds);
  if (
    grantedOrganizationIds.length === 0 ||
    grantedOrganizationIds.length > MAX_GRANTED_ORGANIZATIONS
  ) {
    return {
      error: createOAuthError('invalid_request', 'The workspace selection is empty or too large'),
      status: 400,
    };
  }
  if (grantedOrganizationIds.length > 1 && !params.multiWorkspaceGrantsEnabled) {
    return {
      error: createOAuthError(
        'invalid_request',
        'Multiple-workspace authorization is not enabled'
      ),
      status: 400,
    };
  }

  const workspaces = await listLiveGrantedMemberWorkspaces({
    sql: params.sql,
    userId: params.userId,
    grantedOrganizationIds,
  });
  if (workspaces.length !== grantedOrganizationIds.length) {
    return {
      // Unknown, ungranted, and removed memberships deliberately collapse to
      // one answer so consent cannot be used as an organization oracle.
      error: createOAuthError('access_denied', 'The workspace selection is no longer available'),
      status: 403,
    };
  }

  return {
    grantedOrganizationIds,
    liveGrantedWorkspaces: workspaces,
  };
}

type ResolvedMcpGrant = {
  organizationId: string | null;
  grantedOrganizationIds: string[];
  scope: string;
};

/**
 * Resolve the ordinary MCP grant once for both authorization-code and device
 * flows. Protocol handlers own only their request verification and completion;
 * workspace membership, explicit resource binding, role filtering, and the immutable
 * workspace snapshot stay identical here.
 */
async function resolveMcpGrant(params: {
  sql: DbClient;
  userId: string;
  resource: string | null | undefined;
  scope: string;
  organizationId: string | undefined;
  organizationIds: string[] | undefined;
  workspaceAccess: WorkspaceAccessMode | undefined;
  multiWorkspaceGrantsEnabled: boolean;
}): Promise<
  | { grant: ResolvedMcpGrant }
  | { error: ReturnType<typeof createOAuthError>; status: number }
> {
  const resourceOrgSlug = getOrgSlugFromResource(params.resource);
  let organizationId: string | null = null;
  let grantedOrganizationIds: string[];
  let grantRole: string | null;
  if (resourceOrgSlug) {
    const rows = await params.sql`
      SELECT o.id, o.visibility, m.role
      FROM organization o
      LEFT JOIN member m
        ON m."organizationId" = o.id AND m."userId" = ${params.userId}
      WHERE o.slug = ${resourceOrgSlug}
        AND ${params.sql.unsafe(organizationLiveSql('o'))}
      LIMIT 1
    `;
    if (rows.length === 0) {
      return {
        error: createOAuthError('invalid_request', `Organization '${resourceOrgSlug}' not found`),
        status: 400,
      };
    }
    const workspace = rows[0];
    grantRole = (workspace.role as string | null) ?? null;
    // A lender is not readable by non-members even while public: a client bound
    // to it would be working in the workspace that holds other people's grants.
    if (!grantRole && (workspace.visibility !== 'public' || isManagedAuthLenderSlug(resourceOrgSlug))) {
      return {
        error: createOAuthError('access_denied', 'Not a member of requested organization'),
        status: 403,
      };
    }
    organizationId = String(workspace.id);
    grantedOrganizationIds = [organizationId];
  } else {
    if (!isBareMcpResource(params.resource) || params.organizationId !== undefined) {
      return {
        error: createOAuthError(
          'invalid_request',
          'Bare MCP authorization requires workspace grants without organization_id'
        ),
        status: 400,
      };
    }
    const submittedGrant = await resolveSubmittedWorkspaceGrant({
      sql: params.sql,
      userId: params.userId,
      organizationIds: params.organizationIds,
      workspaceAccess: params.workspaceAccess,
      multiWorkspaceGrantsEnabled: params.multiWorkspaceGrantsEnabled,
    });
    if ('error' in submittedGrant) return submittedGrant;
    grantedOrganizationIds = submittedGrant.grantedOrganizationIds;
    grantRole = submittedGrant.liveGrantedWorkspaces.some(
      (workspace) => workspace.role === 'owner' || workspace.role === 'admin'
    ) ? 'admin' : 'member';
  }
  const filteredScope = filterScopeByRole(params.scope, grantRole);
  if (filteredScope === null) {
    return {
      error: createOAuthError(
        'invalid_scope',
        'Your role is not authorized for any of the requested scopes'
      ),
      status: 400,
    };
  }

  return {
    grant: {
      organizationId,
      grantedOrganizationIds,
      scope: filteredScope,
    },
  };
}

/**
 * Helper to get OAuth provider
 */
function getProvider(c: { env: Env; req: { url: string } }): OAuthProvider {
  const sql = getDb();
  const baseUrl = getBaseUrl(c);
  return new OAuthProvider(sql, baseUrl, isMultiWorkspaceGrantIssuanceEnabled(c.env));
}

// ============================================
// Metadata Endpoints
// ============================================

/**
 * OAuth discovery metadata must never be CDN-cached. Cloudflare's public-HTML
 * rule respects origin Cache-Control for `/.well-known/*`; without an explicit
 * no-store, a deploy that changes scopes_supported can stay invisible for
 * hours — third-party MCP clients (Slack) then request stale scopes, we grant
 * a subset, and the client reports "must accept all required permissions".
 */
function setOAuthDiscoveryNoCache(c: { header: (name: string, value: string) => void }) {
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
}

function getMetadataMcpResource(request: Request, resourcePath = 'mcp'): string | null {
  const publicRequestUrl = publicMcpRequestUrl(request);
  const publicOrigin = new URL(publicRequestUrl).origin;
  return canonicalizeMcpResource(`${publicOrigin}/${resourcePath}`, publicRequestUrl);
}

/**
 * GET /.well-known/oauth-protected-resource
 * RFC 9728 - OAuth Protected Resource Metadata
 *
 * MCP clients fetch this first to discover authorization servers.
 */
oauthRoutes.get('/.well-known/oauth-protected-resource/:path{.+}', (c) => {
  const provider = getProvider(c);
  const metadata = provider.getProtectedResourceMetadata();
  const resourcePath = c.req.param('path');
  const resource = getMetadataMcpResource(c.req.raw, resourcePath);
  setOAuthDiscoveryNoCache(c);
  if (!resource) return c.json({ error: 'Not Found' }, 404);
  metadata.resource = resource;
  // The protected resource and OAuth authorization server are intentionally
  // separate in Lobu Cloud: MCP is canonical on lobu.ai, while OAuth is issued
  // by app.lobu.ai. RFC 9728 permits this and clients discover the issuer from
  // authorization_servers. PUBLIC_GATEWAY_URL is the stable OAuth/web origin.
  const authorizationServer = getConfiguredPublicOrigin();
  if (authorizationServer) metadata.authorization_servers = [authorizationServer];
  return c.json(metadata);
});

oauthRoutes.get('/.well-known/oauth-protected-resource', (c) => {
  const provider = getProvider(c);
  const metadata = provider.getProtectedResourceMetadata();
  const resource = getMetadataMcpResource(c.req.raw);
  setOAuthDiscoveryNoCache(c);
  if (!resource) return c.json({ error: 'Not Found' }, 404);
  metadata.resource = resource;
  const authorizationServer = getConfiguredPublicOrigin();
  if (authorizationServer) metadata.authorization_servers = [authorizationServer];
  return c.json(metadata);
});

/**
 * GET /.well-known/openid-configuration
 * RFC 8414 - OAuth Authorization Server Metadata
 *
 * MCP clients fetch this to discover OAuth endpoints.
 */
oauthRoutes.get('/.well-known/openid-configuration', (c) => {
  const provider = getProvider(c);
  setOAuthDiscoveryNoCache(c);
  return c.json(provider.getAuthorizationServerMetadata());
});

// Also serve at /oauth-authorization-server for strict RFC 8414 compliance
oauthRoutes.get('/.well-known/oauth-authorization-server', (c) => {
  const provider = getProvider(c);
  setOAuthDiscoveryNoCache(c);
  return c.json(provider.getAuthorizationServerMetadata());
});

/**
 * GET /auth.md
 * The auth.md agent-registration walkthrough (https://auth.md style), as
 * Markdown. Discovered via the `agent_auth.auth_md` pointer in the AS metadata.
 * Generated from the deployment base URL so examples are correct for
 * self-hosted installs too.
 */
oauthRoutes.get('/auth.md', (c) => {
  return c.body(buildAuthMd(getBaseUrl(c)), 200, {
    'Content-Type': 'text/markdown; charset=utf-8',
    'Cache-Control': 'no-store',
  });
});

// ============================================
// Dynamic Client Registration (RFC 7591)
// ============================================

/**
 * POST /oauth/register
 * Dynamic Client Registration
 *
 * MCP clients register themselves to get client_id and client_secret.
 * Rate limited to prevent abuse.
 */
oauthRoutes.post('/oauth/register', async (c) => {
  const provider = getProvider(c);

  // Rate limit client registrations. DCR is an unauthenticated, abuse-prone
  // endpoint (each registration persists a scrypt'd secret row), so the limiter
  // is ON by default — opt out only with RATE_LIMIT_ENABLED='false'. The check
  // is pure in-memory and synchronous; if it somehow throws we fail CLOSED here.
  if (c.env.RATE_LIMIT_ENABLED !== 'false') {
    try {
      const rateLimiter = getRateLimiter();
      const clientIP = getClientIP(c.req.raw, c.var.peerRemoteAddress);
      const rateLimit = await rateLimiter.checkLimit(
        `rate:oauth:register:${clientIP}`,
        RateLimitPresets.OAUTH_REGISTER_PER_IP_HOUR
      );

      if (!rateLimit.allowed) {
        c.header('Retry-After', String(Math.max(1, rateLimit.resetInSeconds)));
        logger.info(
          {
            event: 'oauth.register.rate_limited',
            retryAfterSeconds: rateLimit.resetInSeconds,
            userAgent: c.req.header('user-agent')?.slice(0, 200) ?? null,
          },
          'OAuth client registration rate limited'
        );
        return c.json(createOAuthError('invalid_request', rateLimit.errorMessage), 429);
      }
    } catch (err) {
      throw routeFailure(c, c.json(createOAuthError('server_error', 'Registration temporarily unavailable'), 503), err,
        '[OAuth] Rate limit check failed');
    }
  }

  let metadata: OAuthClientMetadata;
  try {
    metadata = await readJsonObject(c.req);
  } catch {
    return c.json(createOAuthError('invalid_request', 'Invalid JSON body'), 400);
  }

  // RFC 7591 §3.2.2: refuse a client authentication method the token endpoint
  // does not implement, instead of storing a registration nothing can honour.
  if (
    metadata.token_endpoint_auth_method !== undefined &&
    !isSupportedTokenEndpointAuthMethod(metadata.token_endpoint_auth_method)
  ) {
    return c.json(
      createOAuthError(
        'invalid_client_metadata',
        `Unsupported token_endpoint_auth_method. Use one of: ${TOKEN_ENDPOINT_AUTH_METHODS.join(', ')}`
      ),
      400
    );
  }

  // Device flow clients don't require redirect_uris
  const hasDeviceGrant = metadata.grant_types?.includes(
    'urn:ietf:params:oauth:grant-type:device_code'
  );

  // Validate required fields (device flow clients can skip redirect_uris)
  if (!hasDeviceGrant && (!metadata.redirect_uris || metadata.redirect_uris.length === 0)) {
    return c.json(createOAuthError('invalid_request', 'redirect_uris is required'), 400);
  }

  // Default redirect_uris to empty array for device-only clients
  if (!metadata.redirect_uris) {
    metadata.redirect_uris = [];
  }

  // Ensure device_code grant type is in grant_types if registering for device flow
  if (hasDeviceGrant && metadata.grant_types) {
    if (!metadata.grant_types.includes('refresh_token')) {
      metadata.grant_types.push('refresh_token');
    }
  }

  // Validate redirect URIs
  for (const uri of metadata.redirect_uris) {
    if (!validateRedirectUri(uri)) {
      return c.json(
        createOAuthError(
          'invalid_request',
          `Invalid redirect_uri: ${uri}. Must be HTTPS (or http://localhost for development)`
        ),
        400
      );
    }
  }

  // Narrow the registration to what this client's grant types can actually be
  // granted. RFC 7591 §2 lets the server replace requested metadata, and the
  // response is the authoritative registration — so echoing a scope the
  // authorization endpoint will always strip hands the client a contract we can
  // never satisfy. It then asks for that scope forever, gets less, and refuses
  // the connection, with every server-side hop still reporting 200.
  //
  // Absent scope stays absent: that means "server default", not "everything".
  if (metadata.scope !== undefined && metadata.scope !== null) {
    metadata.scope =
      filterRequestedScopes(metadata.scope, registrableScopesFor(!!hasDeviceGrant)) ?? undefined;
  }

  try {
    const client = await provider.clientsStore.registerClient(metadata);
    return c.json(client, 201);
  } catch (error) {
    throw routeFailure(c, c.json(createOAuthError('server_error', 'Registration failed'), 500), error,
      '[OAuth] Client registration failed');
  }
});

// ============================================
// Authorization Endpoint
// ============================================

/**
 * GET /oauth/authorize
 * Authorization Endpoint
 *
 * Initiates the authorization flow. Redirects to consent page.
 * User must be authenticated (via better-auth session).
 */
oauthRoutes.get('/oauth/authorize', async (c) => {
  const provider = getProvider(c);

  // Extract OAuth parameters
  const params: AuthorizationParams = {
    client_id: c.req.query('client_id') || '',
    redirect_uri: c.req.query('redirect_uri') || '',
    response_type: c.req.query('response_type') as 'code',
    scope: c.req.query('scope'),
    state: c.req.query('state'),
    code_challenge: c.req.query('code_challenge') || '',
    code_challenge_method: c.req.query('code_challenge_method') as 'S256',
    resource: c.req.query('resource'),
  };

  // Validate required parameters
  if (!params.client_id) {
    return c.json(createOAuthError('invalid_request', 'client_id is required'), 400);
  }

  if (!params.redirect_uri) {
    return c.json(createOAuthError('invalid_request', 'redirect_uri is required'), 400);
  }

  if (params.response_type !== 'code') {
    return c.json(
      createOAuthError('unsupported_response_type', 'Only code response_type is supported'),
      400
    );
  }

  if (!params.code_challenge) {
    return c.json(createOAuthError('invalid_request', 'code_challenge is required (PKCE)'), 400);
  }

  if (params.code_challenge_method !== 'S256') {
    return c.json(
      createOAuthError('invalid_request', 'Only S256 code_challenge_method is supported'),
      400
    );
  }

  const narrowedScope = narrowAuthorizationCodeScopes(params.scope || DEFAULT_SCOPES_STRING);
  if ('error' in narrowedScope) {
    return c.json(
      createOAuthError(
        'invalid_scope',
        narrowedScope.error === 'non_public'
          ? `${narrowedScope.scopes.join(', ')} cannot be granted on the authorization-code flow; they are only available via the device authorization grant. Re-register this client against the current /.well-known/oauth-authorization-server scopes_supported.`
          : 'No requested scopes are available to OAuth clients'
      ),
      400
    );
  }
  params.scope = narrowedScope.scope;
  const requestedScopes = getRequestedScopes(params.scope);
  const requestedHasMcpScopes = requestedScopes.some((s) => s.startsWith('mcp:'));
  if (requestedHasMcpScopes) {
    const resource = canonicalizeMcpResource(params.resource, publicMcpRequestUrl(c.req.raw));
    if (!resource) {
      return c.json(
        createOAuthError('invalid_request', 'A valid trusted MCP resource is required'),
        400
      );
    }
    params.resource = resource;
  }

  // Validate client
  const clientResult = await provider.getClientForAuthorization(
    params.client_id,
    params.redirect_uri
  );

  if ('error' in clientResult) {
    return c.json(clientResult, 400);
  }

  const client = clientResult;

  // Auto-approve for profile:read-only requests (no MCP scopes), but ONLY when
  // the redirect target is on our own canonical origin. Dynamic client
  // registration lets anyone register a client with an arbitrary HTTPS
  // redirect_uri; silently auto-approving profile:read for such a client would
  // hand a logged-in user's email/name/org list to an attacker-controlled
  // callback with no consent prompt. So: first-party origin → skip consent;
  // anything else → fall through to the consent page.
  const canonicalOrigin = getConfiguredPublicOrigin();
  const redirectOrigin = safeOrigin(params.redirect_uri);
  const isFirstPartyRedirect =
    !!canonicalOrigin && !!redirectOrigin && redirectOrigin === canonicalOrigin;
  const isProfileOnly =
    !requestedHasMcpScopes &&
    requestedScopes.every((s) => s === 'profile:read') &&
    isFirstPartyRedirect;

  if (isProfileOnly) {
    // Check if user has an active session
    const auth = await createAuth(c.env);
    try {
      const session = await resolveSession(auth, c.req.raw.headers, { workspaceScoped: true });
      if (session?.user) {
        if (await confinedWorkspaceOf(session.user.id)) {
          return c.json(createOAuthError('access_denied', 'Company sign-in opens only its own workspace. Sign in to your Lobu account to continue.'), 403);
        }
        if (isTokenDerivedSession(session.session)) {
          return c.json(createOAuthError('human_session_required', 'Sign in in your browser to authorize a new client'), 403);
        }
        // User is logged in — auto-approve and redirect with code
        const code = await provider.createAuthorizationCode(params, session.user.id, null, []);
        const redirectUrl = new URL(params.redirect_uri);
        redirectUrl.searchParams.set('code', code);
        if (params.state) {
          redirectUrl.searchParams.set('state', params.state);
        }
        return c.redirect(redirectUrl.toString());
      }
    } catch {
      // No session — fall through to login redirect
    }

    // Not logged in — redirect to login page with callback to auto-approve
    const webUrl = getBaseUrl(c);
    const autoApproveUrl = new URL('/oauth/authorize', getBaseUrl(c));
    // Preserve all original params so the callback re-enters this handler
    autoApproveUrl.searchParams.set('client_id', params.client_id);
    autoApproveUrl.searchParams.set('redirect_uri', params.redirect_uri);
    autoApproveUrl.searchParams.set('response_type', 'code');
    autoApproveUrl.searchParams.set('scope', params.scope || 'profile:read');
    autoApproveUrl.searchParams.set('state', params.state || '');
    autoApproveUrl.searchParams.set('code_challenge', params.code_challenge);
    autoApproveUrl.searchParams.set('code_challenge_method', params.code_challenge_method);

    const loginUrl = new URL('/auth/login', webUrl);
    loginUrl.searchParams.set('callbackUrl', autoApproveUrl.toString());
    return c.redirect(loginUrl.toString());
  }

  // MCP scopes or other scopes — show consent page as before. Device-flow-only
  // device/managed-credential scopes were rejected above and must never reach
  // authorization-code consent.
  const webUrl = getBaseUrl(c);
  const consentUrl = new URL('/oauth/consent', webUrl);
  const intentSecret = getAuthorizationIntentSecret(c.env);
  if (!intentSecret) {
    return c.json(createOAuthError('server_error', 'Authorization is unavailable'), 500);
  }
  const authorizationIntent = createAuthorizationIntent(params, intentSecret);

  consentUrl.searchParams.set('client_id', params.client_id);
  consentUrl.searchParams.set('redirect_uri', params.redirect_uri);
  consentUrl.searchParams.set('scope', params.scope);
  consentUrl.searchParams.set('state', params.state || '');
  consentUrl.searchParams.set('code_challenge', params.code_challenge);
  consentUrl.searchParams.set('code_challenge_method', params.code_challenge_method);
  if (params.resource) {
    consentUrl.searchParams.set('resource', params.resource);
  }
  if (
    isBareMcpResource(params.resource) &&
    isMultiWorkspaceGrantIssuanceEnabled(c.env)
  ) {
    // This marker permits selecting multiple workspaces. Bare consent always
    // requires an explicit grant snapshot, including singleton selections.
    consentUrl.searchParams.set('workspace_grants', '1');
  }
  consentUrl.searchParams.set('client_name', client.client_name || client.client_id);
  // Logo and homepage are display-only: only absolute HTTPS URLs survive, so
  // the consent page can render the client's own icon (or a domain favicon)
  // instead of a letter tile. Anything else is dropped, not echoed.
  const logoUri = sanitizeClientAssetUrl(client.logo_uri);
  if (logoUri) {
    consentUrl.searchParams.set('logo_uri', logoUri);
  }
  const clientUri = sanitizeClientAssetUrl(client.client_uri);
  if (clientUri) {
    consentUrl.searchParams.set('client_uri', clientUri);
  }
  consentUrl.searchParams.set('authorization_intent', authorizationIntent);

  return c.redirect(consentUrl.toString());
});

/**
 * POST /oauth/authorize/consent
 * Consent submission endpoint
 *
 * Called by the consent page after user approves.
 * Requires authenticated session.
 */
oauthRoutes.post('/oauth/authorize/consent', requireWorkspaceAuth, async (c) => {
  const provider = getProvider(c);
  const user = c.get('user');
  const session = c.get('session');

  if (!user || !session) {
    return c.json(createOAuthError('access_denied', 'Authentication required'), 401);
  }

  if (isTokenDerivedSession(session)) {
    return c.json(createOAuthError('human_session_required', 'Sign in in your browser to authorize a new client'), 403);
  }

  if (!isAllowedConsentOrigin(c)) {
    return c.json(createOAuthError('access_denied', 'Invalid request origin'), 403);
  }

  let body: {
    client_id: string;
    redirect_uri: string;
    scope: string;
    state?: string;
    code_challenge: string;
    code_challenge_method: 'S256';
    resource?: string;
    organization_id?: string;
    organization_ids?: string[];
    workspace_access?: WorkspaceAccessMode;
    authorization_intent?: string;
    client_name?: string;
    approved: boolean;
  };

  try {
    body = await readJsonObject(c.req);
  } catch {
    return c.json(createOAuthError('invalid_request', 'Invalid JSON body'), 400);
  }

  const intentSecret = getAuthorizationIntentSecret(c.env);
  const authorizationRequest = intentSecret
    ? verifyAuthorizationIntent(body.authorization_intent, intentSecret)
    : null;
  if (!authorizationRequest) {
    return c.json(
      createOAuthError('invalid_request', 'The authorization request is invalid or expired'),
      400
    );
  }
  // The signed intent names the client; the response status says whether the
  // decision then went through.
  recordOAuthClient(authorizationRequest.client_id);
  recordOAuthConsentDecision(body.approved ? 'approve' : 'deny');

  const optionalParam = (value: unknown): string | undefined =>
    typeof value === 'string' && value.length > 0 ? value : undefined;
  const immutableRequestMatches =
    body.client_id === authorizationRequest.client_id &&
    body.redirect_uri === authorizationRequest.redirect_uri &&
    optionalParam(body.state) === optionalParam(authorizationRequest.state) &&
    body.code_challenge === authorizationRequest.code_challenge &&
    body.code_challenge_method === authorizationRequest.code_challenge_method &&
    optionalParam(body.resource) === optionalParam(authorizationRequest.resource);
  if (!immutableRequestMatches) {
    return c.json(
      createOAuthError('invalid_request', 'The displayed authorization request was changed'),
      400
    );
  }

  // The duplicated browser fields now match the signed request the user saw.
  // Keep the signed values authoritative for downstream canonicalization; the
  // browser may vary only the reduced scope and workspace choices.
  body.client_id = authorizationRequest.client_id;
  body.redirect_uri = authorizationRequest.redirect_uri;
  body.state = authorizationRequest.state;
  body.code_challenge = authorizationRequest.code_challenge;
  body.code_challenge_method = authorizationRequest.code_challenge_method;
  body.resource = authorizationRequest.resource;

  // A denial remains possible even when the client supplied malformed grant
  // details. Approval, however, must never let the scope parser turn an
  // explicit empty value into the server defaults.
  if (body.approved && (typeof body.scope !== 'string' || body.scope.trim().length === 0)) {
    return c.json(createOAuthError('invalid_scope', 'A non-empty scope is required'), 400);
  }

  if (body.approved) {
    const normalizedScope = normalizeOAuthScopeRequest(
      stripNonPublicOAuthScopes(body.scope),
      DISCOVERY_SCOPES
    );
    if (!normalizedScope) {
      return c.json(
        createOAuthError('invalid_scope', 'The requested scope is empty or unsupported'),
        400
      );
    }
    if (!isOAuthScopeGrantWithinRequest(authorizationRequest.scope, normalizedScope)) {
      return c.json(
        createOAuthError('invalid_scope', 'Approved scopes exceed the authorization request'),
        400
      );
    }
    body.scope = canonicalizeOAuthScopeGrant(normalizedScope);
  }

  // Keep the remaining client-requested public scopes after the device-only
  // values above are stripped. Unknown values are filtered later via
  // parseScopes / AVAILABLE_SCOPES at token use. Device-specific automation
  // (device home binding, mint-child-token) stays gated on the device flow
  // and resource binding, not solely on the scope string.
  const consentHasMcpScopes = hasMcpScopes(body.scope);
  if (consentHasMcpScopes) {
    const resource = canonicalizeMcpResource(body.resource, publicMcpRequestUrl(c.req.raw));
    if (!resource) {
      return c.json(
        createOAuthError('invalid_request', 'A valid trusted MCP resource is required'),
        400
      );
    }
    body.resource = resource;
  }

  // Validate the registered redirect again for both approval and denial. The
  // signed intent proves what GET validated; this also catches a client that
  // was removed or changed while the consent page was open.
  const clientResult = await provider.getClientForAuthorization(body.client_id, body.redirect_uri);
  if ('error' in clientResult) {
    return c.json(clientResult, 400);
  }
  recordOAuthClient(clientResult.client_id, clientResult.client_name);
  if (
    body.client_name !== undefined &&
    body.client_name !== (clientResult.client_name || clientResult.client_id)
  ) {
    return c.json(
      createOAuthError('invalid_request', 'The displayed application identity was changed'),
      400
    );
  }

  // User denied consent
  if (!body.approved) {
    const redirectUrl = new URL(body.redirect_uri);
    redirectUrl.searchParams.set('error', 'access_denied');
    redirectUrl.searchParams.set('error_description', 'User denied consent');
    if (body.state) {
      redirectUrl.searchParams.set('state', body.state);
    }
    // Return JSON with redirect URL (frontend will do the redirect)
    // This is needed because fetch() doesn't handle cross-origin redirects well
    return c.json({ redirect_url: redirectUrl.toString() });
  }

  if (
    consentHasMcpScopes &&
    getOrgSlugFromResource(body.resource) !== null &&
    (body.workspace_access !== undefined || body.organization_ids !== undefined)
  ) {
    return c.json(
      createOAuthError(
        'invalid_request',
        'Workspace selection is not allowed for a scoped MCP resource'
      ),
      400
    );
  }

  // Create authorization code
  const params: AuthorizationParams = {
    client_id: body.client_id,
    redirect_uri: body.redirect_uri,
    response_type: 'code',
    scope: body.scope,
    state: body.state,
    code_challenge: body.code_challenge,
    code_challenge_method: body.code_challenge_method,
    resource: body.resource,
  };

  try {
    let organizationId: string | null = null;
    let grantedOrganizationIds: string[] = [];

    if (consentHasMcpScopes) {
      const sql = getDb();
      const grantResult = await resolveMcpGrant({
        sql,
        userId: user.id,
        resource: body.resource,
        scope: body.scope,
        organizationId: body.organization_id,
        organizationIds: body.organization_ids,
        workspaceAccess: body.workspace_access,
        multiWorkspaceGrantsEnabled: isMultiWorkspaceGrantIssuanceEnabled(c.env),
      });
      if ('error' in grantResult) {
        return c.json(grantResult.error, grantResult.status as 400);
      }
      organizationId = grantResult.grant.organizationId;
      grantedOrganizationIds = grantResult.grant.grantedOrganizationIds;
      params.scope = grantResult.grant.scope;
    }

    const code = await provider.createAuthorizationCode(
      params,
      user.id,
      organizationId,
      grantedOrganizationIds
    );

    // Build redirect URL with authorization code
    const redirectUrl = new URL(body.redirect_uri);
    redirectUrl.searchParams.set('code', code);
    if (body.state) {
      redirectUrl.searchParams.set('state', body.state);
    }

    // Return JSON with redirect URL (frontend will do the redirect)
    // This is needed because fetch() doesn't handle cross-origin redirects well
    return c.json({ redirect_url: redirectUrl.toString() });
  } catch (error) {
    if (error instanceof ToolUserError) {
      return c.json(createOAuthError('access_denied', error.message), 403);
    }
    throw routeFailure(c, c.json(createOAuthError('server_error', 'Failed to create authorization code'), 500), error,
      '[OAuth] Failed to create authorization code');
  }
});

// ============================================
// Device Authorization (RFC 8628)
// ============================================

/**
 * POST /oauth/device_authorization
 * Device Authorization Endpoint (RFC 8628 Section 3.1)
 *
 * Used by devices/CLI tools that cannot open a browser directly.
 * Returns a user_code and verification URL.
 */
oauthRoutes.post('/oauth/device_authorization', async (c) => {
  const provider = getProvider(c);

  const parsed = await parseRequestBody(c);
  if (parsed instanceof Response) return parsed;
  const body = parsed as {
    client_id?: string;
    client_secret?: string;
    scope?: string;
    resource?: string;
  };
  // RFC 8628 §3.1: a confidential client authenticates here as it does at the
  // token endpoint, in the body or with HTTP Basic.
  const basic = readBasicClientCredentials(c.req.header('authorization'));
  if (basic?.clientId && !body.client_id) body.client_id = basic.clientId;
  if (basic?.clientSecret && !body.client_secret) body.client_secret = basic.clientSecret;
  if (typeof body.client_secret !== 'undefined' && typeof body.client_secret !== 'string') {
    return c.json(createOAuthError('invalid_request', 'client_secret must be a string'), 400);
  }

  if (!body.client_id) {
    return c.json(createOAuthError('invalid_request', 'client_id is required'), 400);
  }

  if (
    body.scope !== undefined &&
    (typeof body.scope !== 'string' || body.scope.trim().length === 0)
  ) {
    return c.json(createOAuthError('invalid_scope', 'Requested scope must not be empty'), 400);
  }

  // Same tolerance as /oauth/authorize, and for the same reason: device-code
  // registration is open (DCR), so this scope string comes from a stranger
  // too. AVAILABLE_SCOPES rather than DISCOVERY_SCOPES — the device flow may
  // legitimately grant `device_worker:run`/`connections:token` when a client
  // asks for them explicitly, and the user's device-code consent is the
  // boundary that makes that safe.
  const normalizedDeviceScope = filterRequestedScopes(
    body.scope || DEFAULT_SCOPES_STRING,
    AVAILABLE_SCOPES
  );
  if (!normalizedDeviceScope) {
    return c.json(createOAuthError('invalid_scope', 'The requested scope is unsupported'), 400);
  }
  body.scope = canonicalizeOAuthScopeGrant(normalizedDeviceScope);
  const deviceScopes = getRequestedScopes(body.scope);
  const isDeviceWorkerGrant = deviceScopes.includes('device_worker:run');
  const deviceHasMcpScopes = deviceScopes.some((scope) => scope.startsWith('mcp:'));
  if (isDeviceWorkerGrant) {
    // Device-worker pairing binds the device's home workspace at human
    // approval time (the approver's `organization_id`, else personal). Keeping
    // an earlier caller-supplied resource would create a token whose OAuth
    // audience disagrees with its org claim. Leave this compatibility grant
    // unbound; normal MCP device grants may still opt into an exact RFC 8707
    // resource below.
    body.resource = undefined;
  } else if (deviceHasMcpScopes && !body.resource) {
    return c.json(
      createOAuthError('invalid_request', 'resource is required for MCP device authorization'),
      400
    );
  } else if (body.resource) {
    const resource = canonicalizeMcpResource(body.resource, publicMcpRequestUrl(c.req.raw));
    if (!resource) {
      return c.json(
        createOAuthError('invalid_request', 'The MCP resource must be a valid trusted URI'),
        400
      );
    }
    body.resource = resource;
  }

  const result = await provider.createDeviceAuthorization(
    body.client_id,
    body.client_secret || undefined,
    body.scope || null,
    body.resource || null
  );

  if ('error' in result) {
    return c.json(result, 400);
  }

  return c.json(result);
});

/**
 * POST /oauth/device/email
 * Agent-initiated account claim (delivers a device authorization by email).
 *
 * The agent starts a normal device_authorization (RFC 8628), then calls this
 * with the resulting `user_code` and the `email` it wants to act on behalf of.
 * We trigger a Better Auth magic link whose callbackURL is the device consent
 * page for that user_code — one click both authenticates the user (creating
 * the account + personal org on first sign-in, via databaseHooks.user.create)
 * and lands them on the existing consent screen, where Approve runs the
 * standard POST /oauth/device/approve path. The agent meanwhile polls
 * /oauth/token and collects the credential once approved.
 *
 * This is intentionally a thin delivery shim over the existing device-code
 * engine — no new credential type, no new pending-state table.
 *
 * Security:
 *   - The magic link signs the recipient in AS the claimed email, so only the
 *     inbox owner can land on the consent page — no separate identity check.
 *   - Approval still requires an explicit authenticated POST, so a prefetched
 *     link cannot silently approve.
 *   - The response is opaque: it never reveals whether the email has an
 *     account (no enumeration). A bad/expired user_code is the agent's own
 *     error, so 400 there leaks nothing about any user.
 *   - Rate limited per IP because it sends mail to a caller-supplied address.
 */
oauthRoutes.post('/oauth/device/email', async (c) => {
  // Same abuse posture as /oauth/register: an unauthenticated endpoint that
  // sends email to an arbitrary address. ON by default; fail CLOSED.
  if (c.env.RATE_LIMIT_ENABLED !== 'false') {
    try {
      const rateLimiter = getRateLimiter();
      const clientIP = getClientIP(c.req.raw, c.var.peerRemoteAddress);
      const rateLimit = await rateLimiter.consume(
        `rate:oauth:device-email:${clientIP}`,
        RateLimitPresets.DEVICE_EMAIL_PER_IP_HOUR
      );
      if (!rateLimit.countedInDb) {
        return c.json(createOAuthError('server_error', 'Temporarily unavailable'), 503);
      }
      if (!rateLimit.allowed) {
        c.header('Retry-After', String(Math.max(1, rateLimit.resetInSeconds)));
        return c.json(createOAuthError('invalid_request', rateLimit.errorMessage), 429);
      }
    } catch (err) {
      throw routeFailure(c, c.json(createOAuthError('server_error', 'Temporarily unavailable'), 503), err,
        '[OAuth] Device-email rate limit check failed');
    }
  }

  const parsed = await parseRequestBody(c);
  if (parsed instanceof Response) return parsed;
  const body = parsed as { user_code?: unknown; email?: unknown };

  // Guard on `typeof string` rather than `?.trim()`: a malformed non-string
  // value (e.g. `{"user_code": 123}`) would otherwise throw an uncaught 500.
  const userCode = typeof body.user_code === 'string' ? body.user_code.trim() : undefined;
  const email = typeof body.email === 'string' ? body.email.trim() : undefined;
  if (!userCode || !email) {
    return c.json(
      createOAuthError('invalid_request', 'user_code and email are required'),
      400
    );
  }
  // Minimal shape check; Better Auth validates the address downstream.
  if (!email.includes('@')) {
    return c.json(createOAuthError('invalid_request', 'email is invalid'), 400);
  }

  // The user_code is the agent's own pending authorization — a bad one is the
  // agent's error, not account-existence info, so it is safe to 400 here.
  const provider = getProvider(c);
  const codeIsPending = await provider.isUnclaimedDeviceCodePending(userCode);
  if (!codeIsPending) {
    return c.json(createOAuthError('invalid_grant', INVALID_DEVICE_CODE_MESSAGE), 400);
  }

  // Land the magic link on the existing device consent page for this code.
  // Relative + same-origin, so Better Auth resolves it against our base URL.
  const consentPath = `/oauth/device?user_code=${encodeURIComponent(userCode)}`;
  try {
    const auth = await createAuth(c.env, c.req.raw);
    // The Better Auth instance type does not expose this plugin endpoint in
    // the static type, so narrowly type just the call we make.
    const magicLinkApi = auth.api as unknown as {
      signInMagicLink: (args: {
        body: { email: string; callbackURL?: string; newUserCallbackURL?: string };
        headers: Headers;
      }) => Promise<unknown>;
    };
    await magicLinkApi.signInMagicLink({
      body: {
        email,
        callbackURL: consentPath,
        newUserCallbackURL: consentPath,
      },
      headers: c.req.raw.headers,
    });
  } catch (err) {
    if (isAPIError(err) && (err.statusCode === 429 || err.statusCode === 503)) {
      if (err.headers) for (const [name, value] of new Headers(err.headers)) c.header(name, value);
      return c.json(createOAuthError('temporarily_unavailable', 'Try again later'), err.statusCode);
    }
    // Swallow: delivery failures and the install-operator carve-out must not
    // reveal whether the address is deliverable/registered. Logged, opaque 202.
    console.warn('[OAuth] Device-email magic link send failed (opaque):', err);
  }

  return c.json(
    {
      status: 'pending',
      message:
        'If the address is valid, a confirmation email has been sent. Poll the token endpoint to collect the credential once approved.',
    },
    202
  );
});

// GET /oauth/device is served by the SPA fallback (packages/owletto/src/app/oauth/device.tsx).
// No API route needed — the web app and API share the same origin.

/**
 * GET /oauth/device/info?user_code=...
 * Returns the requesting client + scopes for a pending device code so the
 * consent page can show the user WHO is asking and WHAT they will get — rather
 * than approving a blind code. Auth-gated: only the (authenticated) user on the
 * consent page needs this, and it avoids leaking client/scope by user_code.
 */
oauthRoutes.get('/oauth/device/info', requireWorkspaceAuth, async (c) => {
  const userCode = c.req.query('user_code')?.trim();
  if (!userCode) {
    return c.json(createOAuthError('invalid_request', 'user_code is required'), 400);
  }
  const user = c.get('user');
  if (!user) {
    return c.json(createOAuthError('access_denied', 'Authentication required'), 401);
  }
  const provider = getProvider(c);
  const deviceCode = await provider.claimDeviceCodeForUser(userCode, user.id);
  // Records which verifier bound which code, and is logged on the miss too:
  // issue #3623 saw a fresh code reported as expired, and only the claim
  // outcome distinguishes "already owned by another user" from "expired". A
  // miss has no device code to correlate on, so `userId` + the absent ref is
  // the whole signal.
  logger.info(
    {
      event: 'oauth.device.claim_result',
      deviceCodeRef: deviceCode ? deviceCodeCorrelationId(deviceCode.device_code) : null,
      userId: user.id,
      clientId: deviceCode?.client_id ?? null,
      claimed: deviceCode !== null,
    },
    deviceCode ? 'Device code claimed by verifier' : 'Device code claim matched no pending row'
  );
  if (!deviceCode) {
    return c.json(createOAuthError('invalid_grant', INVALID_DEVICE_CODE_MESSAGE), 400);
  }
  const client = await provider.clientsStore.getClient(deviceCode.client_id);
  recordOAuthClient(deviceCode.client_id, client?.client_name);
  return c.json({
    client_name: client?.client_name ?? null,
    client_id: deviceCode.client_id,
    client_uri: sanitizeClientAssetUrl(client?.client_uri),
    logo_uri: sanitizeClientAssetUrl(client?.logo_uri),
    scopes: (deviceCode.scope ?? '').split(' ').filter(Boolean),
    resource: deviceCode.resource,
    multi_workspace_grants_enabled: isMultiWorkspaceGrantIssuanceEnabled(c.env),
  });
});

/** Name the device code's client on the request span for the consent funnel. */
async function recordDeviceCodeClient(provider: OAuthProvider, clientId: string): Promise<void> {
  const client = await provider.clientsStore.getClient(clientId);
  recordOAuthClient(clientId, client?.client_name);
}

/**
 * POST /oauth/device/approve
 * Device Code Approval Endpoint
 *
 * Called by the web app after user authenticates and approves the device code.
 */
oauthRoutes.post('/oauth/device/approve', requireWorkspaceAuth, async (c) => {
  const provider = getProvider(c);
  const user = c.get('user');
  const session = c.get('session');

  if (!user || !session) {
    return c.json(createOAuthError('access_denied', 'Authentication required'), 401);
  }

  if (isTokenDerivedSession(session)) {
    return c.json(createOAuthError('human_session_required', 'Sign in in your browser to authorize a new client'), 403);
  }

  if (!isAllowedConsentOrigin(c)) {
    return c.json(createOAuthError('access_denied', 'Invalid request origin'), 403);
  }

  let body: {
    user_code: string;
    approved: boolean;
    scope?: string;
    organization_id?: string;
    organization_ids?: string[];
    workspace_access?: WorkspaceAccessMode;
  };
  try {
    body = await readJsonObject(c.req);
  } catch {
    return c.json(createOAuthError('invalid_request', 'Invalid JSON body'), 400);
  }

  if (!body.user_code) {
    return c.json(createOAuthError('invalid_request', 'user_code is required'), 400);
  }

  recordOAuthConsentDecision(body.approved ? 'approve' : 'deny');
  if (!body.approved) {
    const deniedClientId = await provider.denyDeviceCode(body.user_code, user.id);
    if (!deniedClientId) {
      return c.json(createOAuthError('invalid_grant', INVALID_DEVICE_CODE_MESSAGE), 400);
    }
    await recordDeviceCodeClient(provider, deniedClientId);
    return c.json({ status: 'denied' });
  }

  // Read scope/resource only after the verifier endpoint bound the code to
  // this user. Consent decisions never create or overwrite ownership.
  const deviceCode = await provider.getDeviceCodeForUser(body.user_code, user.id);
  if (!deviceCode) {
    return c.json(createOAuthError('invalid_grant', INVALID_DEVICE_CODE_MESSAGE), 400);
  }
  await recordDeviceCodeClient(provider, deviceCode.client_id);

  const requestedScope = deviceCode.scope || DEFAULT_SCOPES_STRING;
  let approvedScope = requestedScope;
  if (body.scope !== undefined) {
    const normalizedScope = normalizeOAuthScopeRequest(body.scope, AVAILABLE_SCOPES);
    if (!normalizedScope || !isOAuthScopeGrantWithinRequest(requestedScope, normalizedScope)) {
      return c.json(
        createOAuthError('invalid_scope', 'Approved scopes exceed or do not match the request'),
        400
      );
    }
    const requestedSet = new Set(getRequestedScopes(requestedScope));
    const approvedSet = new Set(getRequestedScopes(normalizedScope));
    if (
      NON_PUBLIC_OAUTH_SCOPES.some(
        (scope) => requestedSet.has(scope) && !approvedSet.has(scope)
      )
    ) {
      return c.json(
        createOAuthError('invalid_scope', 'Device capabilities cannot be changed during approval'),
        400
      );
    }
    approvedScope = canonicalizeOAuthScopeGrant(normalizedScope);
  }
  const deviceHasMcpScopes = hasMcpScopes(approvedScope);
  const requestedScopes = getRequestedScopes(approvedScope);
  // `device_worker:run` tokens drive devices — the Owletto Mac app, the Chrome
  // extension, and the local `lobu run` / `lobu daemon` worker. The approving
  // user picks the device's HOME workspace here: `organization_id`, when sent,
  // must be a workspace the user belongs to (any role); omitted, the home is
  // the user's personal workspace. The token is bound to that home, which is
  // where the device registers (poll / mint-child-token) and where its device
  // connectors auto-wire. The resource slug and the active org never choose it.
  // `organization_ids` / `workspace_access` stay an MCP read grant only, and
  // must include the chosen home.
  const isDeviceWorkerGrant = requestedScopes.includes('device_worker:run');
  if (
    deviceHasMcpScopes &&
    getOrgSlugFromResource(deviceCode.resource) !== null &&
    (body.workspace_access !== undefined || body.organization_ids !== undefined)
  ) {
    return c.json(
      createOAuthError(
        'invalid_request',
        'Workspace selection is not allowed for a scoped MCP resource'
      ),
      400
    );
  }
  let organizationId: string | null = null;
  let grantedOrganizationIds: string[] = [];
  // Always persist the user's reduction, including the valid case where they
  // remove MCP access entirely and retain only a non-MCP scope.
  let scopeOverride: string | null = approvedScope;

  if (isDeviceWorkerGrant) {
    const sql = getDb();
    let homeOrgId: string;
    if (body.organization_id !== undefined) {
      if (typeof body.organization_id !== 'string' || body.organization_id.trim().length === 0) {
        return c.json(
          createOAuthError('invalid_request', 'organization_id must be a workspace ID'),
          400
        );
      }
      homeOrgId = body.organization_id;
    } else {
      const personalOrg = await findExistingPersonalOrg(user.id, sql);
      if (!personalOrg) {
        return c.json(
          createOAuthError(
            'access_denied',
            'No personal organization is provisioned for this account; choose a workspace for this device.'
          ),
          403
        );
      }
      homeOrgId = personalOrg.id;
    }
    const memberRole = await getWorkspaceRole(sql, homeOrgId, user.id);
    if (!memberRole) {
      // Never bind a device to a workspace the user can't act on. Unknown and
      // non-member workspaces collapse to one answer (same as the MCP picker),
      // so approval cannot be used as an organization oracle.
      return c.json(
        createOAuthError('access_denied', 'The workspace selection is no longer available'),
        403
      );
    }
    organizationId = homeOrgId;
    grantedOrganizationIds = [homeOrgId];
    let submittedGrantWorkspaces: GrantedMemberWorkspace[] | null = null;
    if (
      deviceHasMcpScopes &&
      (isBareMcpResource(deviceCode.resource) || deviceCode.resource === null) &&
      (body.workspace_access !== undefined || body.organization_ids !== undefined)
    ) {
      const submittedGrant = await resolveSubmittedWorkspaceGrant({
        sql,
        userId: user.id,
        organizationIds: body.organization_ids,
        workspaceAccess: body.workspace_access,
        multiWorkspaceGrantsEnabled: isMultiWorkspaceGrantIssuanceEnabled(c.env),
      });
      if ('error' in submittedGrant) {
        return c.json(submittedGrant.error, submittedGrant.status as 400);
      }
      if (!submittedGrant.grantedOrganizationIds.includes(homeOrgId)) {
        return c.json(
          createOAuthError('access_denied', 'The workspace selection is no longer available'),
          403
        );
      }
      // The device home stays the single chosen workspace. The additional IDs
      // are an explicit bare-MCP read grant, not a device-data destination.
      grantedOrganizationIds = submittedGrant.grantedOrganizationIds;
      submittedGrantWorkspaces = submittedGrant.liveGrantedWorkspaces;
    }
    const grantRole = submittedGrantWorkspaces?.some(
      (workspace) => workspace.role === 'owner' || workspace.role === 'admin'
    )
      ? 'admin'
      : memberRole;
    scopeOverride = filterScopeByRole(approvedScope, grantRole);
    if (scopeOverride === null) {
      return c.json(
        createOAuthError(
          'invalid_scope',
          'Your role is not authorized for any of the requested scopes'
        ),
        400
      );
    }
  } else if (deviceHasMcpScopes) {
    const sql = getDb();
    const grantResult = await resolveMcpGrant({
      sql,
      userId: user.id,
      resource: deviceCode.resource,
      scope: approvedScope,
      organizationId: body.organization_id,
      organizationIds: body.organization_ids,
      workspaceAccess: body.workspace_access,
      multiWorkspaceGrantsEnabled: isMultiWorkspaceGrantIssuanceEnabled(c.env),
    });
    if ('error' in grantResult) {
      return c.json(grantResult.error, grantResult.status as 400);
    }
    organizationId = grantResult.grant.organizationId;
    grantedOrganizationIds = grantResult.grant.grantedOrganizationIds;
    scopeOverride = grantResult.grant.scope;
    // NOTE: `connections:token` is NOT auto-appended here. Device-code
    // registration is open (DCR), so auto-granting it to any device client
    // would silently widen its token beyond what it requested — the same
    // scope-creep we removed from the authorization-code path. `lobu login`
    // requests `connections:token` explicitly in its device_authorization
    // scope (see `packages/cli/src/internal/oauth.ts`). Open DCR does not prove
    // that client is first-party; the enforceable boundary is device flow plus
    // the user's explicit consent, never client-supplied identity metadata.
    // The grant filter never strips `connections:token`, so an explicitly
    // requested value survives in `deviceCode.scope`. A device client that did
    // NOT request it simply doesn't get it.
  }

  let approvedUserCode: string | null;
  try {
    approvedUserCode = await provider.approveDeviceCode(
      body.user_code,
      user.id,
      organizationId,
      scopeOverride,
      grantedOrganizationIds
    );
  } catch (error) {
    if (error instanceof ToolUserError) {
      return c.json(createOAuthError('access_denied', error.message), 403);
    }
    throw error;
  }
  if (approvedUserCode === null) {
    return c.json(createOAuthError('invalid_grant', INVALID_DEVICE_CODE_MESSAGE), 400);
  }

  // The body the browser validates before rendering success. `user_code`
  // comes from the successful database write, so the screen can prove it
  // approved the exact code the CLI is polling (#3623).
  return c.json({ status: 'approved', user_code: approvedUserCode });
});

// ============================================
// Token Endpoint
// ============================================

/**
 * POST /oauth/token
 * Token Endpoint
 *
 * Exchange authorization code for tokens, or refresh tokens.
 */
oauthRoutes.post('/oauth/token', async (c) => {
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');

  // This router is mounted at both / and /mcp. One IP budget covers all
  // token grants and both paths, before parsing or expensive secret checks.
  // getClientIP honors the configured proxy hops and socket peer; forwarded
  // headers must be sanitized by the trusted ingress, as for other auth routes.
  if (c.env.RATE_LIMIT_ENABLED !== 'false') {
    const clientIP = getClientIP(c.req.raw, c.var.peerRemoteAddress);
    const rateLimit = await getRateLimiter().consume(
      `rate:oauth:token:${clientIP}`,
      RateLimitPresets.OAUTH_TOKEN_PER_IP_MINUTE
    );
    if (!rateLimit.allowed) {
      c.header('Retry-After', String(Math.max(1, rateLimit.resetInSeconds)));
      c.header('Cache-Control', 'no-store');
      return c.json(createOAuthError('temporarily_unavailable', rateLimit.errorMessage), 429);
    }
  }

  const authHeader = c.req.header('authorization');
  if (authHeader && Buffer.byteLength(authHeader, 'utf8') > MAX_TOKEN_AUTHORIZATION_BYTES) {
    logTokenRejection(c, createOAuthError('invalid_request', undefined, { reason: 'request_malformed' }));
    return invalidTokenRequest('Token authorization header is too large');
  }
  const parsed = await parseTokenRequestBody(c.req.raw);
  if (parsed instanceof Response) {
    logTokenRejection(c, createOAuthError('invalid_request', undefined, { reason: 'request_malformed' }));
    return parsed;
  }
  const params = parsed as unknown as TokenRequestParams;

  const basic = readBasicClientCredentials(authHeader);
  if (basic?.clientId && !params.client_id) params.client_id = basic.clientId;
  if (basic?.clientSecret && !params.client_secret) params.client_secret = basic.clientSecret;

  const parameterError = validateTokenRequestParameters(parsed);
  if (parameterError) {
    // The parameters failed validation, so none of them are safe to log.
    logTokenRejection(c, createOAuthError('invalid_request', undefined, { reason: 'request_malformed' }));
    return parameterError;
  }

  const refuse = (error: OAuthError) => {
    logTokenRejection(c, error, params);
    // An agent stopped here has only this body to go on, so link the recovery
    // steps for the grants auth.md documents.
    const documented =
      (error.error === 'invalid_grant' || error.error === 'invalid_client') &&
      (params.grant_type === 'refresh_token' || params.grant_type === DEVICE_CODE_GRANT);
    return c.json(documented ? { ...error, error_uri: `${getBaseUrl(c)}/auth.md` } : error, 400);
  };

  // Validate required params
  if (!params.grant_type) {
    return refuse(
      createOAuthError('invalid_request', 'grant_type is required', { reason: 'grant_type_missing' })
    );
  }

  if (!params.client_id) {
    return refuse(
      createOAuthError('invalid_request', 'client_id is required', { reason: 'client_id_missing' })
    );
  }

  if (params.resource) {
    const resource = canonicalizeMcpResource(params.resource, publicMcpRequestUrl(c.req.raw));
    if (!resource) {
      return refuse(
        createOAuthError('invalid_request', 'The MCP resource must be a valid trusted URI', {
          reason: 'resource_untrusted',
        })
      );
    }
    params.resource = resource;
  }

  // Handle different grant types
  const provider = getProvider(c);
  let result: Awaited<ReturnType<OAuthProvider['exchangeAuthorizationCode']>>;

  switch (params.grant_type) {
    case 'authorization_code':
      result = await provider.exchangeAuthorizationCode(params);
      break;

    case 'refresh_token':
      result = await provider.refreshAccessToken(params);
      break;

    case DEVICE_CODE_GRANT:
      result = await provider.exchangeDeviceCode(params);
      break;

    default:
      return refuse(
        createOAuthError('unsupported_grant_type', `Unsupported grant_type: ${params.grant_type}`, {
          reason: 'grant_type_unsupported',
        })
      );
  }

  if ('error' in result) {
    return refuse(result);
  }

  return c.json(result);
});

// ============================================
// UserInfo Endpoint
// ============================================

/**
 * GET /oauth/userinfo
 * Returns user profile for the authenticated access token, PAT, or Better Auth
 * bearer session token. OAuth and PAT credentials require `profile:read` scope.
 */
oauthRoutes.get('/oauth/userinfo', async (c) => {
  const provider = getProvider(c);

  const authHeader = c.req.header('authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    return c.json(createOAuthError('invalid_request', 'Missing Bearer token'), 401);
  }

  const token = authHeader.slice(7);
  const userInfo = await provider.getUserInfo(token);

  if (userInfo === 'invalid_token' && !token.startsWith('owl_pat_')) {
    // Fall back to Better Auth's bearer() session plugin using ONLY the
    // Authorization header (never browser cookies), so CLI/local-init session
    // tokens resolve uniformly through `/oauth/userinfo`.
    const auth = await createAuth(c.env);
    const session = await auth.api
      .getSession({ headers: new Headers({ authorization: authHeader }) })
      .catch((error: unknown) => {
        if (isAPIError(error) && error.statusCode === 401) return null;
        throw error;
      });
    if (session?.user?.id && session.session && !isExpiredSsoSession(session.session)) {
      const sessionUserInfo = await provider.getUserInfoForSession(
        session.user.id,
        ssoWorkspaceOfSession(session.session)
      );
      if (sessionUserInfo !== 'invalid_token') {
        return c.json(sessionUserInfo);
      }
    }
  }

  // Report invalid tokens as 401 so clients can attempt token renewal.
  if (userInfo === 'invalid_token') {
    return c.json(
      createOAuthError('invalid_token', 'Access token is invalid, expired, or revoked'),
      401,
      { 'WWW-Authenticate': 'Bearer error="invalid_token"' }
    );
  }
  if ('insufficientScope' in userInfo) {
    // Still a 403 for the missing scope; `granted_scopes` lets a client say
    // what the token can do instead of reporting it as rejected.
    return c.json(
      {
        ...createOAuthError('insufficient_scope', 'Access token lacks the profile:read scope'),
        granted_scopes: userInfo.grantedScopes,
      },
      403,
      { 'WWW-Authenticate': 'Bearer error="insufficient_scope", scope="profile:read"' }
    );
  }

  return c.json(userInfo);
});

// ============================================
// Token Revocation (RFC 7009)
// ============================================

/**
 * POST /oauth/revoke
 * Token Revocation Endpoint
 */
oauthRoutes.post('/oauth/revoke', async (c) => {
  const provider = getProvider(c);

  const parsed = await parseRequestBody(c);
  if (parsed instanceof Response) return parsed;
  const params = parsed as { token: string; client_id: string; client_secret?: string };
  const basic = readBasicClientCredentials(c.req.header('authorization'));
  if (basic?.clientId && !params.client_id) params.client_id = basic.clientId;
  if (basic?.clientSecret && !params.client_secret) params.client_secret = basic.clientSecret;

  if (!params.token || !params.client_id) {
    return c.json(createOAuthError('invalid_request', 'token and client_id are required'), 400);
  }

  const client = await provider.authenticateClient(params.client_id, params.client_secret);
  if ('error' in client) return c.json(client, 401);

  await provider.revokeToken(params.token, params.client_id);

  // RFC 7009: Always return 200 OK, even if token was already revoked
  return c.json({ revoked: true });
});

export { oauthRoutes };
