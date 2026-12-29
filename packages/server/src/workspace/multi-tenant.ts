import {
  looksLikeWorkerToken,
  verifyGatewayMcpToken,
  verifyWorkerToken,
} from '@lobu/core';
import { getAuthConfig as getAuthConfigFromEnv } from '../auth/config';
import { createAuth } from '../auth/index';
import { OAuthProvider } from '../auth/oauth/provider';
import { formatUngrantedMemberMessage } from '../auth/oauth/workspace-grants';
import {
  buildMcpBearerChallenge,
  getMcpResourceForRequest,
  isBareResourceOfWorkspaceRequest,
  publicMcpRequestUrl,
} from '../auth/oauth/resource-indicator';
import type { AuthInfo } from '../auth/oauth/types';
import { recordAuthRejection } from '../auth/span-attributes';
import { PersonalAccessTokenService } from '../auth/tokens';
import { isPublicReadable, publicToolDenial } from '../auth/tool-access';
import { getDb } from '../db/client';
import { AUTOMATION_RUN_SOURCE } from '../gateway/automation-run-session';
import { getRevokedTokenStore } from '../gateway/auth/revoked-token-store';
import {
  CHAT_SENDER_NOT_LINKED,
  chatTurnAccessOf,
  chatTurnReachesSenderWorkspaces,
} from '../gateway/orchestration/chat-turn-actor';
import { resolveRestToolGetRoute } from '../http/rest-tool-routes';
import type { Env } from '../index';
import { agentTurnIdentityFromClaims } from '../tools/turn-write-idempotency';
import { checkApplyPause } from '../utils/deployment-pause';
import logger from '../utils/logger';
import { getConfiguredPublicOrigin } from '../utils/public-origin';
import type {
  AuthConfigData,
  HonoContext,
  OrgInfo,
  ResolveAuthNext,
  ResolvedOwner,
  WorkspaceProvider,
} from './types';
import {
  listedPublicOrganizationSql,
  listedPublicOrganizationsParam,
} from './discoverable-workspaces';
import { listManagedAuthConnectorOffers } from './managed-auth-discovery';
import { organizationLiveSql } from './deletion-state';
import { getLiveOrganizationSlug } from './organization-slug';
import { resolveSession, sessionCookieCandidates } from '../auth/resolve-session';
import { confinedWorkspaceOf, needsCompanySignIn, noteTokenHolder, roleForRequest } from '../auth/sso/access';

/**
 * Path namespaces that don't carry an org context. Authenticated requests to
 * these resolve to "authenticated user, no active org" instead of failing on
 * a missing orgSlug. The bare `/mcp` endpoint is handled separately because
 * it's an exact-match, not a prefix.
 *
 * `/api/workers/` is here because device workers (Lobu for Mac/iPhone) poll
 * those endpoints with a user token that may not be bound to any org — the
 * `/api/workers/*` middleware in index.ts does the per-endpoint authz and
 * falls back to the user's personal org.
 */
const UNSCOPED_PATH_PREFIXES = ['/mcp/', '/api/me/', '/api/workers/'];

/**
 * Authorization decisions must be fresh across replicas. A process-local role
 * cache lets a member removed on pod A keep their prior authority on pod B
 * until the TTL expires, so every authorization boundary reads Postgres.
 * A workspace with a pending deletion grants no role to anyone. When `userId`
 * is the person behind this request, how they signed in can withhold the role
 * (`auth/sso/access.ts`).
 */
export async function getMembershipRole(
  organizationId: string,
  userId: string | null
): Promise<string | null> {
  if (!userId) return null;
  const sql = getDb();
  const rows = await sql`
      SELECT m.role, o."ssoRequiredAt" FROM "member" m
      JOIN organization o ON o.id = m."organizationId"
      WHERE m."organizationId" = ${organizationId} AND m."userId" = ${userId}
        AND ${sql.unsafe(organizationLiveSql('o'))}
      LIMIT 1
    `;
  if (rows.length === 0) return null;
  return roleForRequest({
    organizationId,
    userId,
    role: rows[0].role as string,
    ssoRequired: rows[0].ssoRequiredAt !== null,
  });
}

/**
 * The caller's default workspace: their oldest live membership that this
 * sign-in opens. Read from Postgres on every call; a per-replica cache would
 * keep serving a workspace after its deletion was requested, or after the
 * member was removed, on every other replica.
 */
export async function resolveDefaultOrgId(userId: string): Promise<string | null> {
  const rows = await getDb()<{ organization_id: string }>`
    SELECT m."organizationId" AS organization_id
    FROM "member" m
    WHERE m."userId" = ${userId}
    ORDER BY m."createdAt" ASC
  `;
  for (const { organization_id } of rows) {
    if (await getMembershipRole(organization_id, userId)) return organization_id;
  }
  return null;
}

/**
 * Fresh org lookup by slug. Visibility is authorization state: caching it in a
 * replica could keep a newly-private workspace publicly readable.
 */
