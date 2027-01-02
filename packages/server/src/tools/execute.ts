/**
 * Shared tool execution with access control.
 *
 * Used by both the MCP Streamable HTTP handler and the REST API proxy.
 */

import { randomUUID } from 'node:crypto';
import { captureEffect, type CaptureIdentity } from '../gateway/routes/internal/capture-mode';
import type { AgentTurnIdentity } from './turn-write-idempotency';
import type { ChatSenderReach } from '../auth/oauth/types';
import { isTokenDerivedSession, patPrincipalFromSession } from '../auth/oauth/scopes';
import { resolveToolWorkspaceTarget } from '../sandbox/client-sdk';
import { recordedOperationFailure, scriptFailureTelemetry } from '../sandbox/run-script';
import { resolveActingAutomationScope } from '../automations/automation-source';
import { runWithActingAutomation } from '../utils/acting-automation-context';
import type { Context } from 'hono';
import { classifyErrorKind, createSpan, isToolError, recordError, retryWithBackoff, runInSpanContext, SpanStatusCode, ToolError, type Span } from '@lobu/core';
import {
  getAction,
  getRequiredAccessLevel,
  hasRequiredMcpScope,
  isPublicReadable,
  ownerAdminActionAlternative,
  publicToolDenial,
  SCOPE_CHECK_NOT_APPLICABLE,
  type ToolAccessLevel,
} from '../auth/tool-access';
import type { Env } from '../index';
import { recordMcpConversationActivity } from '../lobu/stores/mcp-client-conversations';
import { workspacesActedIn } from '../sandbox/workspace-activity';
import { parseApplyId } from '../utils/apply-context';
import { assertDeploymentsNotPaused } from '../utils/deployment-pause';
import { asReadTimeout } from '../utils/bounded-read';
import { ToolNotRegisteredError, ToolUserError } from '../utils/errors';
import { logToolCallFailure, toolErrorScope } from './tool-error-log';
import { isFailedOperationStatus } from './result-failure';
import { getConfiguredPublicOrigin } from '../utils/public-origin';
import { enforcePublicReadLimit, getClientIP } from '../utils/rate-limiter';
import { AccessDeniedError, bindGrantedWorkspace, enforceAdminToolAllowlist, enforceRoleScopeAccess, requireWorkspaceContext, scopeDenialMessage } from './access-control';
import { grantedWorkspaceTargetsHint, pickSoleGrant, readDefaultableGrant, withGrantedWorkspaceTargets, workspaceSelectionError, workspaceTargetsHint } from './workspace-targets';
import type { LiveGrantMembership } from '../auth/oauth/workspace-grants';
import { recordToolInvocationAudit, recordWorkspaceActivityAudit } from './audit';
import { accessRemedyOf } from './access-fix';
import { markMcpScopeDenial } from './mcp-result-meta';
import { getAccountContent } from './get_content';
import { enforceInboundPreToolGuardrails } from './inbound-guardrails';
import { getArgsValidator, invalidArgumentsError } from './validate-args';
import {
  getTool,
  isAuthorizationReadOnly,
  type AccountToolContext,
  type InboundToolCall,
  type TokenType,
  type ToolContext,
  type ToolSourceContext,
  type WorkspaceActivity,
} from './registry';

