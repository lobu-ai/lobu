/**
 * OAuth Scope Constants and Helpers
 *
 * Single source of truth for OAuth scope definitions and the helper utilities
 * that normalize, compare, and persist scope lists across auth_data records.
 */

import type { AuthInfo } from './types';

/** All available scopes (including device-flow-only grants). */
export const AVAILABLE_SCOPES = [
  'mcp:read',
  'mcp:write',
  'mcp:admin',
  'profile:read',
  'device_worker:run',
  // Least-privilege scope for the managed-connector runtime token fetch
  // (POST /oauth/connection-token). Deliberately NOT in DEFAULT_SCOPES so a
  // broad member PAT cannot mint managed-connection access tokens — the local
  // instance's LOBU_CLOUD_PAT must be minted explicitly with this scope
  // (`lobu token create --scope connections:token`), by a caller whose own
  // token already holds it (see CONNECTED_APP_PAT_SCOPES).
  'connections:token',
] as const;

/**
 * Scopes that must not appear in AS/PRM `scopes_supported` and must never be
 * granted on the authorization-code consent path.
 *
 * Third-party MCP clients (Slack, Claude Desktop, Cursor, …) often request
 * every scope listed in discovery. Advertising these device-flow-only scopes there
 * caused Slack to ask for `device_worker:run`, which the auth-code consent
 * handler correctly refused.
 *
 * These are high-privilege, explicitly user-consented device-code scopes. DCR
 * does not authenticate an app as first-party, so the issuing grant type—not
 * client-supplied name/software metadata—is the enforceable boundary.
 *
 * - `device_worker:run` — personal device workers only (device-code grant).
 * - `connections:token` — device-code grant or an explicitly minted PAT;
 *   never authorization-code tokens.
 */
export const NON_PUBLIC_OAUTH_SCOPES = ['device_worker:run', 'connections:token'] as const;

/**
 * Scopes advertised via OAuth discovery (RFC 8414 / RFC 9728).
 * Subset of AVAILABLE_SCOPES that third-party auth-code clients may receive.
 */
export const DISCOVERY_SCOPES = AVAILABLE_SCOPES.filter(
  (scope) => !(NON_PUBLIC_OAUTH_SCOPES as readonly string[]).includes(scope)
) as readonly string[];

/** Default scopes for MCP access */
export const DEFAULT_SCOPES = ['mcp:read', 'mcp:write'] as const;

/** Human-minted, org-bound deployment authority; never an OAuth/MCP grant. */
export const POLICY_WRITE_SCOPE = 'policies:write';

/**
 * Human-minted authority for a first-party backend to assert that the signed-in
 * person made an entity edit (`manage_entity update` `manual_edit: true`), so
 * the edit claims field ownership like a web-session edit. Never an OAuth/MCP
 * grant; only an owner/admin web session can mint a PAT carrying it.
 */
export const ENTITY_MANUAL_EDIT_SCOPE = 'entities:manual_edit';

/**
 * Lets a client outside Lobu (such as a Codex CLI in CI) call the model proxy
 * with the token owner's own subscription sign-in. Exclusive: it is minted
 * alone and with an expiry, and a token carrying it opens no other surface.
 */
export const INFERENCE_RUN_SCOPE = 'inference:run';

/** Scopes only a person in a web session may put on a PAT. */
export const HUMAN_MINTED_PAT_SCOPES = [
  POLICY_WRITE_SCOPE,
  ENTITY_MANUAL_EDIT_SCOPE,
  INFERENCE_RUN_SCOPE,
] as const;

/** A human-minted scope that admits a PAT to one human-only write surface. */
export type HumanMintedPatScope = (typeof HUMAN_MINTED_PAT_SCOPES)[number];

/**
 * Scopes a Personal Access Token may be minted with (POST /api/:orgSlug/tokens).
 *
 * `device_worker:run` is deliberately excluded — it is only granted via the
 * device-flow consent. `connections:token` lets a PAT call
 * POST /oauth/connection-token to fetch a managed connector's access token
 * (the local instance's LOBU_CLOUD_PAT is minted with it); mintable here, but
 * NOT a default scope.
 */
export const AVAILABLE_PAT_SCOPES = [
  'mcp:read',
  'mcp:write',
  'mcp:admin',
  'profile:read',
  'connections:token',
  ...HUMAN_MINTED_PAT_SCOPES,
] as const;