export async function getOrgBySlug(
  slug: string
): Promise<{ id: string; visibility: string } | null> {
  const sql = getDb();
  const rows = await sql`
      SELECT o.id, o.visibility FROM "organization" o
      WHERE o.slug = ${slug} AND ${sql.unsafe(organizationLiveSql('o'))}
      LIMIT 1
    `;
  if (rows.length === 0) return null;
  return {
    id: rows[0].id as string,
    visibility: (rows[0].visibility as string) ?? "private",
  };
}

/// Bootstrap identity constants — must match the constants in
/// `packages/server/src/embedded-runtime.ts` (BOOTSTRAP_USER_ID + BOOTSTRAP_ORG_ID).


export class MultiTenantProvider implements WorkspaceProvider {
  async init(): Promise<void> {
    if (!process.env.DATABASE_URL) {
      throw new Error('DATABASE_URL is required');
    }
    logger.info('[MultiTenantProvider] Initialized');
  }

  async resolveAuth(c: HonoContext, next: ResolveAuthNext): Promise<Response | undefined> {
    const authHeader = c.req.header('Authorization');
    const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
    const sql = getDb();
    const baseUrl = getConfiguredPublicOrigin() ?? new URL(c.req.url).origin;
    const requestPath = new URL(c.req.url).pathname;
    const isMcpRoute = requestPath === '/mcp' || requestPath.startsWith('/mcp/');
    const bearerChallenge = (error?: string) =>
      isMcpRoute
        ? buildMcpBearerChallenge(publicMcpRequestUrl(c.req.raw), error)
        : `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"${
            error ? `, error="${error}"` : ''
          }`;
    // Routes that don't carry an org context resolve to "authenticated user,
    // no active org" instead of failing on a missing orgSlug. Two cases today:
    //   - the bare /mcp endpoint (MCP discovery / initialization)
    //   - the user-scoped /api/me/* namespace (current user's accounts,
    //     devices, web-session handoff, etc.)
    const isUnscopedRoute =
      UNSCOPED_PATH_PREFIXES.some((prefix) => requestPath.startsWith(prefix)) ||
      requestPath === '/mcp';
    // Account-wide data, which company sign-in may not read. The device and
    // activity routes stay open: their handlers limit themselves to one workspace.
    const isAccountRoute =
      requestPath.startsWith('/api/me/') &&
      requestPath !== '/api/me/clients/activity-scopes' &&
      requestPath !== '/api/me/devices' &&
      !requestPath.startsWith('/api/me/devices/');
    const accountRouteRefused = () =>
      c.json(
        {
          error: 'forbidden',
          error_description: 'Company sign-in opens only its own workspace. Sign in to your Lobu account to use this.',
        },
        403
      );
    const requestedOrgSlug = c.req.param('orgSlug') || c.get('subdomainOrg') || null;
    const requestedToolName = c.req.param('toolName') || null;
    const organizationNotFound = () =>
      c.json(
        {
          error: 'invalid_request',
          error_description: `Organization '${requestedOrgSlug}' not found`,
        },
        404
      );
    const oauthWorkspaceUnavailable = (
      description = 'Workspace is not available for this authorization'
    ) =>
      c.json(
        {
          error: 'forbidden',
          error_description: description,
        },
        403
      );

    c.set('mcpAuthInfo', null);
    c.set('mcpIsAuthenticated', false);
    c.set('organizationId', null);
    c.set('memberRole', null);
    c.set('user', null);
    c.set('session', null);
    c.set('authSource', null);

    let requestedOrgId: string | null = null;
    let requestedOrgVisibility: string | null = null;
    let requestedOrgMissing = false;
    if (requestedOrgSlug) {
      const orgResult = await sql`
        SELECT o.id, o.visibility FROM "organization" o
        WHERE o.slug = ${requestedOrgSlug}
          AND ${sql.unsafe(organizationLiveSql('o'))}
        LIMIT 1
      `;
      if (orgResult.length === 0) {
        requestedOrgMissing = true;
      } else {
        requestedOrgId = orgResult[0].id as string;
        requestedOrgVisibility = (orgResult[0].visibility as string) ?? 'private';
      }
    }

    // Preserve the existing named 404 for anonymous, session, PAT, and worker
    // callers. OAuth is the exception: authenticate it below before answering
    // so an access token cannot distinguish a guessed private workspace slug
    // from a nonexistent one. Tokens with a non-OAuth envelope are safe to
    // classify here; opaque bearer/session tokens fall through to verification.
    if (
      requestedOrgMissing &&
      (!bearerToken || bearerToken.startsWith('owl_pat_') || looksLikeWorkerToken(bearerToken))
    ) {
      recordAuthRejection('workspace_not_found', c.req.raw);
      return organizationNotFound();
    }

    /** Apply the existing public-read policy to a declared fixed-action GET. */
    function canAccessPublicOrgRestRoute(): boolean {
      if (c.req.method.toUpperCase() !== 'GET') return false;
      const declared = resolveRestToolGetRoute(c);
      if (!declared) return false;
      return isPublicReadable(declared.tool, { action: declared.action });
    }

    async function canAccessPublicOrgRequest(): Promise<boolean> {
      if (isMcpRoute) return false;
      if (canAccessPublicOrgRestRoute()) return true;
      if (!requestedToolName) return false;
      if (!['POST', 'PUT', 'PATCH'].includes(c.req.method.toUpperCase())) return false;

      const contentType = c.req.header('content-type') || '';
      if (!contentType.toLowerCase().includes('application/json')) return false;

      try {
        const payload = await c.req.raw.clone().json();
        const args =
          payload && typeof payload === 'object' && !Array.isArray(payload)
            ? (payload as Record<string, unknown>)
            : {};
        return isPublicReadable(requestedToolName, args);
      } catch {
        return false;
      }
    }

    const allowOrgLevelPublicRead =
      requestedOrgVisibility === 'public' && (await canAccessPublicOrgRequest());

    const allowAnonymousPublicOrgMcp = isMcpRoute && requestedOrgVisibility === 'public';

    async function setContextAndContinue(
      overrides: Partial<{
        mcpAuthInfo: AuthInfo | null;
        mcpIsAuthenticated: boolean;
        organizationId: string | null;
        memberRole: string | null;
        user: unknown;
        session: unknown;
        authSource: 'session' | 'pat' | 'oauth' | null;
      }>
    ): Promise<Response | undefined> {
      if (overrides.mcpAuthInfo !== undefined) c.set('mcpAuthInfo', overrides.mcpAuthInfo);
      if (overrides.mcpIsAuthenticated !== undefined)
        c.set('mcpIsAuthenticated', overrides.mcpIsAuthenticated);
      if (overrides.organizationId !== undefined) c.set('organizationId', overrides.organizationId);
      if (overrides.memberRole !== undefined) c.set('memberRole', overrides.memberRole);
      if (overrides.user !== undefined) c.set('user', overrides.user as any);
      if (overrides.session !== undefined) c.set('session', overrides.session as any);
      if (overrides.authSource !== undefined) c.set('authSource', overrides.authSource);
      // Promotions pause, enforced at the ONE point every authenticated request
      // passes through. `lobu apply` mutates config across a dozen-plus
      // endpoints spread over the tool proxy and several routers; gating them
      // individually guarantees the next one added misses it, and gating the
      // deployment SUMMARY route enforces nothing (it is written after the
      // mutations, and the CLI swallows its failure). Sitting here means a
      // route added later is covered by construction — a route that skips this
      // funnel resolves no org at all, and `getBlockingPause` treats that as
      // ungated.
      //
      // Ordered cheapest-first: the header read costs a map lookup and is absent
      // on every request that is not part of an apply run, so nothing outside
      // `lobu apply` ever reaches the query.
      const pauseApplyId = c.req.header('x-lobu-apply-id');
      if (pauseApplyId) {
        const blocked = await checkApplyPause(c, pauseApplyId, requestedToolName);
        if (blocked) return blocked;
      }

      // The cb (workers/* gating mw) may return a Response to short-circuit;
      // Hono's plain `Next` returns void. `next()` resolves to one of those —
      // pass it back to the caller so a short-circuit Response actually
      // reaches Hono compose and gets installed as c.res. See Bug B fix doc.
      return (await next()) ?? undefined;
    }

    // 1) Worker-token direct-auth for the in-process lobu-memory MCP. The
    // gateway narrows a verified worker token to the server-only gateway-mcp
    // kind before forwarding internally, and stamps the internal header. Tool
    // calls reach that forwarding step only after pre-tool policy.
    // Spawned Automation CLIs instead use their signed automation-run source
    // without that header. Ordinary worker tokens are rejected on both paths;
    // non-worker bearers still fall through to PAT, OAuth, or session auth.
    const directAuthHeader = c.req.header('x-lobu-memory-direct-auth') === '1';
    const directAuthBearer = bearerToken && isMcpRoute ? bearerToken : null;
    const gatewayMcpTokenData =
      directAuthBearer && directAuthHeader && looksLikeWorkerToken(directAuthBearer)
        ? verifyGatewayMcpToken(directAuthBearer)
        : null;
    const workerTokenData =
      directAuthBearer && !gatewayMcpTokenData && looksLikeWorkerToken(directAuthBearer)
        ? verifyWorkerToken(directAuthBearer)
        : null;
    if (directAuthBearer && (directAuthHeader || workerTokenData)) {
      const tokenData = gatewayMcpTokenData ?? workerTokenData;
      if (!tokenData) {
        return c.json(
          { error: 'invalid_token', error_description: 'Invalid or expired worker token' },
          401,
          {
            'WWW-Authenticate': bearerChallenge('invalid_token'),
          }
        );
      }
      if (tokenData.jti && (await getRevokedTokenStore().isRevoked(tokenData.jti))) {
        return c.json(
          { error: 'invalid_token', error_description: 'Invalid or expired worker token' },
          401,
          {
            'WWW-Authenticate': bearerChallenge('invalid_token'),
          }
        );
      }
      if (!requestedOrgId) {
        return c.json(
          { error: 'invalid_request', error_description: 'Organization slug required in URL' },
          400
        );
      }
      if (!tokenData.organizationId) {
        return c.json(
          { error: 'invalid_token', error_description: 'Worker token missing organization context' },
          401,
          {
            'WWW-Authenticate': bearerChallenge('invalid_token'),
          }
        );
      }
      if (tokenData.organizationId !== requestedOrgId) {
        return c.json(
          {
            error: 'insufficient_scope',
            error_description: 'Worker token is not valid for this organization',
          },
          403
        );
      }
      if (!tokenData.agentId) {
        return c.json(
          { error: 'invalid_token', error_description: 'Worker token missing agent context' },
          401,
          {
            'WWW-Authenticate': bearerChallenge('invalid_token'),
          }
        );
      }
      // Per-run tokens minted server-side for a spawned local Automation CLI
      // are the only worker tokens allowed on this lane; a deployment's
      // ordinary worker token is not.
      const perRunCliSource = workerTokenData?.source === AUTOMATION_RUN_SOURCE;
      if (!gatewayMcpTokenData && !perRunCliSource) {
        return c.json(
          {
            error: 'insufficient_scope',
            error_description: 'Worker token is not scoped to direct MCP access',
          },
          403
        );
      }
      const agentRows = await sql`
        SELECT owner_user_id
        FROM agents
        WHERE id = ${tokenData.agentId}
          AND organization_id = ${requestedOrgId}
        LIMIT 1
      `;
      if (agentRows.length === 0) {
        return c.json(
          { error: 'insufficient_scope', error_description: 'Worker token is not valid for this organization' },
          403
        );
      }
      // Who the call acts as. A chat turn's authority is the `chatAccess` the
      // server signed at mint (gateway/orchestration/chat-turn-actor.ts),
      // never the agent owner, whose admin identity and private connections a
      // sender would otherwise borrow. A token with no tier fails closed as
      // reply-only. `actorUserId` is the verified Lobu auth subject, carried
      // separately from the platform-scoped `userId`: a linked member, or the
      // actor behind an admin-tools allowlist. Only headless turns, which have
      // no sender, keep the agent-owner attribution.
      const isAdminToolsTurn = !!tokenData.adminTools?.length;
      if (isAdminToolsTurn && !tokenData.actorUserId) {
        return c.json(
          { error: 'invalid_token', error_description: 'Worker token missing admin-tools actor' },
          401,
          {
            'WWW-Authenticate': bearerChallenge('invalid_token'),
          }
        );
      }
      const chatAccess = isAdminToolsTurn ? null : chatTurnAccessOf(tokenData);
      if (chatAccess === 'reply_only') {
        return c.json(
          { error: 'insufficient_scope', error_description: CHAT_SENDER_NOT_LINKED },
          403
        );
      }
      if (chatAccess === 'public_visitor') {
        // Exactly the anonymous public-workspace path at the end of this
        // middleware: no identity, public-readable tools only. Re-checked per
        // request, so an organization made private stops serving at once.
        if (!allowAnonymousPublicOrgMcp) {
          return c.json(
            { error: 'insufficient_scope', error_description: CHAT_SENDER_NOT_LINKED },
            403
          );
        }
        return setContextAndContinue({ organizationId: requestedOrgId, memberRole: null });
      }
      // An `org_shared` turn (a vouched unlinked sender, or a linked member in
      // a group conversation) has no user: the no-user principal sees
      // org-shared connections only, and writes run with an ordinary member's
      // role — never owner/admin. A linked member's id on such a token is
      // attribution only (`sourceContext.memberUserId` → run initiator_ref).
      const userless = chatAccess === 'org_shared';
      const directAuthUserId = userless
        ? null
        : chatAccess || isAdminToolsTurn
          ? (tokenData.actorUserId as string)
          : ((agentRows[0]?.owner_user_id as string | undefined) ?? tokenData.userId);
      // Re-read on every request, so a member removed after the token was
      // minted loses access at once rather than when the token expires. That
      // includes the member behind a group-conversation `org_shared` turn.
      const membershipUserId = directAuthUserId ?? (userless ? tokenData.actorUserId : undefined);
      const membershipRole = membershipUserId
        ? ((
            await sql`
              SELECT role
              FROM "member"
              WHERE "organizationId" = ${requestedOrgId}
                AND "userId" = ${membershipUserId}
              LIMIT 1
            `
          )[0]?.role as string | undefined)
        : undefined;
      const directAuthRole = userless ? (membershipUserId && !membershipRole ? undefined : 'member') : membershipRole;
      if (chatAccess) {
        // A chat sender acts with their OWN role; an ordinary member is
        // admitted and the tool layer caps them at member access.
        if (!directAuthRole) {
          return c.json(
            { error: 'insufficient_scope', error_description: CHAT_SENDER_NOT_LINKED },
            403
          );
        }
      } else if (!directAuthRole || !['owner', 'admin'].includes(directAuthRole)) {
        return c.json(
          { error: 'insufficient_scope', error_description: 'Agent owner is not an organization admin' },
          403
        );
      }
      return setContextAndContinue({
        mcpAuthInfo: {
          userId: directAuthUserId,
          organizationId: requestedOrgId,
          grantedOrganizationIds: [requestedOrgId],
          clientId: 'lobu-worker',
          scopes: ['mcp:read', 'mcp:write', 'mcp:admin'],
          expiresAt: Math.floor((tokenData.timestamp + 2 * 60 * 60 * 1000) / 1000),
          tokenType: 'pat',
          agentId: tokenData.agentId,
          sourceContext: {
            platform: tokenData.platform || undefined,
            conversationId: tokenData.conversationId || undefined,
            channelId: tokenData.channelId || undefined,
            teamId: tokenData.teamId || undefined,
            connectionId: tokenData.connectionId || undefined,
            userId: tokenData.userId || undefined,
            ...(userless && tokenData.actorUserId ? { memberUserId: tokenData.actorUserId } : {}),
            source: tokenData.source || undefined,
            ...(chatAccess ? { chatAccess } : {}),
            ...(tokenData.runId ? { turnRunId: tokenData.runId } : {}),
          },
          // Admin-tools allowlist rides the per-run worker token. Carried
          // through so the execute gate lets an admin-tools turn call its
          // allowlisted internal tools.
          adminTools: tokenData.adminTools ?? null,
          // A member's direct-message turn may name the sender's other
          // workspaces; each such call re-reads the membership there
          // (sandbox/client-sdk.ts resolveCrossOrgToolContext). The URL
          // workspace above stays the only one this request authenticates.
          chatSenderReach:
            chatAccess === 'member' && tokenData.agentId && chatTurnReachesSenderWorkspaces(tokenData)
              ? { homeOrganizationId: requestedOrgId, homeAgentId: tokenData.agentId }
              : null,
          // Signed side-effect mode: 'capture' turns every non-read SDK call
          // into a recorded no-op (see tools/sdk_run.ts).
          executionMode: tokenData.executionMode ?? null,
          captureIdentity: tokenData.executionMode === "capture" ? {
            organizationId: tokenData.organizationId, agentId: tokenData.agentId,
            conversationId: tokenData.conversationId, runId: tokenData.runId,
            automationRunId: tokenData.automationRunId,
          } : null,
          // The turn this credential was minted for, so a turn's writes can
          // derive a per-input-message idempotency key server-side.
          agentTurn: agentTurnIdentityFromClaims(tokenData),
        },
        mcpIsAuthenticated: true,
        organizationId: requestedOrgId,
        memberRole: directAuthRole,
        authSource: 'pat',
      });
    }

    // Worker tokens are valid only on MCP routes, so on every other route the
    // fall-through below is pure waste — an OAuth verify (a DB read) and a
    // session lookup that cannot succeed. Claiming the bearer on envelope
    // shape alone is safe: no other credential class can produce that shape,
    // since PATs carry an `owl_pat_` prefix, and OAuth access tokens and
    // Better Auth session tokens are base64url, which never emits `:`. A
    // forged or expired envelope lands on the same 401 the fall-through
    // would have returned.
    if (bearerToken && !isMcpRoute && looksLikeWorkerToken(bearerToken)) {
      return c.json(
        { error: 'invalid_token', error_description: 'Worker tokens are only valid on MCP routes' },
        401,
        { 'WWW-Authenticate': bearerChallenge('invalid_token') }
      );
    }

    // 2) Bearer token auth (PAT or OAuth)
    if (authHeader?.startsWith('Bearer ')) {
      const token = authHeader.slice(7);
      const isPat = token.startsWith('owl_pat_');
      const authInfo = isPat
        ? await new PersonalAccessTokenService(sql).verify(token)
        : await new OAuthProvider(sql, baseUrl).verifyAccessToken(token);

      if (!authInfo) {
        // Before this request was known to be OAuth, retain the legacy
        // unknown-workspace 404 for invalid and Better Auth bearer tokens.
        // Valid OAuth tokens take the indistinguishable grant-denial path
        // below.
        if (requestedOrgMissing) {
          recordAuthRejection('workspace_not_found', c.req.raw);
          return organizationNotFound();
        }

        // PATs are recognisable by their `owl_pat_` prefix — if one is sent
        // and verify fails, it's truly invalid, refuse fast. For everything
        // else (a bearer that's not a PAT and not an OAuth access token),
        // fall through to the session-cookie branch below: the bearer()
        // plugin will translate Authorization: Bearer <session-token> into
        // a session lookup, so menu-bar / CLI clients holding a session
        // token from POST /api/local-init resolve there.
        if (isPat) {
          recordAuthRejection('invalid_token', c.req.raw);
          return c.json(
            { error: 'invalid_token', error_description: 'Invalid or expired access token' },
            401,
            {
              'WWW-Authenticate': bearerChallenge('invalid_token'),
            }
          );
        }
        // Fall through — DO NOT return.
      } else {

      if (!authInfo.userId) {
        recordAuthRejection('token_missing_user', c.req.raw, authInfo);
        return c.json(
          { error: 'invalid_token', error_description: 'Token missing user context' },
          401
        );
      }

      noteTokenHolder(authInfo, (tx) => new OAuthProvider(tx, baseUrl).verifyAccessToken(token));
      if (isAccountRoute && (await confinedWorkspaceOf(authInfo.userId))) {
        return accountRouteRefused();
      }

      // Deleting a workspace detaches its PATs via ON DELETE SET NULL. A
      // detached PAT must not acquire another workspace from the request or
      // an existing MCP session. Legacy device grants still use the unscoped
      // account/worker endpoints, whose own middleware checks their scopes.
      if (isPat && !authInfo.organizationId && (requestedOrgId || isMcpRoute || !isUnscopedRoute)) {
        recordAuthRejection('pat_unscoped', c.req.raw, authInfo);
        return c.json(
          {
            error: 'invalid_token',
            error_description: 'PAT is not scoped to an organization — re-mint via `lobu token`',
          },
          401,
          { 'WWW-Authenticate': bearerChallenge('invalid_token') }
        );
      }

      // A token for the bare `/mcp` also covers the URL of a workspace it was
      // granted. Membership is still checked below. Tokens from the retired
      // default-workspace model stay refused, as they are on `/mcp`.
      const bareTokenCoversWorkspace =
        isMcpRoute &&
        !authInfo.organizationId &&
        requestedOrgId !== null &&
        (authInfo.grantedOrganizationIds ?? []).includes(requestedOrgId) &&
        isBareResourceOfWorkspaceRequest(authInfo.resource, publicMcpRequestUrl(c.req.raw));

      // Otherwise RFC 8707-bound OAuth tokens are valid only for the exact MCP
      // resource named during authorization and cannot be replayed against REST
      // routes. Legacy unbound tokens remain accepted for the device/CLI
      // compatibility flow, subject to their immutable workspace grant below.
      if (!isPat && authInfo.resource && !bareTokenCoversWorkspace) {
        const requestedResource = isMcpRoute
          ? getMcpResourceForRequest(publicMcpRequestUrl(c.req.raw))
          : null;
        if (!requestedResource || authInfo.resource !== requestedResource) {
          recordAuthRejection('resource_mismatch', c.req.raw, authInfo);
          return c.json(
            {
              error: 'invalid_token',
              error_description: 'Access token is bound to a different MCP resource',
            },
            401,
            { 'WWW-Authenticate': bearerChallenge('invalid_token') }
          );
        }
      }

      if (!isPat && requestedOrgMissing) {
        recordAuthRejection('workspace_not_found', c.req.raw, authInfo);
        return oauthWorkspaceUnavailable();
      }

      // Populate `user` for PAT/OAuth-bearer paths so REST routes that read
      // `c.get('user')` (e.g. POST /agents owner attribution) have a value.
      let bearerUser: { id: string; email: string; name: string; emailVerified: boolean } | null =
        null;
      const userRows = await sql`
        SELECT id, email, name, "emailVerified"
        FROM "user"
        WHERE id = ${authInfo.userId}
        LIMIT 1
      `;
      if (userRows.length > 0) {
        const row = userRows[0] as {
          id: string;
          email: string;
          name: string;
          emailVerified: boolean | string | number | null;
        };
        bearerUser = {
          id: row.id,
          email: row.email ?? '',
          name: row.name ?? '',
          emailVerified:
            typeof row.emailVerified === 'boolean'
              ? row.emailVerified
              : row.emailVerified === 't' ||
                row.emailVerified === 'true' ||
                row.emailVerified === 1,
        };
      }

      let effectiveOrgId = requestedOrgId;

      // Preserve explicit PAT, scoped OAuth, and device-worker bindings.
      // Ordinary bare OAuth has no organization binding; its target is resolved
      // from the immutable grant when a workspace operation is requested.
      if (authInfo.organizationId) {
        if (requestedOrgId && requestedOrgId !== authInfo.organizationId) {
          if (isPat) {
            recordAuthRejection('token_org_mismatch', c.req.raw, authInfo);
            return c.json(
              {
                error: 'forbidden',
                error_description: 'Token organization does not match URL organization',
              },
              403
            );
          }
          effectiveOrgId = requestedOrgId;
        } else {
          effectiveOrgId = authInfo.organizationId;
        }
      }

      if (!effectiveOrgId) {
        if (isUnscopedRoute) {
          return setContextAndContinue({
            mcpAuthInfo: authInfo,
            mcpIsAuthenticated: true,
            organizationId: null,
            memberRole: null,
            user: bearerUser,
            authSource: isPat ? 'pat' : 'oauth',
          });
        }
        return c.json(
          {
            error: 'invalid_request',
            error_description: 'Organization slug required in URL (e.g. /mcp/{org})',
          },
          400
        );
      }

      const oauthTargetGranted =
        isPat || (authInfo.grantedOrganizationIds ?? []).includes(effectiveOrgId);
      const role = await getMembershipRole(effectiveOrgId, authInfo.userId);
      const allowPublicOrgWithoutMembership =
        !role &&
        !bareTokenCoversWorkspace &&
        requestedOrgId === effectiveOrgId &&
        requestedOrgVisibility === 'public' &&
        isMcpRoute;

      if (!oauthTargetGranted && !allowPublicOrgWithoutMembership) {
        recordAuthRejection('workspace_not_granted', c.req.raw, authInfo);
        // A live member whose grant predates the membership gets the
        // re-consent fix. Everyone else keeps the answer an unknown slug
        // gets, so the grant gate never confirms a workspace exists.
        const memberSlug = role ? await getLiveOrganizationSlug(effectiveOrgId) : null;
        return memberSlug
          ? oauthWorkspaceUnavailable(formatUngrantedMemberMessage(memberSlug))
          : oauthWorkspaceUnavailable();
      }

      if (!role && !allowPublicOrgWithoutMembership) {
        recordAuthRejection('not_a_member', c.req.raw, authInfo);
        return c.json(
          {
            error: 'forbidden',
            error_description: !isPat
              ? 'Workspace is not available for this authorization'
              : 'Token owner is not a member of this organization',
          },
          403
        );
      }

      return setContextAndContinue({
        mcpAuthInfo: authInfo,
        mcpIsAuthenticated: true,
        organizationId: effectiveOrgId,
        memberRole: role,
        user: bearerUser,
        authSource: isPat ? 'pat' : 'oauth',
      });
      } // end of `else` branch (PAT/OAuth verify hit)
    }

    // 2) Session cookie auth (web app) — also handles
    //    `Authorization: Bearer <session-token>` via Better Auth's bearer
    //    plugin, which translates the header into a session lookup before
    //    `auth.api.getSession` runs below.
    // Lookup failures are server errors; only a missing session means anonymous.
    const candidates = sessionCookieCandidates(c.req.header('Cookie'));

    // A duplicated session cookie no longer decides anything — resolveSession
    // picks the live one regardless of order — but it still means the browser
    // is carrying a twin that should not exist, and it is otherwise invisible.
    // Log it so the source can be found. Why: auth/session-cookie-scope.ts.
    if (candidates.length > 1) {
      // Host and names both matter: the host says which origin planted the
      // twin, and the names say whether it is a second scope of one name or a
      // leftover of the other spelling — different causes, different fixes.
      logger.warn(
        `[MultiTenantProvider] ${candidates.length} session cookies in one request ` +
          `(host=${c.req.header('host') || 'unknown'}, names=${candidates
            .map((candidate) => candidate.name)
            .join(',')}) — resolving on merit, but the jar should be ` +
          'collapsed on next sign-in'
      );
    }

    // Session revocation is authorization state. Always ask Better Auth's
    // Postgres-backed store so a logout/revocation on another replica takes
    // effect on the next request here too.
    const auth = await createAuth(c.env);
    const session = await resolveSession(auth, c.req.raw.headers, { workspaceScoped: true });

    if (session?.user && session.session) {
      if (!requestedOrgId) {
        if (isUnscopedRoute) {
          if (isAccountRoute && (await confinedWorkspaceOf(session.session.userId))) {
            return accountRouteRefused();
          }
          return setContextAndContinue({
            mcpIsAuthenticated: true,
            organizationId: null,
            memberRole: null,
            user: session.user,
            session: session.session,
            authSource: 'session',
          });
        }
        return c.json(
          { error: 'invalid_request', error_description: 'Organization slug is required in URL' },
          400
        );
      }

      const role = await getMembershipRole(requestedOrgId, session.session.userId);
      if (role) {
        return setContextAndContinue({
          mcpIsAuthenticated: true,
          organizationId: requestedOrgId,
          memberRole: role,
          user: session.user,
          session: session.session,
          authSource: 'session',
        });
      }

      // Non-member: only allow through for public-readable endpoints
      if (!allowOrgLevelPublicRead && !allowAnonymousPublicOrgMcp) {
        if (await needsCompanySignIn(requestedOrgId, session.session.userId)) {
          return c.json(
            {
              error: 'sso_required',
              error_description: 'This workspace requires company sign-in.',
            },
            403
          );
        }
        return c.json(
          {
            error: 'forbidden',
            error_description: 'You are not a member of this organization',
          },
          403
        );
      }
      return setContextAndContinue({
        mcpIsAuthenticated: false,
        organizationId: requestedOrgId,
        memberRole: null,
        user: session.user,
        session: session.session,
        authSource: 'session',
      });
    }

    // If the client sent `Authorization: Bearer …` and we got here, it
    // wasn't a valid PAT, OAuth access token, or Better Auth session token —
    // all three resolution paths above bailed. Return the RFC 6750
    // `invalid_token` error (not the generic anonymous fall-through), so
    // standards-compliant clients surface "bad token" rather than mistaking
    // it for "no auth needed."
    if (authHeader?.startsWith('Bearer ')) {
      recordAuthRejection('invalid_token', c.req.raw);
      return c.json(
        { error: 'invalid_token', error_description: 'Invalid or expired access token' },
        401,
        {
          'WWW-Authenticate': bearerChallenge('invalid_token'),
        }
      );
    }

    // 3) Anonymous: allow through with null org for discovery (tools/list, initialize)
    //    tools/call will enforce org context at the handler level.
    if (!requestedOrgId) {
      return setContextAndContinue({ organizationId: null, memberRole: null });
    }

    if (requestedOrgVisibility === 'public' && requestedToolName) {
      const denial = publicToolDenial(requestedToolName);
      if (denial) {
        return c.json(
          { error: 'forbidden', error_description: denial },
          403
        );
      }
    }

    if (!allowOrgLevelPublicRead && !allowAnonymousPublicOrgMcp) {
      recordAuthRejection('missing_token', c.req.raw);
      return c.json(
        {
          error: 'unauthorized',
          error_description: 'Authentication required. Use OAuth or API key.',
        },
        401,
        { 'WWW-Authenticate': bearerChallenge() }
      );
    }

    return setContextAndContinue({
      organizationId: requestedOrgId,
      memberRole: null,
    });
  }