export interface AuthContext {
  organizationId: string | null;
  /**
   * Explicit `organization_id` from the OAuth/PAT record (null for ordinary
   * account OAuth and session/anonymous callers). Distinct from `organizationId`, which is the
   * *resolved* org for the request and may come from a URL slug on
   * `/mcp/{slug}` even when the token has no claim of its own.
   */
  tokenOrganizationId: string | null;
  userId: string | null;
  /** Auth-bound human reader; absent/null denies personal memory. Never a creator/owner fallback. */
  personalMemoryPrincipal?: string | null;
  memberRole: string | null;
  agentId: string | null;
  /** Trusted internal reaction provenance. Never populated from request input. */
  actingAutomationId?: number | null;
  /** Trusted internal reaction run. Never populated from request input. */
  actingRunId?: number | null;
  requestedAgentId: string | null;
  sourceContext?: ToolSourceContext | null;
  isAuthenticated: boolean;
  clientId: string | null;
  tokenDerivedSession?: boolean;
  /** The personal access token's name on a PAT call; null otherwise. */
  tokenName?: string | null;
  /** OAuth flow that issued this bearer; null for legacy rows and non-OAuth callers. */
  authorizationGrantType?: 'authorization_code' | 'device_code' | null;
  /** Connected-app policy key derived at token verification (`auth/app-principal.ts`); null for sessions, agents and workers. */
  appPrincipalId?: string | null;
  /** Caller IP of the current HTTP request; unset for internal calls. */
  clientIP?: string | null;
  scopes?: string[] | null;
  tokenType: TokenType;
  requestUrl: string;
  baseUrl: string;
  scopedToOrg: boolean;
  allowCrossOrg: boolean;
  /** Explicit OAuth workspace snapshot; null for non-OAuth identities. */
  grantedOrganizationIds: string[] | null;
  /** Bare OAuth MCP search uses its granted workspace set without an anchor. */
  directSearchFederation: boolean;
  /**
   * Persistent MCP session id from an MCP transport or a validated REST header;
   * absent for correlation-free REST-proxy and internal calls.
   * Audit rows carry it so a client's activity can be grouped per session.
   */
  mcpSessionId?: string | null;
  /** Whether this MCP session negotiated the standard Apps UI extension. */
  mcpAppsSupported?: boolean | null;
  /** Host-only capability from an MCP App `tools/call` request. Never persisted. */
  mcpAppApprovalCapability?: string | null;
  /** Host-only event-action capability from an MCP App `tools/call` request. */
  mcpAppEventActionCapability?: string | null;
  /** Host conversation correlation, separate from the transport session. */
  mcpConversationId?: string | null;
  instructions?: string;
  /** `x-lobu-apply-id` when the call belongs to a `lobu apply` run. */
  applyId?: string | null;
  /**
   * `x-lobu-rollback-of` when the run is a `lobu rollback` restoring the named
   * deployment. Lets a rollback proceed while promotions are paused — rolling
   * back further is the main thing an operator does while paused. Claimed by
   * the client, VERIFIED server-side against a real deployment in this org
   * (see `assertDeploymentsNotPaused`); never trusted on shape alone.
   */
  rollbackOf?: string | null;
  /**
   * Per-turn LIMIT on which tools may execute admin-tier actions. Carried on
   * the worker token (see
   * WorkerTokenData.adminTools); empty/null for everyone else (no limit —
   * role × scope decide). Non-admin-tier actions are unaffected.
   */
  adminTools?: string[] | null;
  /**
   * Signed side-effect mode for this run; 'capture' is an eval replay. Read
   * by sdk_run to force the SDK's per-method capture path.
   */
  executionMode?: 'live' | 'capture' | null;
  /** Verified capture owner; never taken from tool arguments. */
  captureIdentity?: CaptureIdentity | null;
  /**
   * The agent turn this request came from (verified credential). Per request:
   * the MCP lane stamps it in `forThisRequest`, never on the reusable session.
   */
  agentTurn?: AgentTurnIdentity | null;
  /** Sender-workspace reach of a member's direct-message chat turn. See ChatSenderReach. */
  chatSenderReach?: ChatSenderReach | null;
}

/**
 * A resolved TOOL-level failure — the tool could not do its job — which is not
 * thrown, so the MCP boundary must mark it with `isError`. These carry a
 * top-level `error` STRING (query_sql's `{ rows: [], error }`, an action tool's
 * `{ error }`).
 *
 * Deliberately NOT a script failure. `run_sdk` / `query_sdk` execute arbitrary
 * caller code and report the outcome as DATA: `SdkScriptResultSchema` makes
 * `success` a required field and documents `error` as concise script-failure
 * information (name/message/code/retryable). When a script throws, the tool
 * itself ran perfectly — it executed the code and returned a faithful report.
 * Marking that `isError` conflates "the sandbox failed to run your code" with
 * "your code ran and threw", which callers must distinguish: `mcpToolsCall`
 * throws on `isError`, so it would stop tests/agents from ever reading the
 * documented `success: false` payload, and `interaction-bridge` would relabel a
 * legitimate script throw as "Tool error:" in agent-visible output.
 */
export function isSoftErrorResult(result: unknown): boolean {
  if (typeof result !== 'object' || result === null) return false;
  const candidate = result as { error?: unknown };
  return typeof candidate.error === 'string' && candidate.error.length > 0;
}

/** The script outcome belongs in Activity even though MCP delivered its result successfully.
 * Only inspect the sandbox envelope. A script can return arbitrary caller-owned data. */
function isFailedSdkScript(toolName: string, result: unknown): result is { success: false; error?: unknown } {
  return (toolName === 'query_sdk' || toolName === 'run_sdk') &&
    result !== null && typeof result === 'object' && 'success' in result && result.success === false;
}

/** REST route that reads the caller's own MCP audit rows without a workspace. */
const ACCOUNT_CONTENT_PATH = '/api/me/read_knowledge';