/**
 * The PAT scopes a connected app, a token, or a token-derived session may mint,
 * and only those its own token already holds: a minted PAT is never wider than
 * the token minting it (`mcp:admin` implies `mcp:write` implies `mcp:read`). A
 * token-derived session records no scopes, so it holds only the defaults. Every
 * other PAT scope (`mcp:admin` and the human-minted ones) needs an owner/admin
 * web session from a browser sign-in.
 */
export const CONNECTED_APP_PAT_SCOPES = [
  'mcp:read',
  'mcp:write',
  'profile:read',
  'connections:token',
] as const;

/**
 * The least-privilege scope a token must carry to fetch a managed connector's
 * access token via POST /oauth/connection-token.
 *
 * It is granted ONLY on an explicitly approved device-code grant, and
 * only when that grant EXPLICITLY REQUESTS it (the CLI now includes
 * `connections:token` in the scope it sends to the device-authorization
 * endpoint; see `packages/cli/src/internal/oauth.ts`). The device-approve
 * handler grants exactly the requested scope — it is NOT auto-appended.
 *
 * It is NEVER granted on the generic authorization-code consent path (the one
 * arbitrary third-party MCP clients use — Claude Desktop, Cursor, …), and it is
 * never silently widened onto any device client that did not request it. A
 * non-interactive PAT (`lobu token create`) likewise does NOT get it by
 * default; it must be requested explicitly (`--scope connections:token`). This
 * keeps a broad `mcp` CI PAT — or any DCR-registered device client — from
 * minting managed-connection tokens, so the endpoint gate stays meaningful.
 */
export const CONNECTIONS_TOKEN_SCOPE = 'connections:token';

/**
 * The scopes an MCP host should ask for when it connects.
 *
 * A host may call /oauth/userinfo before it initializes MCP, so identity has
 * to ride the connection request. Not every host builds that request from
 * discovery — some ask only for what the resource states it needs — so
 * `profile:read` is advertised on the bearer challenge and on published tool
 * metadata too, not just in `scopes_supported`.
 *
 * This shapes the REQUEST only: consent and issuance still grant exactly the
 * permissions that were explicitly requested, and no existing token is widened.
 */
export function getMcpConnectionScopes(scopes: readonly string[]): string[] {
  return [...new Set([...scopes, 'profile:read'])];
}

/** A replacement grant must retain public scopes without advertising device-only permissions. */
export function mcpUpgradeScope(scopes: readonly string[] | null | undefined, required: string): string {
  return [...new Set([...(scopes ?? []).filter(scope => DISCOVERY_SCOPES.includes(scope)), required])].join(' ');
}

/** Default scopes as a space-separated string (for OAuth params) */
export const DEFAULT_SCOPES_STRING = DEFAULT_SCOPES.join(' ');

const MCP_SCOPE_RANK = new Map<string, number>([
  ['mcp:read', 0],
  ['mcp:write', 1],
  ['mcp:admin', 2],
]);

/**
 * Normalize a requested scope string and reject unknown values at the OAuth
 * boundary. Unknown scopes used to survive storage and disappear only when a
 * token was used, which made consent promise access the token did not carry.
 */
export function normalizeOAuthScopeRequest(
  scope: string | undefined | null,
  allowedScopes: readonly string[] = AVAILABLE_SCOPES
): string | null {
  const normalized = normalizeScopeList(scope);
  if (normalized.length === 0) return null;
  const allowed = new Set(allowedScopes);
  if (normalized.some((value) => !allowed.has(value))) return null;
  return normalized.join(' ');
}

/**
 * True when a consent-time scope choice is no more powerful than the original
 * request. MCP scopes are hierarchical: admin includes write and read, while
 * write includes read. Non-MCP capabilities must be exact requested members.
 */
export function isOAuthScopeGrantWithinRequest(
  requestedScope: string | undefined | null,
  grantedScope: string | undefined | null
): boolean {
  const requested = normalizeScopeList(requestedScope);
  const granted = normalizeScopeList(grantedScope);
  if (requested.length === 0 || granted.length === 0) return false;

  const available = new Set<string>(AVAILABLE_SCOPES);
  if (requested.some((scope) => !available.has(scope))) return false;
  if (granted.some((scope) => !available.has(scope))) return false;

  const highestMcpRank = (scopes: readonly string[]) => {
    let rank = -1;
    for (const scope of scopes) {
      const candidate = MCP_SCOPE_RANK.get(scope);
      if (candidate !== undefined && candidate > rank) rank = candidate;
    }
    return rank;
  };

  if (highestMcpRank(granted) > highestMcpRank(requested)) return false;
  const requestedSet = new Set(requested);
  return granted.every((scope) => MCP_SCOPE_RANK.has(scope) || requestedSet.has(scope));
}