  async listOrganizations(search?: string, userId?: string | null): Promise<OrgInfo[]> {
    const sql = getDb();
    let organizations: OrgInfo[];

    if (!userId) {
      const params: (string | null)[] = [listedPublicOrganizationsParam()];
      const searchClause = search ? `AND o.name ILIKE $${params.push(`%${search}%`)}` : '';

      organizations = (await sql.unsafe(
        `SELECT o.id, o.name, o.slug, o.logo, o.description, o."createdAt" as created_at,
                false as is_member, false as is_personal, o.visibility
         FROM "organization" o
         WHERE o.visibility = 'public' AND ${listedPublicOrganizationSql('o', '$1')}
           AND ${organizationLiveSql('o')} ${searchClause}
         ORDER BY o.name ASC`,
        params
      )) as unknown as OrgInfo[];
    } else {
      const params: (string | null)[] = [userId, listedPublicOrganizationsParam()];
      const searchClause = search ? `AND o.name ILIKE $${params.push(`%${search}%`)}` : '';

      organizations = (await sql.unsafe(
        `SELECT o.id, o.name, o.slug, o.logo, o.description, o."createdAt" as created_at,
                (m."userId" IS NOT NULL) as is_member,
                COALESCE((o.metadata::jsonb)->>'personal_org_for_user_id' = $1, false) as is_personal,
                o.visibility
         FROM "organization" o
         LEFT JOIN "member" m ON o.id = m."organizationId" AND m."userId" = $1
         WHERE (m."userId" IS NOT NULL
                OR (o.visibility = 'public' AND ${listedPublicOrganizationSql('o', '$2')}))
           AND ${organizationLiveSql('o')} ${searchClause}
         ORDER BY o.name ASC`,
        params
      )) as unknown as OrgInfo[];
    }

    const confinedTo = userId ? await confinedWorkspaceOf(userId) : null;
    if (confinedTo) {
      organizations = organizations.filter((organization) => organization.id === confinedTo);
    }

    const offers = await listManagedAuthConnectorOffers(
      organizations.map((organization) => organization.id)
    );
    return organizations.map((organization) => {
      const connectors = offers.get(organization.id);
      if (!connectors?.length) return organization;
      return {
        ...organization,
        managed_auth: {
          credential_mode: 'managed' as const,
          requires_user_login: true as const,
          requires_user_consent: true as const,
          join_required: false,
          connect_method: 'connections.connectManaged' as const,
          local_bootstrap_command: 'npx @lobu/cli@latest init',
          connectors: connectors.map((connector) => ({
            ...connector,
            managed_by_org: organization.slug,
          })),
        },
      };
    });
  }