export function extractAuthContext(c: Context<{ Bindings: Env }>): AuthContext {
  const mcpAuthInfo = c.var.mcpAuthInfo ?? null;
  const tokenType: TokenType =
    mcpAuthInfo?.tokenType === 'pat' ? 'pat'
    : mcpAuthInfo?.tokenType === 'access_token' ? 'oauth'
    : c.var.session?.userId ? 'session'
    : 'anonymous';
  const scopedToOrg = !!(c.req.param('orgSlug') || c.var.subdomainOrg);
  const requestPath = new URL(c.req.url).pathname;
  const tokenOrganizationId = mcpAuthInfo?.organizationId ?? null;
  const grantedOrganizationIds =
    tokenType === 'oauth'
      ? (mcpAuthInfo?.grantedOrganizationIds ?? [])
      : null;

  return {
    organizationId: requestPath === ACCOUNT_CONTENT_PATH ? null : c.var.organizationId,
    tokenOrganizationId,
    userId: mcpAuthInfo?.userId || c.var.session?.userId || null,
    // Worker source context is signed. A human reader is a verified member's DM,
    // or a web turn whose author is the user the turn already acts as.
    personalMemoryPrincipal: mcpAuthInfo?.sourceContext != null
      ? mcpAuthInfo.sourceContext.chatAccess === 'member' || mcpAuthInfo.sourceContext.webMemberUserId === mcpAuthInfo.userId
        ? mcpAuthInfo.userId : null
      : mcpAuthInfo?.scopes?.includes('device_worker:run') ? null
        : mcpAuthInfo?.userId ?? c.var.session?.userId ?? null,
    memberRole: c.var.memberRole,
    agentId: mcpAuthInfo?.agentId ?? null,
    requestedAgentId: mcpAuthInfo?.agentId ?? null,
    sourceContext: mcpAuthInfo?.sourceContext ?? null,
    isAuthenticated: c.var.mcpIsAuthenticated || false,
    clientId: mcpAuthInfo?.clientId ?? null,
    tokenDerivedSession: isTokenDerivedSession(c.var.session),
    tokenName: mcpAuthInfo?.tokenName ?? null,
    authorizationGrantType: mcpAuthInfo?.authorizationGrantType ?? null,
    appPrincipalId: mcpAuthInfo?.appPrincipalId ?? patPrincipalFromSession(c.var.session),
    clientIP: getClientIP(c.req.raw, c.var.peerRemoteAddress),
    // Token callers (oauth/pat) carry real MCP scopes — pass them straight
    // through so `hasRequiredMcpScope` gates on the actual grant. Session and
    // anonymous callers have no scope dimension (they're gated by member role
    // + public-readability upstream), so pass the explicit not-applicable
    // sentinel rather than `null`/`undefined`, which now FAILS CLOSED in
    // `hasRequiredMcpScope`. A token minted without scopes presents `[]`,
    // which still denies — only the sentinel bypasses the scope check.
    scopes:
      mcpAuthInfo != null
        ? (mcpAuthInfo.scopes ?? [])
        : [...SCOPE_CHECK_NOT_APPLICABLE],
    tokenType,
    requestUrl: c.req.url,
    baseUrl: getConfiguredPublicOrigin() ?? '',
    scopedToOrg,
    allowCrossOrg:
      tokenType === 'oauth' &&
      requestPath === '/mcp' && !scopedToOrg && !mcpAuthInfo?.scopes?.includes('device_worker:run'),
    grantedOrganizationIds,
    directSearchFederation:
      tokenType === 'oauth' && requestPath === '/mcp' && !scopedToOrg && !mcpAuthInfo?.scopes?.includes('device_worker:run'),
    applyId: parseApplyId(c.req.header('x-lobu-apply-id')),
    rollbackOf: parseApplyId(c.req.header('x-lobu-rollback-of')),
    // Admin-tool LIMIT: only the verified worker token's per-turn allowlist
    // (an admin-tools run) carries this. External
    // `mcp:admin` callers need no grant — every tool is reachable uniformly
    // and role × scope decide, so the old two-tool external allowlist is gone.
    adminTools: mcpAuthInfo?.adminTools ?? null,
    executionMode: mcpAuthInfo?.executionMode ?? null,
    captureIdentity: mcpAuthInfo?.captureIdentity ?? null,
    chatSenderReach: mcpAuthInfo?.chatSenderReach ?? null,
  };
}

/** `tool.action` for an action-routed tool, else the tool name. */
function denialSubject(toolName: string, args: unknown): string {
  const action = getAction(args);
  return action ? `${toolName}.${action}` : toolName;
}

function isAccountContentRead(toolName: string, authCtx: AuthContext): boolean {
  return toolName === 'read_knowledge' && new URL(authCtx.requestUrl).pathname === ACCOUNT_CONTENT_PATH;
}

/**
 * Check access control for a tool call. Throws on denial.
 */