/** Persist MCP grants in the same explicit hierarchy the UI displays. */
export function canonicalizeOAuthScopeGrant(scope: string): string {
  const normalized = normalizeScopeList(scope);
  const highestMcpRank = normalized.reduce((rank, value) => {
    const candidate = MCP_SCOPE_RANK.get(value);
    return candidate === undefined ? rank : Math.max(rank, candidate);
  }, -1);
  const mcpScopes = [
    ...(highestMcpRank >= 0 ? ['mcp:read'] : []),
    ...(highestMcpRank >= 1 ? ['mcp:write'] : []),
    ...(highestMcpRank >= 2 ? ['mcp:admin'] : []),
  ];
  const nonMcpScopes = normalized.filter((value) => !MCP_SCOPE_RANK.has(value));
  return [...mcpScopes, ...nonMcpScopes].join(' ');
}

/**
 * Drop device-flow-only scopes from a client-supplied scope string.
 *
 * Defense in depth BEHIND the authorization request, which now rejects these
 * outright (see {@link narrowAuthorizationCodeScopes}). The remaining callers
 * take a scope the client controls after that gate — the consent submission
 * body, and an authorization code minted before the gate existed — where
 * stripping keeps the grant public without failing a flow the user already
 * completed.
 */
export function stripNonPublicOAuthScopes(scope: string | undefined | null): string {
  return (scope || '')
    .split(/\s+/)
    .map((value) => value.trim())
    .filter(Boolean)
    .filter((s) => !(NON_PUBLIC_OAUTH_SCOPES as readonly string[]).includes(s))
    .join(' ');
}

/**
 * The scopes a dynamically-registered client may be REGISTERED with.
 *
 * A DCR client treats the registration response as the contract it will be held
 * to: it asks the authorization endpoint for exactly what it registered, and a
 * strict one (Slack) refuses the whole connection when the issued token carries
 * less. So registration must never echo a scope the client's own grant types
 * can never be granted — that mints a client permanently stuck asking for
 * something every authorization will strip, and re-registration is the only
 * escape (see the `narrowAuthorizationCodeScopes` note).
 *
 * The device-code grant is the only flow where NON_PUBLIC_OAUTH_SCOPES are
 * grantable, and the issuing grant type — not client-supplied name or software
 * metadata — is the enforceable boundary, so it is the only input here.
 */
export function registrableScopesFor(supportsDeviceCodeGrant: boolean): readonly string[] {
  return supportsDeviceCodeGrant ? AVAILABLE_SCOPES : DISCOVERY_SCOPES;
}

export type AuthorizationCodeScopeResult =
  | { scope: string }
  | { error: 'non_public'; scopes: string[] }
  | { error: 'empty' };

/**
 * Narrow an authorization-code scope request, REJECTING device-flow-only scopes
 * instead of dropping them.
 *
 * Unknown scopes are still dropped — see {@link filterRequestedScopes} for why
 * that tolerance is deliberate. But `device_worker:run` / `connections:token`
 * are OUR names, and a client asking for one on this flow is asking for
 * something the consent path will never grant. Reducing that silently returns a
 * valid 200 with a narrower token, which an all-or-nothing client rejects
 * client-side without ever calling the resource — so it never gets the 401 that
 * would make it re-read discovery and re-register. The connection wedges with
 * every server-side hop reporting success.
 *
 * Failing loudly costs an all-or-nothing client nothing — it was already
 * broken — and turns a silent wedge into one `invalid_scope` line naming the
 * scope. The tradeoff is deliberate: a TOLERANT client still holding a
 * pre-#1901 registration used to complete authorization at the reduced scope
 * and now gets a 400 until it re-registers. Both kinds are asking for a scope
 * this flow will never issue, so both are told so rather than one being
 * quietly served something other than what it asked for.
 *
 * Measured before shipping: across every authorization-code client registered
 * before #1901 that issued a token in the preceding 30 days, no issued token
 * carried a non-public scope — so no tolerant client was live to strand.
 *
 * Returns the narrowed scope, or the reason it is an `invalid_scope`.
 */