  async getAuthConfig(env: Env): Promise<AuthConfigData> {
    return getAuthConfigFromEnv(env);
  }

  async getOrgSlug(orgId: string): Promise<string | null> {
    return getLiveOrganizationSlug(orgId);
  }

  async getOrgSlugs(orgIds: string[]): Promise<Map<string, string>> {
    if (orgIds.length === 0) return new Map();
    const result = new Map<string, string>();
    const uniqueOrgIds = [...new Set(orgIds)];
    const sql = getDb();
    const placeholders = uniqueOrgIds.map((_, i) => `$${i + 1}`).join(', ');
    const rows = await sql.unsafe<{ id: string; slug: string }>(
      `SELECT id, slug FROM "organization" WHERE id IN (${placeholders}) AND ${organizationLiveSql('organization')}`,
      uniqueOrgIds
    );
    for (const row of rows) {
      result.set(row.id, row.slug);
    }
    return result;
  }

  async resolveOwner(slug: string, type: 'organization'): Promise<ResolvedOwner | null> {
    const sql = getDb();
    const rows = await sql`
      SELECT
        n.slug,
        n.type,
        n.ref_id,
        o.name as org_name
      FROM namespace n
      JOIN organization o ON n.type = 'organization' AND n.ref_id = o.id AND ${sql.unsafe(organizationLiveSql('o'))}
      WHERE n.slug = ${slug}
        AND n.type = ${type}
    `;
    if (rows.length === 0) {
      // Fallback: namespace entry may be missing, query organization table directly
      const orgRows = await sql`
        SELECT id, name, slug FROM organization o WHERE o.slug = ${slug} AND ${sql.unsafe(organizationLiveSql('o'))} LIMIT 1
      `;
      if (orgRows.length > 0) {
        const org = orgRows[0] as { id: string; name: string; slug: string };
        // Self-heal: backfill the missing namespace entry
        await sql`
          INSERT INTO namespace (slug, type, ref_id)
          VALUES (${slug}, 'organization', ${org.id})
          ON CONFLICT (slug) DO NOTHING
        `;
        const result: ResolvedOwner = {
          slug: org.slug,
          type: 'organization',
          id: org.id,
          name: org.name,
        };
        return result;
      }
      return null;
    }
    const row = rows[0] as {
      slug: string;
      type: 'organization';
      ref_id: string;
      org_name: string | null;
    };
    const result: ResolvedOwner = {
      slug: row.slug,
      type: row.type,
      id: row.ref_id,
      name: row.org_name,
    };
    return result;
  }
}