export async function checkToolAccess(
  toolName: string,
  args: unknown,
  authCtx: AuthContext,
  liveGrant?: readonly LiveGrantMembership[]
): Promise<ToolAccessLevel> {
  const tool = getTool(toolName);
  if (!tool) throw new ToolNotRegisteredError(toolName);
  const accountScope = tool.scope === 'account' || isAccountContentRead(toolName, authCtx);
  if (!accountScope && !authCtx.organizationId) {
    // A misnamed target is not a missing one: report the arguments the tool
    // rejects, with the ones it accepts, before asking for a binding.
    getArgsValidator(tool.handler)?.(args);
    const target = tool.workspaceTarget
      ? `Pass \`${tool.workspaceTarget}\` with a granted workspace slug or id`
      : 'Use a connection bound to a workspace';
    throw new ToolUserError(
      `This connection has no workspace binding. ${target}.` +
        (liveGrant ? workspaceTargetsHint(liveGrant) : await grantedWorkspaceTargetsHint(authCtx)),
      400,
      'VALIDATION'
    );
  }
  if (accountScope && !authCtx.organizationId && (!authCtx.isAuthenticated || !authCtx.userId)) {
    throw new Error('Authentication required.');
  }

  const isReadOnly = isAuthorizationReadOnly(tool);
  const role = authCtx.memberRole;
  const requiredAccess = getRequiredAccessLevel(toolName, args, isReadOnly);

  enforceAdminToolAllowlist(requiredAccess, toolName, authCtx.adminTools);

  if (accountScope && (authCtx.allowCrossOrg || !authCtx.organizationId || toolName === 'list_organizations')) {
    if (!authCtx.isAuthenticated || !authCtx.userId) throw new Error('Authentication required.');
    if (!hasRequiredMcpScope(requiredAccess, authCtx.scopes)) {
      const error = new AccessDeniedError(
        scopeDenialMessage({
          subject: denialSubject(toolName, args),
          requiredAccess,
          memberRole: authCtx.memberRole,
          tokenType: authCtx.tokenType,
          workspace: null,
          accountScope: true,
        })
      );
      throw markMcpScopeDenial(error, requiredAccess);
    }
    return requiredAccess;
  }

  if (!role) {
    if (!isPublicReadable(toolName, args)) {
      const denial = publicToolDenial(toolName);
      if (denial) throw new AccessDeniedError(denial);
      if (authCtx.userId) {
        throw new AccessDeniedError(
          'This public workspace is read-only for your account. Join the workspace to unlock write access.'
        );
      }
      throw new AccessDeniedError(
        'This public workspace is read-only for anonymous access. Sign in with an OAuth client that has write access.'
      );
    }
    enforcePublicReadLimit(authCtx);
  }

  // No `writeRole` message: missing-membership writes are already rejected by
  // the public-readability branch above, matching the historical semantics.
  await enforceRoleScopeAccess(
    requiredAccess,
    authCtx,
    denialSubject(toolName, args),
    undefined,
    ownerAdminActionAlternative(toolName, getAction(args))
  );
  return requiredAccess;
}

interface HandlerRun {
  admitted: boolean;
  signal?: AbortSignal;
}

/**
 * Argument names a tool still accepts on input but no longer advertises, by
 * tool: retired name -> current name. OpenAI's published ChatGPT tool schemas
 * still send these names. Delete this table once OpenAI publishes the renamed
 * schemas and open_view/run_sdk are no longer held by its review.
 */
const RETIRED_ARG_NAMES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  save_memory: { org_slug: 'workspace' },
  query_sql: { org_slug: 'workspace' },
  get_approval: { organization: 'workspace' },
  open_view: { organization: 'workspace' },
  run_sdk: { file_organization: 'file_workspace' },
};

/**
 * Move each retired argument to its current name, and record on the span
 * which retired names a caller sends, null or not. For these tools a null
 * value of either name is dropped, so it behaves like omitting the name.
 * Both names with different non-null values is a conflict, never a guess.
 */
function normalizeMcpWorkspaceArgs(toolName: string, args: Record<string, unknown>, span: Span | null): Record<string, unknown> {
  // search_memory reads its workspace in the account handler, including the
  // omitted-target case that searches the caller's live grant.
  if (toolName === 'search_memory' && args.workspace === null) {
    const { workspace: _workspace, ...rest } = args;
    return rest;
  }
  const renames = Object.hasOwn(RETIRED_ARG_NAMES, toolName) ? RETIRED_ARG_NAMES[toolName] : undefined;
  if (!renames) return args;
  let current = args;
  const used: string[] = [];
  for (const [retired, name] of Object.entries(renames)) {
    if (Object.hasOwn(current, retired)) {
      used.push(retired);
      span?.setAttribute('lobu.retired_args', [...used]);
    }
    const { [retired]: value, [name]: currentValue, ...rest } = current;
    current = rest;
    if (value == null) {
      if (currentValue != null) current = { ...rest, [name]: currentValue };
      continue;
    }
    if (currentValue != null && currentValue !== value) {
      throw invalidArgumentsError(
        toolName,
        `${retired} and ${name} conflict. Pass only ${name}.`,
        [`/${name}:retired-conflict`],
        'VALIDATION'
      );
    }
    current = { ...rest, [name]: value };
  }
  return current;
}