export function narrowAuthorizationCodeScopes(
  scope: string | undefined | null
): AuthorizationCodeScopeResult {
  const nonPublic = normalizeScopeList(scope).filter((value) =>
    (NON_PUBLIC_OAUTH_SCOPES as readonly string[]).includes(value)
  );
  if (nonPublic.length > 0) return { error: 'non_public', scopes: nonPublic };
  const narrowed = filterRequestedScopes(scope, DISCOVERY_SCOPES);
  return narrowed ? { scope: narrowed } : { error: 'empty' };
}

/**
 * Narrow an UNTRUSTED client's requested scope to what it may receive,
 * dropping anything else. The tolerant counterpart to
 * {@link normalizeOAuthScopeRequest}, and deliberately the same shape so the
 * choice between them is the only difference at a call site.
 *
 * Unknown scopes are IGNORED, not rejected. RFC 6749 §3.3 permits either, but
 * the clients on these endpoints are strangers: registration is open (DCR),
 * and Slack, Claude Desktop and Cursor all append standard OIDC scopes
 * (`openid`, `email`, `profile`, `offline_access`) that Lobu has never issued.
 * Failing a whole authorization over one unrecognized value breaks the
 * integration outright, where narrowing it just grants less. Dropping a scope
 * is never a privilege risk — the user still consents to what remains.
 *
 * Reject instead for scope strings WE generate (the consent form), where an
 * unknown value is a real error rather than someone else's dialect.
 *
 * Returns null only when nothing requested is grantable, a genuine
 * `invalid_scope`.
 */
export function filterRequestedScopes(
  scope: string | undefined | null,
  allowedScopes: readonly string[] = AVAILABLE_SCOPES
): string | null {
  const requested = normalizeScopeList(scope);
  if (requested.length === 0) return null;
  const allowed = new Set<string>(allowedScopes);
  const kept = requested.filter((value) => allowed.has(value));
  return kept.length > 0 ? kept.join(' ') : null;
}

/**
 * Strip `mcp:admin` from a requested scope string when the user is not an
 * owner/admin of the target org. The runtime tool-access checks reject
 * admin-tier actions for non-admins anyway, so filtering at consent makes
 * the stored token scope match the user's actual privileges and avoids
 * a confusing "reconnect with admin access" error after grant.
 *
 * Returns `null` when the caller requested at least one scope but role-based
 * filtering removed all of them. The caller must reject the request with
 * `invalid_scope` (RFC 6749 §4.1.2.1) — silently persisting an empty grant
 * is unsafe because downstream parsing treats null/empty stored scope as the
 * default scope set, which would unintentionally widen privileges.
 */
export function filterScopeByRole(
  scope: string | undefined | null,
  memberRole: string | null
): string | null {
  const requested = (scope || '')
    .split(' ')
    .map((value) => value.trim())
    .filter(Boolean);
  const isAdmin = memberRole === 'owner' || memberRole === 'admin';
  const granted = isAdmin ? requested : requested.filter((s) => s !== 'mcp:admin');
  if (requested.length > 0 && granted.length === 0) {
    return null;
  }
  return granted.join(' ');
}

export function normalizeScopeList(value: unknown): string[] {
  const raw = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value
          .split(/[\s,]+/)
          .map((part) => part.trim())
          .filter(Boolean)
      : [];

  return Array.from(
    new Set(raw.filter((scope): scope is string => typeof scope === 'string').map((s) => s.trim()))
  ).filter(Boolean);
}

function equivalentScopes(scope: string): string[] {
  switch (scope) {
    case 'email':
    case 'https://www.googleapis.com/auth/userinfo.email':
      return ['email', 'https://www.googleapis.com/auth/userinfo.email'];
    case 'profile':
    case 'https://www.googleapis.com/auth/userinfo.profile':
      return ['profile', 'https://www.googleapis.com/auth/userinfo.profile'];
    default:
      return [scope];
  }
}

/**
 * A stored grant's scopes, counting OIDC `offline_access` when the connector
 * declares it and the grant holds a refresh token. The refresh token is the
 * evidence of that scope: Microsoft's identity platform issues one but omits
 * `offline_access` from the token response's `scope`, so the recorded string
 * alone never satisfies a connector that requires it. Undeclared, it is not
 * added: providers such as Google issue refresh tokens without that scope and
 * reject it when a reconnect requests it back.
 */