/**
 * Execute a tool by name with access control and operational error logging.
 * Returns the raw tool result (caller decides formatting).
 *
 * Arg validation does NOT live here: every registered handler is wrapped
 * with `withValidatedArgs` at its definition (`tools/validate-args.ts`), so
 * direct REST calls and the sandbox SDK namespaces get the same coerce +
 * validate automation as this path (lobu#1137).
 *
 * `callerSignal` is the request's lifetime. A read-tier call gets it as
 * `ToolContext.abortSignal`, so a caller that disconnects stops its reads on
 * Postgres. Write-tier calls never see it: a write the caller abandons still
 * finishes rather than stopping halfway.
 *
 * `actedIn`, when given, receives every workspace a successful call acted in
 * and the agent it acted as there (`workspacesActedIn`), so a caller can follow
 * up in the workspaces a bare account session reached through a target
 * argument or `client.org()`.
 *
 * `acceptRetiredArgNames` is set only by MCP tools/call, the one surface
 * whose published schemas still carry `RETIRED_ARG_NAMES`. `pinAuthContext`,
 * when given, returns the context the call runs under; it runs inside the
 * audited dispatch, after argument names are settled and before any
 * workspace target is resolved.
 */
export async function executeTool(
  toolName: string,
  args: Record<string, unknown>,
  env: Env,
  authCtx: AuthContext,
  callerSignal?: AbortSignal,
  actedIn?: Map<string, string | null>,
  options: { acceptRetiredArgNames?: boolean; pinAuthContext?: () => Promise<AuthContext> } = {}
): Promise<unknown> {
  // Use the registered name, never a caller-supplied unknown name or arguments.
  const name = getTool(toolName)?.name ?? 'unregistered';
  const scope = toolErrorScope(toolName);
  const span = createSpan(scope, {
    'lobu.tool_name': name,
    ...(authCtx.userId ? { 'user.id': authCtx.userId } : {}),
    ...(authCtx.organizationId ? { 'lobu.org_id': authCtx.organizationId } : {}),
  });
  // Whether the caller passed the access gate, and the signal the handler
  // actually ran under: reads get the caller's, writes none, since they finish
  // after the caller leaves.
  const handlerRun: HandlerRun = { admitted: false };
  return runInSpanContext(span, async () => {
    try {
      const result = await executeToolInSpan(toolName, args, env, authCtx, callerSignal, span, handlerRun, actedIn, options);
      // A read stopped because its caller left is not a failure: nobody was
      // waiting for the answer.
      if (handlerRun.signal?.aborted) return result;
      if (isSoftErrorResult(result)) {
        // Keep a structured failure's classification, including system errors.
        // Only an untyped handled rejection defaults to the caller's fault.
        const { error, code, error_code } = result as {
          error: string;
          code?: unknown;
          error_code?: unknown;
        };
        const structuredCode = typeof code === 'string' ? code : typeof error_code === 'string' ? error_code : null;
        recordError(
          span,
          { name: 'ToolResultError', message: error, code: structuredCode },
          { scope, kind: structuredCode ? classifyErrorKind(structuredCode, null) : 'user' }
        );
      } else if (
        isFailedSdkScript(toolName, result) && result.error !== null && typeof result.error === 'object'
      ) {
        // SDK tools report script failures as data. Record the trusted sandbox
        // classification without changing MCP isError or retrying side effects.
        // A failed operation its run already recorded is linked, not recorded
        // again: every error span becomes an issue occurrence, so a second
        // record would open a second issue for the same failure.
        const recorded = recordedOperationFailure(result.error);
        if (recorded) {
          span?.setAttributes({
            'lobu.failure_recorded_as': recorded.fingerprint,
            ...(recorded.runId !== undefined ? { 'lobu.run_id': recorded.runId } : {}),
          });
        } else if ('offlineRefusal' in result.error && result.error.offlineRefusal === true) {
          // The operation never started because its device is asleep, which is
          // nobody's defect. Admission's log line keeps the count.
          span?.setAttribute('lobu.operation_not_started', true);
        } else {
          const telemetry = scriptFailureTelemetry(result.error);
          recordError(span, telemetry.error, { scope, ...(telemetry.kind ? { kind: telemetry.kind } : {}) });
        }
      } else {
        span?.setStatus({ code: SpanStatusCode.OK });
      }
      return result;
    } catch (error) {
      // recordError keeps only the type, the parameterized message and frame
      // locations: errors and arguments can carry credentials or source data.
      // A ToolUserError from the access gate refuses this caller (bad target,
      // no access, over the public read limit): a correct rejection, not a
      // failing dependency, whatever its code would otherwise classify as.
      if (!handlerRun.signal?.aborted) {
        const refusedCaller = !handlerRun.admitted && error instanceof ToolUserError;
        recordError(span, error, { scope, ...(refusedCaller ? { kind: 'user' as const } : {}) });
      }
      throw error;
    } finally {
      span?.end();
    }
  });
}

async function executeToolInSpan(
  toolName: string,
  args: Record<string, unknown>,
  env: Env,
  authCtx: AuthContext,
  callerSignal: AbortSignal | undefined,
  span: Span | null,
  handlerRun: HandlerRun,
  actedIn: Map<string, string | null> | undefined,
  { acceptRetiredArgNames, pinAuthContext }: { acceptRetiredArgNames?: boolean; pinAuthContext?: () => Promise<AuthContext> },
): Promise<unknown> {
  const startTime = Date.now();

  // Per-invocation correlation id (lobu#2051 Item 2). Distinct from the
  // background-run `run_id` (a bigint on the runs table) — this identifies a
  // single tool call so a failure can be traced across logs/audit/response.
  const callId = randomUUID();

  // Snapshot the caller's own context BEFORE any requested target is resolved,
  // so a rejected invocation is audited against the workspace this connection
  // was already bound to (null on bare account MCP) and never against the
  // requested target, which may be unauthorized or nonexistent.
  const workspaceActivity: WorkspaceActivity = new Map();
  const inboundToolCall: InboundToolCall = { toolName, arguments: args, checkedWorkspaces: new Map() };
  let toolContext: AccountToolContext = { ...toAccountToolContext(authCtx), workspaceActivity, inboundToolCall };
  try {
    // Retired argument names become current ones before anything reads the
    // target, so a retired explicit target still wins over the sole-grant
    // default and the account-tool validator sees the current names.
    if (acceptRetiredArgNames) {
      args = normalizeMcpWorkspaceArgs(getTool(toolName)?.name ?? toolName, args, span);
      inboundToolCall.arguments = args;
    }
    if (pinAuthContext) {
      authCtx = await pinAuthContext();
      toolContext = { ...toAccountToolContext(authCtx), workspaceActivity, inboundToolCall };
      // A resolved pin is already authorized, so it is trace identity at once,
      // matching the audit row if the call is refused later.
      if (authCtx.organizationId) span?.setAttribute('lobu.org_id', authCtx.organizationId);
    }
    const definition = getTool(toolName);
    const field = definition?.workspaceTarget;
    // The live grant read for an untargeted workspace tool, reused by its
    // selection error so a failing call reads it once.
    let liveGrant: readonly LiveGrantMembership[] | undefined;
    const target = field ? args[field] : undefined;
    if (target !== undefined) {
      if (typeof target !== 'string' || !target.trim()) {
        throw new ToolUserError(
          `${field} must be a workspace slug or id.`,
          400,
          'VALIDATION'
        );
      }
      const workspace = await resolveToolWorkspaceTarget(target, toAccountToolContext(authCtx));
      // The resolved target decides the agent too: a chat turn acting in the
      // sender's other workspace runs there as the sender, with no agent.
      authCtx = {
        ...authCtx,
        organizationId: workspace.organizationId,
        memberRole: workspace.memberRole,
        agentId: workspace.agentId ?? null,
      };
    } else if (definition && (field || definition.scope !== 'account') && !authCtx.organizationId) {
      // A workspace tool that names no workspace runs in an account grant's
      // sole live workspace, as if it had named it. Account tools stay
      // account-level here; the SDK root client defaults per method instead.
      const accountCtx = toAccountToolContext(authCtx);
      liveGrant = (await readDefaultableGrant(accountCtx)) ?? undefined;
      const sole = liveGrant && pickSoleGrant(accountCtx, liveGrant);
      if (sole) authCtx = bindGrantedWorkspace(authCtx, sole);
      // An account tool's selector is its only workspace: without one it
      // fails, naming the workspaces from the grant just read. A misnamed
      // selector is reported as such first, as for a missing binding.
      else if (liveGrant && definition.scope === 'account') {
        getArgsValidator(definition.handler)?.(args);
        throw workspaceSelectionError(accountCtx, liveGrant);
      }
    }
    const requiredAccess = await checkToolAccess(toolName, args, authCtx, liveGrant);
    // A requested target becomes trace identity only after access succeeds.
    if (authCtx.organizationId) span?.setAttribute('lobu.org_id', authCtx.organizationId);
    toolContext = {
      ...toAccountToolContext(authCtx),
      workspaceActivity,
      inboundToolCall,
      ...(requiredAccess === 'read' && callerSignal && { abortSignal: callerSignal }),
    };
    handlerRun.admitted = true;
    handlerRun.signal = toolContext.abortSignal;
    await enforceInboundPreToolGuardrails(toolContext);

    // A capture run records the effect it WOULD have had instead of performing
    // it. SDK capture and eval-window finalization enforce their own
    // per-method policy, so they run for real; everything else that is not
    // read-tier is recorded and returned here.
    const captureAware = toolName === 'run_sdk' || toolName === 'query_sdk' ||
      (toolName === 'manage_automations' && args.action === 'complete_window' &&
        authCtx.captureIdentity?.automationRunId !== undefined);
    if (authCtx.executionMode === 'capture' && requiredAccess !== 'read' && !captureAware) {
      return captureEffect(authCtx.captureIdentity, `tools.${toolName}`, args);
    }

    // Promotions pause, enforced where config is actually mutated. `lobu apply`
    // writes through these tools, so this is the chokepoint that binds every
    // caller — including a CI job posting straight at the API with a PAT, which
    // the CLI-side check never could. Read-tier calls and non-apply traffic pass
    // through untouched, which also covers the org-agnostic tools below (they
    // are read-tier by construction); see `assertDeploymentsNotPaused`.
    await assertDeploymentsNotPaused({
      organizationId: authCtx.organizationId,
      applyId: authCtx.applyId ?? null,
      rollbackOf: authCtx.rollbackOf ?? null,
      isReadOnly: requiredAccess === 'read',
    });

    const tool = getTool(toolName)!;

    // Attribute every audit row this handler writes to the Automation driving the
    // call. Resolution mirrors the one gated writes already use
    // (`manage_entity.ts`): the server-set reaction identity first, then the
    // caller-declared `automation_source` for an agent or device running a
    // window. Setting it once here rather than at each audit writer is what keeps
    // provenance from drifting as writers are added.
    // A declared source is caller input. Verify it against this org before it can
    // reach `events.automation_id` — an unowned id would misattribute the audit
    // row (and inherit that Automation's causal chain), and a nonexistent one
    // would fail the FK and DROP the audit row entirely, since audit writes are
    // fire-and-forget. Same rule `notify.ts` already applies to this field.
    // Skipped whenever a trusted reaction identity is present, and skipped
    // entirely when nothing was declared, so ordinary tool calls pay nothing.
    const acting = await resolveActingAutomationScope(toolContext, args);
    const runHandler = () =>
      runWithActingAutomation(
        acting,
        () =>
          isAccountContentRead(toolName, authCtx)
            ? getAccountContent(args, env, authCtx)
            : tool.scope === 'account'
            ? tool.handler(args, env, toolContext)
            : tool.handler(args, env, requireWorkspaceContext(toolContext))
      );
    // Auto-retry (lobu#2051 Item 2): only transient thrown ToolErrors, and only
    // for read/test tools on the allowlist. Mutations and run_sdk are never
    // retried here — re-running them could double-write. Resolved failures from
    // query_sql and query_sdk never throw, so their retryability metadata is
    // advisory for the agent.
    const result = RETRYABLE_TOOLS.has(toolName)
      ? await retryWithBackoff(runHandler, {
          maxRetries: 2,
          baseDelay: 500,
          maxDelay: 4000,
          jitter: 'full',
          shouldRetry: (err) => isRetryableToolError(err),
        })
      : await runHandler();
    await recordToolInvocationAudit({
      toolName,
      args,
      result,
      durationMs: Date.now() - startTime,
      ctx: toolContext,
    });
    // A device/connector run that ended without a result reports it as
    // `status: 'failed' | 'timeout'` with an `error_message`, not a top-level
    // `error` string, so `isSoftErrorResult` alone counts it a success.
    const failed = isSoftErrorResult(result) || isFailedOperationStatus(result) || isFailedSdkScript(toolName, result);
    await recordWorkspaceActivityAudit({ ctx: toolContext, toolName, failed });
    await recordMcpConversationActivity({ ctx: toolContext, toolName, failed });
    for (const [organizationId, agentId] of workspacesActedIn(toolContext)) {
      actedIn?.set(organizationId, agentId);
    }
    return result;
  } catch (thrown) {
    const error = await withGrantedWorkspaceTargets(asReadTimeout(thrown));
    // Workspace role denials need an admin, not a wider token. Once admitted,
    // a handler can itself hit a permission check after changing state.
    if (!handlerRun.admitted && error instanceof AccessDeniedError) {
      const remedy = accessRemedyOf(error);
      if (remedy?.kind === 'raise_access') markMcpScopeDenial(error, remedy.level);
    }
    // Stamp the correlation id onto typed errors so the response boundaries can
    // surface `call_id` alongside the structured `code`/`retryable`.
    if (error instanceof ToolError || error instanceof ToolUserError) {
      error.callId = callId;
    }
    // Match span recording: only a read handler receives the caller's signal.
    // A caller-abandoned read is not an operational failure; writes still log.
    if (!toolContext.abortSignal?.aborted) {
      logToolCallFailure({
        error,
        toolName,
        callId,
        durationMs: Date.now() - startTime,
      });
    }
    await recordToolInvocationAudit({
      toolName,
      args,
      error,
      durationMs: Date.now() - startTime,
      ctx: toolContext,
    });
    await recordWorkspaceActivityAudit({ ctx: toolContext, toolName, failed: true });
    await recordMcpConversationActivity({ ctx: toolContext, toolName, failed: true });
    throw error;
  }
}