export function withOfflineAccessEvidence(
  scopes: string[],
  hasRefreshToken: boolean,
  declaredScopes: readonly string[]
): string[] {
  return hasRefreshToken &&
    declaredScopes.includes('offline_access') &&
    !scopes.includes('offline_access')
    ? [...scopes, 'offline_access']
    : scopes;
}

export function hasAllScopes(granted: Iterable<string>, required: Iterable<string>): boolean {
  const grantedSet = new Set<string>();
  for (const scope of granted) {
    const normalized = scope.trim();
    if (!normalized) continue;
    for (const equivalent of equivalentScopes(normalized)) {
      grantedSet.add(equivalent);
    }
  }
  for (const scope of required) {
    const normalized = scope.trim();
    if (!normalized) continue;
    if (!grantedSet.has(normalized)) return false;
  }
  return true;
}

export function readRequestedScopesFromAuthData(
  authData: Record<string, unknown> | null | undefined
): string[] {
  return normalizeScopeList(authData?.requested_scopes);
}

export function readGrantedScopesFromAuthData(
  authData: Record<string, unknown> | null | undefined
): string[] {
  return normalizeScopeList(authData?.granted_scopes);
}

export function mergeOAuthScopeAuthData(
  authData: Record<string, unknown> | null | undefined,
  params: {
    requestedScopes?: string[] | null;
    grantedScopes?: string[] | null;
    identity?: Record<string, unknown> | null;
  }
): Record<string, unknown> {
  return {
    ...(authData ?? {}),
    ...(params.requestedScopes
      ? { requested_scopes: normalizeScopeList(params.requestedScopes) }
      : {}),
    ...(params.grantedScopes ? { granted_scopes: normalizeScopeList(params.grantedScopes) } : {}),
    ...(params.identity ? { identity: params.identity } : {}),
  };
}

export function getFeedRequiredScopes(
  feedsSchema: Record<string, unknown> | null | undefined,
  feedKey: string
): string[] {
  if (!feedsSchema || typeof feedsSchema !== 'object' || Array.isArray(feedsSchema)) return [];
  const byKey = (feedsSchema as Record<string, Record<string, unknown>>)[feedKey];
  if (byKey && typeof byKey === 'object') {
    return normalizeScopeList(byKey.requiredScopes);
  }

  for (const value of Object.values(feedsSchema as Record<string, Record<string, unknown>>)) {
    if (value && typeof value === 'object' && value.key === feedKey) {
      return normalizeScopeList((value as Record<string, unknown>).requiredScopes);
    }
  }

  return [];
}

/**
 * Union of every feed entry's requiredScopes in a connector feeds_schema.
 * Covers both the keyed-object shape (`{ items: { requiredScopes } }`) and
 * list entries carrying a `key` field.
 */
export function collectFeedRequiredScopes(feedsSchema: unknown): string[] {
  if (!feedsSchema || typeof feedsSchema !== 'object') return [];
  const out: string[] = [];
  for (const value of Object.values(feedsSchema as Record<string, unknown>)) {
    if (value && typeof value === 'object') {
      out.push(...normalizeScopeList((value as Record<string, unknown>).requiredScopes));
    }
  }
  return Array.from(new Set(out));
}

export interface OAuthMethodScopes {
  loginScopes?: unknown;
  requiredScopes?: unknown;
  optionalScopes?: unknown;
}

/**
 * Every scope a connector's OAuth method declares for itself: login, required
 * and optional scopes plus each feed's `requiredScopes`, deduped in
 * declaration order. Social-login provisioning, grant reconciliation and
 * reconnect selection each test scopes against this one set (under their own
 * membership rule, such as alias equivalence or the isolated-account bypass)
 * instead of deriving it by hand.
 */
export function declaredOAuthScopes(
  method: OAuthMethodScopes | null | undefined,
  feedsSchema: unknown
): string[] {
  return normalizeScopeList([
    ...normalizeScopeList(method?.loginScopes),
    ...normalizeScopeList(method?.requiredScopes),
    ...normalizeScopeList(method?.optionalScopes),
    ...collectFeedRequiredScopes(feedsSchema),
  ]);
}

export interface ReconnectScopeSelection {
  /** Scopes to request: manifest + honored asks + preserved declared history. */
  requestedScopes: string[];
  /**
   * Historical scopes omitted from this request because nothing declares
   * them anymore. Omitted from the request, not revoked at the provider.
   */
  droppedHistoricalScopes: string[];
}

/**
 * Reconnect scope selection: re-request the current manifest and explicitly
 * asked optionals, preserve historical scopes only where something still
 * declares them (method login/required/optional or any feed requirement),
 * and report the rest as dropped from the request. The provider determines
 * the resulting grant; this selection does not revoke scopes itself.
 */
export function selectReconnectOAuthScopes(params: {
  method: OAuthMethodScopes | null | undefined;
  feedsSchema?: unknown;
  historicalScopes?: unknown;
  requestedScopes?: unknown;
}): ReconnectScopeSelection {
  const manifest = [
    ...normalizeScopeList(params.method?.loginScopes),
    ...normalizeScopeList(params.method?.requiredScopes),
  ];
  const optionalSet = new Set(normalizeScopeList(params.method?.optionalScopes));
  const explicit = normalizeScopeList(params.requestedScopes).filter((scope) => optionalSet.has(scope));
  const declared = new Set(declaredOAuthScopes(params.method, params.feedsSchema));
  const history = normalizeScopeList(params.historicalScopes);
  const requested = [...new Set([...manifest, ...explicit, ...history.filter((scope) => declared.has(scope))])];
  const requestedSet = new Set(requested);
  return {
    requestedScopes: requested,
    droppedHistoricalScopes: history.filter((scope) => !requestedSet.has(scope)),
  };
}

/**
 * Whether a bearer credential may be turned into a full web session.
 *
 * A web session carries everything the user can do in the browser, so only a
 * credential that already holds `mcp:admin` qualifies, and only from a flow
 * whose holder signed in as the user: a PAT or a device-code grant.
 * Device-code provenance does not establish first-party client identity
 * (registration is open), and the resulting session does not keep the
 * credential's workspace limits.
 */
export function canMintWebSession(
  authInfo: Pick<AuthInfo, 'scopes' | 'tokenType' | 'authorizationGrantType'>
): boolean {
  return (
    authInfo.scopes.includes('mcp:admin') &&
    (authInfo.tokenType === 'pat' || authInfo.authorizationGrantType === 'device_code')
  );
}

/**
 * `session.userAgent` of every web session minted from a bearer credential
 * (the {@link canMintWebSession} exchanges, the Chrome sibling session, and a
 * session re-exchanged from one of those) instead of an interactive sign-in.
 * Better Auth writes `userAgent` only when it creates the row, and
 * `/update-session` cannot set it (it accepts declared additional fields only),
 * so the mark lasts for the session's life.
 */
export const TOKEN_DERIVED_SESSION_USER_AGENT = 'lobu-token-exchange';

const PAT_SESSION_PREFIX = `${TOKEN_DERIVED_SESSION_USER_AGENT}:`;

export function patPrincipalFromSession(session: { userAgent?: string | null } | null | undefined): string | null {
  const origin = session?.userAgent;
  if (!origin?.startsWith(PAT_SESSION_PREFIX)) return null;
  const principal = origin.slice(PAT_SESSION_PREFIX.length);
  return /^pat:[1-9][0-9]*$/.test(principal) ? principal : null;
}

/**
 * The PAT principal a web session minted from this bearer must keep, so the
 * token's caller allowlist still applies to the session. Every bearer-to-session
 * mint derives it here.
 */
export function patPrincipalOfBearer(authInfo: Pick<AuthInfo, 'tokenType' | 'appPrincipalId'>): string | null {
  return authInfo.tokenType === 'pat' ? authInfo.appPrincipalId ?? null : null;
}

export function tokenDerivedSessionUserAgent(patPrincipalId?: string | null): string {
  return patPrincipalId ? `${PAT_SESSION_PREFIX}${patPrincipalId}` : TOKEN_DERIVED_SESSION_USER_AGENT;
}

/**
 * Whether a web session came from a bearer credential rather than a person
 * signing in. Such a session may do what the credential's user can do in the
 * browser, but may not make human-only decisions or mint
 * {@link HUMAN_MINTED_PAT_SCOPES}: exchanging a credential does not turn its
 * holder into an interactive person.
 */
export function isTokenDerivedSession(
  session: { userAgent?: string | null } | null | undefined
): boolean {
  return session?.userAgent === TOKEN_DERIVED_SESSION_USER_AGENT || patPrincipalFromSession(session) !== null;
}