/**
 * Tools safe to auto-retry on a transient failure (lobu#2051 Item 2): read-only,
 * with no side effects. Mutations and `run_sdk` (arbitrary user script) are
 * excluded — retrying them risks a double-write.
 *
 * `manage_connections.test` is deliberately NOT here: it's a *sub-action* of a
 * tool that also mutates, and putting the whole tool on the allowlist would
 * auto-retry those mutations too. `handleTest` never throws (it returns a soft
 * `{status,message,error_code}` result), so it gains nothing from auto-retry
 * anyway — its `retryable` flag is advisory for the agent.
 */
const RETRYABLE_TOOLS = new Set(['query_sql', 'query_sdk']);

/** True when a thrown value is a retryable typed error. */
function isRetryableToolError(err: Error): boolean {
  if (isToolError(err)) return err.retryable;
  if (err instanceof ToolUserError) return err.retryable;
  return false;
}

/**
 * Build a ToolContext from an AuthContext. Requires organizationId to be set.
 */
export function toToolContext(authCtx: AuthContext): ToolContext {
  return requireWorkspaceContext(toAccountToolContext(authCtx));
}

export function toAccountToolContext(authCtx: AuthContext): AccountToolContext {
  const identityBound = Boolean(authCtx.agentId || authCtx.actingAutomationId);
  return {
    organizationId: authCtx.organizationId,
    userId: authCtx.userId,
    personalMemoryPrincipal: authCtx.actingAutomationId == null ? authCtx.personalMemoryPrincipal ?? null : null,
    memberRole: authCtx.memberRole,
    adminTools: authCtx.adminTools ?? null,
    agentId: authCtx.agentId,
    actingAutomationId: authCtx.actingAutomationId ?? null,
    actingRunId: authCtx.actingRunId ?? null,
    sourceContext: authCtx.sourceContext ?? null,
    isAuthenticated: authCtx.isAuthenticated,
    clientId: authCtx.clientId,
    tokenDerivedSession: authCtx.tokenDerivedSession ?? false,
    tokenName: authCtx.tokenName ?? null,
    authorizationGrantType: authCtx.authorizationGrantType ?? null,
    appPrincipalId: authCtx.appPrincipalId ?? null,
    scopes: authCtx.scopes,
    tokenType: authCtx.tokenType,
    scopedToOrg: authCtx.scopedToOrg,
    allowCrossOrg: identityBound ? false : authCtx.allowCrossOrg,
    grantedOrganizationIds: identityBound
      ? authCtx.organizationId ? [authCtx.organizationId] : []
      : authCtx.grantedOrganizationIds,
    directSearchFederation: identityBound ? false : authCtx.directSearchFederation,
    requestUrl: authCtx.requestUrl,
    baseUrl: authCtx.baseUrl,
    applyId: authCtx.applyId ?? null,
    mcpSessionId: authCtx.mcpSessionId ?? null,
    mcpAppsSupported: authCtx.mcpAppsSupported ?? false,
    mcpAppApprovalCapability: authCtx.mcpAppApprovalCapability ?? null,
    mcpAppEventActionCapability: authCtx.mcpAppEventActionCapability ?? null,
    mcpConversationId: authCtx.mcpConversationId ?? null,
    executionMode: authCtx.executionMode ?? null,
    captureIdentity: authCtx.captureIdentity ?? null,
    agentTurn: authCtx.agentTurn ?? null,
    // Agent binding keeps the OAuth grant off above; a chat turn's sender
    // reach is its own, separately verified, grant (sandbox/client-sdk.ts).
    chatSenderReach: authCtx.chatSenderReach ?? null,
  };
}
