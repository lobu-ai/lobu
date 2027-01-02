import { deviceQueryAction } from './device-query-contract';
import { readDeviceQueryResult } from './device-query-result';
import type { ToolContext } from '../tools/registry';
import type { Env } from '../index';
/**
 * Pushdown: run a read-only query LIVE against a connection's source by invoking
 * its connector in `query` mode — no copy, no events. Used by query_sql when a
 * `connection` is given.
 * The DB socket lives in the connector isolate (behind the worker egress
 * controls), never in the gateway. Feed source reads use the separate
 * per-feed `read` capability below. Reuses the same inline-run path as
 * operations.execute.
 */

import { BrowserInterruptionError } from '@lobu/core';
import { connectionBrowserGrant } from '../connectors/browser-resource';
import { connectorRunEnv, httpEgressAllowHostsEnv } from '@lobu/connector-worker/env';
import { executeCompiledConnector } from '@lobu/connector-worker/executor/runtime';
import { assertFeedReadWindow, validateFeedReadWindow, type FeedReadMatch, type FeedReadWindow, type FeedReadWindowCoverage, type QueryContext } from '@lobu/connector-sdk';
import { createHash } from 'node:crypto';
import { stableJson } from '../utils/insert-event';
import {
  classifyToolError,
  getErrorMessage,
  isRetryable,
  ToolError,
  toToolErrorCode,
  type ToolErrorCode,
} from '@lobu/core';
import { compileConnectionRowVisibility, compileLiveSourceVisibility } from '../authz/connection-visibility';
import { DEVICE_ACCESS_REFUSED, DEVICE_READ_NEEDS_OWNER, decideDeviceAccess } from '../authz/device-access';
import { runsWithoutHold } from '../authz/connector-policy';
import { resolveActingPrincipal, resolveConnectorPolicy } from '../authz/entity-policy';
import { DEVICE_FEED_READ_ACTION_KEY } from './device-feed-read-protocol';
import { recordSourceReads, type RunReader } from '../authz/private-reads';
import type { AuthzScope, SourceReadScope } from '../authz/scope';
import { getDb, parsePgNumberArray } from '../db/client';
import { dbEgressConfig, isCloudMode } from '../utils/cloud-mode';
import { ToolUserError, toolErrorHttpStatus } from '../utils/errors';
import { findBundledConnectorFile } from '../utils/connector-catalog';
import { resolveConnectorCodeForKey } from '../utils/ensure-connector-installed';
import { mergeExecutionConfig, resolveExecutionAuth } from '../utils/execution-context';
import { isCallerAbort, raceAbort } from '../utils/race-abort';
import { isMetadataOnlyDeviceConnector, readDeviceFeed } from './device-feed-read';
import { readSourceFeedFromAdapter } from './source-feed-adapters';
import { createSourceReadBridge, sourceReadDeadlineError } from './source-read-bridge';
import { sourceRecoveryHash } from './browser-recovery';
import { pinnedDeviceConnectorContractSql } from '../utils/connector-execution-placement';
import { computeCodeHash } from '../utils/compiler-core';
import { sourceFeedScopeKey, sourceFeedSubscriptions } from '../runs/source-feed-subscriptions';
import { sourceAdmission, sourceCallerClassOfAccess, type SourceCallerClass } from './source-admission';

interface ConnectorQueryParams {
  /** The ACL gate — tenant + principal. Its `organizationId`/`principal` drive
   * the same connection visibility as manage_connections. */
  scope: AuthzScope;
  /** Connection slug (org-scoped). */
  connectionSlug: string;
  /** Read-only SQL to push down (a derived entity's backing_sql, or a feed query). */
  query: string;
  exactMatch?: QueryContext['exactMatch'];
  selection?: QueryContext['selection'];
  /** Owner/admin callers see every connection; members only org-visible or their
   * own. A full management-tier bypass. */
  isAdmin: boolean;
  config?: Record<string, unknown>;
  limit?: number;
  offset?: number;
  sort?: { column: string; order: 'asc' | 'desc' };
  /**
   * Wall-clock deadline for this pushdown, when the caller has one — the same
   * shape {@link ReadSourceFeedParams} already exposes on the sibling read path.
   * It can only SHORTEN the budget: {@link PUSHDOWN_QUERY_TIMEOUT_MS} still caps
   * it, and a deadline already in the past fails before anything is forked.
   */
  deadlineAt?: number;
  /** Caller cancellation: a queued read leaves its queue and a running one stops. */
  signal?: AbortSignal;
  /** Admission class (`lib/source-admission.ts`): public visitors leave members a slot. */
  callerClass: SourceCallerClass;
  /** Who reads: a run that queries a private connection is recorded (authz/private-reads.ts). */
  reader: RunReader | null;
  deviceContext?: ToolContext;
}

interface QueryConnection {
  id: number;
  connector_key: string;
  auth_profile_id: number | null;
  app_auth_profile_id: number | null;
  config: Record<string, unknown> | null;
  device_query_options: unknown;
}

interface ConnectorQueryResult {
  rows: Record<string, unknown>[];
  columns: { name: string; type: string }[];
  total?: number;
  truncated?: boolean;
}

/**
 * Hard wall-clock cap on ONE pushdown query. Without it `IsolateExecutor`'s
 * 600_000ms default applies, so a slow source could pin a gateway-forked
 * connector run for ten minutes per request.
 *
 * 30s matches what the request path already promises elsewhere:
 * `manage_feeds`'s batch read cap and the postgres connector's own
 * `statement_timeout_ms` default. A connector self-limit is courtesy, though —
 * the next connector need not have one — so the cap belongs here, on the
 * platform side. It is deliberately a REQUEST-path budget: a connection tuned
 * for a long sync statement does not get that long on an interactive read.
 */
export const PUSHDOWN_QUERY_TIMEOUT_MS = 30_000;

/** Pause before the one transient-failure retry; it never extends the deadline. */
export const PUSHDOWN_RETRY_BACKOFF_MS = 250;

/**
 * Whether another attempt can help: the connector preserved the upstream's
 * numeric HTTP status (`httpStatus`, carried across the isolate boundary) and
 * the shared taxonomy calls it transient (429, 408/504, 5xx). Opaque connector
 * errors, timeouts that already spent the deadline, and permanent refusals
 * (auth, validation, not found) never are.
 */
export function isTransientUpstreamFailure(error: unknown): boolean {
  const status = (error as { httpStatus?: unknown } | null)?.httpStatus;
  return typeof status === 'number' && isRetryable(classifyToolError({ httpStatus: status }));
}

/**
 * The budget one pushdown gets: the cap, or whatever is left of the caller's
 * deadline when that is sooner. Throws when the deadline has already passed, so
 * an expired request never pays for a fork.
 */
export function resolvePushdownTimeoutMs(deadlineAt?: number): number {
  if (deadlineAt === undefined) return PUSHDOWN_QUERY_TIMEOUT_MS;
  const remaining = Math.trunc(deadlineAt - Date.now());
  if (remaining <= 0) {
    throw Object.assign(new Error('pushdown deadline expired before the query ran'), {
      exitReason: 'timeout' as const,
    });
  }
  return Math.min(PUSHDOWN_QUERY_TIMEOUT_MS, remaining);
}

/** The connector behind each failed query, for `pushdownFailureError` to group by. */
const failedConnectors = new WeakMap<object, string>();

export async function runConnectorQuery(p: ConnectorQueryParams): Promise<ConnectorQueryResult> {
  // Resolved before any work so an already-expired deadline costs nothing.
  const deadlineAt = Date.now() + resolvePushdownTimeoutMs(p.deadlineAt);
  const sql = getDb();
  // Resolve org-scoped + active, enforcing the same visibility as manage_connections:
  // owner/admin callers reach every connection; everyone else gets the shared
  // connection-visibility predicate.
  const visibility = p.isAdmin
    ? sql``
    : sql`${sql.unsafe(compileConnectionRowVisibility(p.scope, 'connections'))}`;
  const connRows = await sql`
    SELECT id, connector_key, auth_profile_id, app_auth_profile_id, config,
      (SELECT cd.options_schema FROM connector_definitions cd
       WHERE cd.organization_id = connections.organization_id AND cd.key = connections.connector_key
         AND cd.status = 'active' AND cd.runtime IS NOT NULL
       ORDER BY cd.updated_at DESC LIMIT 1) AS device_query_options
    FROM connections
    WHERE organization_id = ${p.scope.organizationId}
      AND slug = ${p.connectionSlug}
      AND deleted_at IS NULL
      AND status = 'active'
      ${visibility}
      ${sql.unsafe(compileLiveSourceVisibility(p.scope, 'connections'))}
    LIMIT 1
  `;
  if (connRows.length === 0) {
    throw new ToolError(
      'NOT_FOUND',
      `source connection '${p.connectionSlug}' not found or not accessible`,
    );
  }
  const conn = connRows[0] as QueryConnection;
  let result: ConnectorQueryResult;
  try {
    result = await queryConnection(p, conn, deadlineAt);
  } catch (error) {
    if (typeof error === 'object' && error !== null) failedConnectors.set(error, conn.connector_key);
    throw error;
  }
  if (p.reader) await recordSourceReads(p.reader, 'live_read', { connectionIds: [Number(conn.id)] });
  return result;
}

function queryConnection(
  p: ConnectorQueryParams,
  conn: QueryConnection,
  deadlineAt: number,
): Promise<ConnectorQueryResult> {
  const queryAction = deviceQueryAction(conn.device_query_options);
  if (queryAction) return runDeviceQuery(p, Number(conn.id), queryAction, deadlineAt);

  // Identical concurrent reads in the same admission class share one run.
  // Members must not inherit an anonymous caller's queued slot or deadline.
  // Caller identity is deliberately absent: each caller passed the visibility
  // check above, and code and credentials come from the connection.
  const readKey = createHash('sha256').update(stableJson({
    connectionId: Number(conn.id), connectorKey: conn.connector_key, callerClass: p.callerClass, query: p.query,
    exactMatch: p.exactMatch ?? null, selection: p.selection ?? null, limit: p.limit ?? null,
    offset: p.offset ?? null, sort: p.sort ?? null, config: p.config ?? null,
  })).digest('hex');
  const participant = { callerClass: p.callerClass, deadlineAt, signal: p.signal };
  return sourceAdmission.coalesce(readKey, Number(conn.id), participant, async (signal) => {
    const slot = await sourceAdmission.acquire(Number(conn.id), { ...participant, signal });
    let rateLimited = false;
    try {
      return await raceAbort(runAdmittedQuery(p, conn, deadlineAt, signal, () => { rateLimited = true; }), signal);
    } finally {
      slot.release({ rateLimited });
    }
  });
}

/** Device queries carry the original principal all the way through policy admission. */
async function runDeviceQuery(
  p: ConnectorQueryParams,
  connectionId: number,
  operationKey: string,
  deadlineAt: number,
): Promise<ConnectorQueryResult> {
  if (!p.deviceContext?.userId) throw new ToolError('PERMISSION', 'A device query requires a signed-in caller.');
  if (p.offset || p.sort || p.selection || p.exactMatch || p.config) {
    throw new ToolError('VALIDATION', 'Use SQL for filtering and ordering a SQLite query. Device queries accept limit without offset or sort.');
  }
  const deadline = AbortSignal.timeout(resolvePushdownTimeoutMs(deadlineAt));
  const signal = p.signal ? AbortSignal.any([p.signal, deadline]) : deadline;
  const slot = await sourceAdmission.acquire(connectionId, { callerClass: p.callerClass, deadlineAt, signal });
  try {
    signal.throwIfAborted();
    const { handleExecute } = await import('../tools/admin/manage_operations/handlers/execute');
    const result = await handleExecute({
      action: 'execute',
      connection_id: connectionId,
      operation_key: operationKey,
      input: { sql: p.query, ...(p.limit !== undefined && { max_rows: p.limit }) },
    }, { ...p.deviceContext, abortSignal: signal }, {} as Env, undefined, undefined, true);
    const outcome = result as { status?: string; output?: unknown; error?: string; error_code?: ToolErrorCode };
    if (outcome.status !== 'completed') {
      if (deadline.aborted) throw new ToolError('UPSTREAM_TIMEOUT', 'The device query exceeded its deadline.');
      const code = outcome.error_code ?? (outcome.status === 'timeout' ? 'UPSTREAM_TIMEOUT' : 'ACTION_FAILED');
      throw new ToolError(code, outcome.error ?? 'The device query failed.');
    }
    const value = readDeviceQueryResult(outcome.output);
    if (!value) throw new ToolError('ACTION_FAILED', 'The device query returned an invalid result.');
    return {
      rows: value.rows.map((row) => Object.fromEntries(value.columns.map((name, i) => [name, row[i]]))),
      columns: value.columns.map((name) => ({ name, type: 'unknown' })),
      truncated: value.truncated,
    };
  } finally {
    slot.release({ rateLimited: false });
  }
}

/** The admitted run: resolve code and credentials, then query once plus one recovery attempt. */
async function runAdmittedQuery(
  p: ConnectorQueryParams,
  conn: QueryConnection,
  deadlineAt: number,
  signal: AbortSignal,
  onRateLimited: () => void,
): Promise<ConnectorQueryResult> {
  signal.throwIfAborted();
  const compiledCode = await raceAbort(resolveConnectorCodeForKey(
    conn.connector_key,
    p.scope.organizationId
  ), signal);

  const authParams = {
    organizationId: p.scope.organizationId,
    connectionId: conn.id,
    authProfileId: Number(conn.auth_profile_id) || null,
    appAuthProfileId: Number(conn.app_auth_profile_id) || null,
    credentialDb: getDb(),
    logContext: { connection: p.connectionSlug },
    logMessage: 'Failed to resolve connector query credentials',
  };
  let auth = await raceAbort(resolveExecutionAuth(authParams), signal);

  const execute = async (resolved: typeof auth) => {
    signal.throwIfAborted();
    const { credentials, connectionCredentials, sessionState, httpAuth, onHttpFetch } = resolved;
    return executeCompiledConnector({
      compiledCode,
      job: {
        mode: 'query',
        query: p.query,
        exactMatch: p.exactMatch,
        selection: p.selection,
        // Same merge as feed-sync / worker poll: connection.config under
        // credentials + caller overrides (any connector-level config).
        // ONLY the connection's own credentials reach ctx.config — deliberately NOT
        // the gateway's process.env, so a connection missing DATABASE_URL fails
        // cleanly instead of falling back to Lobu's own DB. The egress policy is
        // the one non-credential we inject: under cloud mode a DB connector must reject
        // internal/metadata hosts (block-private); self-hosted reaches its own
        // private DB (allow-private). The egress policy rides on both config and env
        // so the isolate's socketOpen and hostFetch enforce it. Injected LAST so
        // neither caller config nor credentials can override this security control.
        config: {
          ...mergeExecutionConfig(conn.config, connectionCredentials, p.config),
          ...dbEgressConfig(),
        },
        env: { ...dbEgressConfig(), ...httpEgressAllowHostsEnv() },
        sessionState,
        credentials,
        httpAuth,
        limit: p.limit,
        offset: p.offset,
        sort: p.sort,
      },
      hooks: { onHttpFetch, signal },
      timeoutMs: resolvePushdownTimeoutMs(deadlineAt),
    });
  };

  let result: Awaited<ReturnType<typeof execute>>;
  try {
    result = await execute(auth);
  } catch (error) {
    signal.throwIfAborted();
    // Only read-only queries reach this seam. A typed rejection can refresh the
    // exact token the provider refused; the credential service serializes token
    // rotation across replicas and reuses a concurrent refresh.
    const status = (error as { httpStatus?: unknown } | null)?.httpStatus;
    if (status === 429) onRateLimited();
    if (status === 401 && auth.credentials?.accessToken) {
      const rejectedAccessToken = auth.credentials.accessToken;
      auth = await raceAbort(resolveExecutionAuth({ ...authParams, rejectedAccessToken }), signal);
      if (!auth.credentials?.accessToken || auth.credentials.accessToken === rejectedAccessToken) throw error;
    } else {
      if (!isTransientUpstreamFailure(error)) throw error;
      if (deadlineAt - Date.now() <= PUSHDOWN_RETRY_BACKOFF_MS) throw error;
      await raceAbort(new Promise(resolve => setTimeout(resolve, PUSHDOWN_RETRY_BACKOFF_MS)), signal);
    }
    // One retry, sharing the original deadline rather than a fresh 30s budget.
    if (deadlineAt <= Date.now()) throw error;
    try {
      result = await execute(auth);
    } catch (retryError) {
      if ((retryError as { httpStatus?: unknown } | null)?.httpStatus === 429) onRateLimited();
      throw retryError;
    }
  }

  if (result.mode !== 'query') {
    throw new Error(`Expected query result, got mode=${result.mode}`);
  }
  return { rows: result.rows, columns: result.columns ?? [], total: result.total };
}

/** Params for {@link readSourceFeed}. */
export interface ReadSourceFeedParams {
  /**
   * The requesting principal + tenant. The feed's backing connection is resolved
   * through the SAME connection-visibility compiler every read seam uses, so a
   * user is fenced exactly as on the SQL seam: org-visible connections, or a
   * private connection they own. A `null` principal (headless) sees org-only.
   * `chatAccess` feeds the device access rule for device-backed feeds.
   */
  scope: SourceReadScope;
  /** Trusted execution provenance, never a caller-supplied source attribution. */
  automationId?: number | null;
  /** The configured feed to read directly from its source. */
  feedId: number;
  /** One-shot recovery handoff from an interrupted, otherwise identical read. */
  recoveryId?: string;
  /** Stable caller flow; a browser tab is retained for recovery only when set. */
  flowId?: string;
  /** Optional source-native filter/search expression. */
  query?: string;
  /** Source-native continuation token recovered from the public cursor envelope. */
  cursor?: string;
  window?: FeedReadWindow;
  /** Exact-value filter on a path the feed declares in `matchPaths`. */
  match?: FeedReadMatch;
  /** A continuation may not silently read a changed feed configuration/version. */
  sourceRevision?: string;
  /** Row cap pushed down to the source (connector clamps it). */
  limit?: number;
  offset?: number;
  sort?: { column: string; order: 'asc' | 'desc' };
  /** Caller cancellation, threaded into device, HTTP, and compiled-connector transports. */
  signal?: AbortSignal;
  /** Absolute deadline covering resolution, transport, and finalization. */
  deadlineAt: number;
}

/** Result from {@link readSourceFeed} — live rows, never persisted. */
export interface ReadSourceFeedResult {
  rows: Record<string, unknown>[];
  rowCursors?: string[];
  columns: { name: string; type: string }[];
  total?: number;
  nextCursor?: string;
  hasMore?: boolean;
  window?: FeedReadWindowCoverage;
  sourceRevision?: string;
  /** What the feed and its connection were linked to when this read was allowed. */
  linkedEntityIds?: number[];
}

function remainingReadMs(p: ReadSourceFeedParams): number {
  if (p.signal?.aborted) throw sourceReadDeadlineError(p.feedId);
  const remaining = Math.trunc(p.deadlineAt - Date.now());
  if (remaining <= 0) throw sourceReadDeadlineError(p.feedId);
  return remaining;
}

/**
 * Whether one pushdown page holds the source's whole result. A connector may cap
 * a page below the requested limit, so only a reported `total` proves a
 * nonempty result complete; a missing total fails closed instead of passing
 * a prefix off as the answer.
 */
export function isCompletePushdownResult(result: ConnectorQueryResult): boolean {
  return result.total === undefined
    ? result.rows.length === 0
    : result.total <= result.rows.length;
}

/**
 * The hard error every `runConnectorQuery` caller throws: a failed source query
 * is never a success-shaped empty result (#2042). Reported under the classified
 * code's status, not a flat 502 — the failing upstream is the connection's, and
 * a 502 body is the edge's to replace (see `toolErrorHttpStatus`). When the
 * query's caller left (`signal`, the one passed to `runConnectorQuery`), its
 * abort reason is returned instead: nobody waits for the answer, and the source
 * did not fail.
 */
export function pushdownFailureError(
  err: unknown,
  connectionSlug: string,
  subject: 'query' | 'metric',
  signal?: AbortSignal,
): unknown {
  if (isCallerAbort(signal)) return signal?.reason;
  const code = classifyPushdownFailure(err);
  const failure = new ToolUserError(
    `connection pushdown failed (connection=${connectionSlug}): ${getErrorMessage(err)}. ` +
      `The ${subject} did not run against the source — this is not an empty result.`,
    toolErrorHttpStatus(code),
    code,
  );
  failure.groupingKey = ['source-query', ...sourceFailureKey(err)];
  // An admission refusal knows when the source will have room again.
  const retryAfterSeconds = (err as { retryAfterSeconds?: unknown } | null)?.retryAfterSeconds;
  if (typeof retryAfterSeconds === 'number') failure.retryAfterSeconds = retryAfterSeconds;
  return failure;
}

/**
 * Every failed source query is thrown from here, so its stack says nothing: it
 * groups by the connector and the most specific code the source gave. The
 * connection is left out, so one connector's fault is one issue for everyone.
 */
function sourceFailureKey(err: unknown): [connector: string, failure: string] {
  const { sourceCode, pgCode, httpStatus } = (err ?? {}) as {
    sourceCode?: unknown;
    pgCode?: unknown;
    httpStatus?: unknown;
  };
  const connector = typeof err === 'object' && err !== null ? failedConnectors.get(err) : undefined;
  const failure =
    typeof sourceCode === 'string' ? `source:${sourceCode}`
    : typeof pgCode === 'string' ? `sqlstate:${pgCode}`
    : typeof httpStatus === 'number' ? `http:${httpStatus}`
    : 'unknown';
  return [connector ?? 'no-connector', failure];
}

/** Classify a thrown connector/source failure using structured diagnostics first. */
export function classifyPushdownFailure(err: unknown): ToolErrorCode {
  const diagnostic = err as {
    code?: unknown;
    httpStatus?: unknown;
    pgCode?: unknown;
    exitReason?: unknown;
  } | null;
  const httpStatus = typeof diagnostic?.httpStatus === 'number' ? diagnostic.httpStatus : undefined;
  const pgCode = typeof diagnostic?.pgCode === 'string' ? diagnostic.pgCode : undefined;
  const exitReason =
    diagnostic?.exitReason === 'timeout' ||
    diagnostic?.exitReason === 'oom' ||
    diagnostic?.exitReason === 'crash' ||
    diagnostic?.exitReason === 'error_message'
      ? diagnostic.exitReason
      : undefined;
  // A typed code wins: a ToolError's own, or the host code a connector
  // execution error carries when the connector let a host failure (a browser
  // step's dependency code, say) propagate out of the isolate.
  const typed = toToolErrorCode(diagnostic?.code);
  if (typed) return typed;
  const code = classifyToolError({ httpStatus, pgCode, exitReason, message: getErrorMessage(err) });
  return code === 'INTERNAL' ? 'UPSTREAM_5XX' : code;
}

/**
 * Read a configured feed directly from its source. The selected connector
 * definition must declare the feed's `read` operation; the same feed may also
 * declare `sync`. Persists no events or checkpoint. Multi-replica safe: a pure
 * per-request read with all state in Postgres, runnable on any replica.
 */
export async function readSourceFeed(p: ReadSourceFeedParams): Promise<ReadSourceFeedResult> {
  if (p.window) validateFeedReadWindow(p.window);
  const timeoutMs = remainingReadMs(p);
  const controller = new AbortController();
  const onAbort = () => controller.abort(p.signal?.reason);
  p.signal?.addEventListener('abort', onAbort, { once: true });
  let browser: ReturnType<typeof createSourceReadBridge> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = browser?.deadlineError() ?? sourceReadDeadlineError(p.feedId);
      controller.abort(error);
      reject(error);
    }, timeoutMs);
  });
  let result: ReadSourceFeedResult;
  try {
    result = await Promise.race([
      readSourceFeedWithinDeadline({ ...p, signal: controller.signal }, (bridge) => { browser = bridge; }),
      deadline,
    ]);
  } finally {
    controller.abort();
    if (timer) clearTimeout(timer);
    p.signal?.removeEventListener('abort', onAbort);
  }
  // Once read, and no longer on the source's clock.
  if (p.scope.reader) await recordSourceReads(p.scope.reader, 'live_read', { feedIds: [p.feedId] });
  return result;
}

/** The feed, its connection, and the selected connector contract one source read resolves. */
interface SourceFeedRow {
  id: number;
  feed_key: string;
  config: Record<string, unknown> | null;
  pinned_version: string | null;
  feed_status: string;
  definition_version: string | null;
  feed_operations: unknown;
  read_window_axis: string | null;
  match_paths: unknown;
  connection_id: number;
  connector_key: string;
  auth_profile_id: number | null;
  app_auth_profile_id: number | null;
  device_worker_id: string | null;
  device_owner_user_id: string | null;
  connection_config: Record<string, unknown>;
  linked_entity_ids: unknown;
  mcp_config: Record<string, unknown> | null;
  runtime: Record<string, unknown> | null;
  required_capability: string | null;
  has_compiled_code: boolean | null;
  selected_artifact_hash: string | null;
}

/** Every transport receives the one source-read deadline and cancellation signal. */
async function readSourceFeedWithinDeadline(
  p: ReadSourceFeedParams & { signal: AbortSignal },
  onBrowserBridge: (bridge: ReturnType<typeof createSourceReadBridge>) => void,
): Promise<ReadSourceFeedResult> {
  const sql = getDb();
  let sourceSubscription = false;
  if (p.scope.principal === null && p.automationId != null) {
    const [subscription] = await sourceFeedSubscriptions(sql, p.scope.organizationId, p.feedId, p.automationId);
    if (subscription) {
      p = { ...p, scope: { ...p.scope, principal: subscription.principal, agentId: subscription.agentId } };
      sourceSubscription = true;
    }
  }

  // Resolve the feed + connection, fenced by the SAME visibility compiler the
  // SQL seam uses.
  const vis = `${compileConnectionRowVisibility(p.scope, 'c')}
       ${compileLiveSourceVisibility(p.scope, 'c', 'f')}`;
  const feedRows = (await sql.unsafe(
    `SELECT f.id, f.feed_key, f.config, f.pinned_version, f.status AS feed_status,
            c.id AS connection_id, c.connector_key,
            c.auth_profile_id, c.app_auth_profile_id,
            c.device_worker_id,
            COALESCE(pinned_dw.user_id, (o.metadata::jsonb)->>'personal_org_for_user_id') AS device_owner_user_id,
            COALESCE(c.config, '{}'::jsonb) AS connection_config,
            COALESCE(f.entity_ids, '{}'::bigint[]) || COALESCE(c.entity_ids, '{}'::bigint[]) AS linked_entity_ids,
            cd.version AS definition_version, cd.feed_operations, cd.read_window_axis, cd.match_paths,
            cd.mcp_config, cd.runtime, cd.required_capability,
            cd.has_compiled_code, cd.selected_artifact_hash
     FROM feeds f
     JOIN connections c ON c.id = f.connection_id
     JOIN "organization" o ON o.id = c.organization_id
     LEFT JOIN device_workers pinned_dw ON pinned_dw.id = c.device_worker_id
     LEFT JOIN LATERAL (
       SELECT selected_contract.version, cd0.mcp_config,
              COALESCE(selected_contract.manifest->'runtime', cd0.runtime) AS runtime,
              COALESCE(selected_contract.manifest->>'required_capability', cd0.required_capability) AS required_capability,
              COALESCE((CASE WHEN selected_contract.manifest IS NOT NULL THEN selected_contract.manifest->'feeds_schema' ELSE cd0.feeds_schema END) -> f.feed_key -> 'operations', '[]'::jsonb)
                AS feed_operations,
              (CASE WHEN selected_contract.manifest IS NOT NULL THEN selected_contract.manifest->'feeds_schema' ELSE cd0.feeds_schema END) -> f.feed_key ->> 'readWindowAxis' AS read_window_axis,
              COALESCE((CASE WHEN selected_contract.manifest IS NOT NULL THEN selected_contract.manifest->'feeds_schema' ELSE cd0.feeds_schema END) -> f.feed_key -> 'matchPaths', '[]'::jsonb)
                AS match_paths,
              (
                SELECT cv.compiled_code_hash
                FROM connector_versions cv
                WHERE cv.connector_key = cd0.key
                  AND cv.version = selected_contract.version
                  AND (cv.organization_id = cd0.organization_id
                       OR cv.organization_id IS NULL)
                ORDER BY cv.organization_id NULLS LAST
                LIMIT 1
              ) AS selected_artifact_hash,
              EXISTS (
                -- Does the SELECTED version ship code THIS path can execute?
                --
                -- Mirrors resolveConnectorCodeForKey's own resolution: the
                -- selected version, org artifact preferred over the shared
                -- one. source_path is deliberately NOT part of it, and that is
                -- not an oversight — resolveConnectorCode() reads only
                -- compiled_code (recompiling from source_code when the config
                -- hash moved) and otherwise falls through to the bundled file;
                -- it never loads source_path. queue-service's
                -- resolveActiveConnectorVersion DOES accept source_path, but
                -- that is a laxer readiness gate, and device manifests set it to
                -- device-manifest://... precisely as a non-executable marker.
                -- Adopting that union here would classify every device connector
                -- as having code and break this routing outright.
                SELECT 1
                FROM connector_versions cv
                WHERE cv.connector_key = cd0.key
                  -- Definition metadata may fall back to the active row when
                  -- a pinned historical definition was archived, but code
                  -- execution remains pinned. Inspect that same artifact here
                  -- so a compiled historical version never gets misrouted to
                  -- the device read lane.
                  AND cv.version = selected_contract.version
                  AND (cv.organization_id = cd0.organization_id
                       OR cv.organization_id IS NULL)
                  AND cv.compiled_code IS NOT NULL
                  AND cv.compiled_code <> ''
              ) AS has_compiled_code
       FROM connector_definitions cd0
       LEFT JOIN LATERAL (${pinnedDeviceConnectorContractSql({ connectorKey: 'c.connector_key',
         organizationId: 'c.organization_id', deviceWorkerId: 'c.device_worker_id',
         pinnedVersion: 'f.pinned_version', defaultVersion: 'cd0.version' })}) selected_contract ON TRUE
       WHERE cd0.key = c.connector_key
         AND (
           (f.pinned_version IS NULL AND cd0.status = 'active')
           OR (
             f.pinned_version IS NOT NULL
             AND (cd0.version = f.pinned_version OR cd0.status = 'active')
           )
         )
         AND cd0.organization_id = $2
       -- Prefer exact historical metadata when it exists, matching
       -- check-due-feeds. Device-manifest upgrades archive the previous
       -- definition, so a pinned artifact may have no matching row; falling back
       -- to the active definition for the same key keeps the feed's declared
       -- operations readable instead of reporting the feed as read-incapable.
       ORDER BY (cd0.version = f.pinned_version) DESC,
                (cd0.status = 'active') DESC,
                cd0.updated_at DESC,
                cd0.id DESC
       LIMIT 1
     ) cd ON TRUE
     WHERE f.id = $1
       AND f.organization_id = $2
       AND f.deleted_at IS NULL
       AND c.deleted_at IS NULL
       AND c.status = 'active'
       ${vis}
     LIMIT 1`,
    [p.feedId, p.scope.organizationId],
  )) as unknown as SourceFeedRow[];

  if (feedRows.length === 0) {
    throw new ToolError(
      'NOT_FOUND',
      `feed '${p.feedId}' not found or not accessible`,
    );
  }
  const feed = feedRows[0];
  if (p.automationId != null) {
    const actor = await resolveActingPrincipal(sql, { organizationId: p.scope.organizationId, sessionAutomationId: p.automationId });
    const policy = await resolveConnectorPolicy({ skipCallerAllowlists: true, organizationId: p.scope.organizationId, connectionId: Number(feed.connection_id), actor,
      operation: { connector_key: feed.connector_key, operation_key: DEVICE_FEED_READ_ACTION_KEY, kind: 'read' }, sql });
    if (!runsWithoutHold(policy.effect)) throw new ToolError('PERMISSION', 'Automation source read requires an Auto connector policy.');
  }
  const feedOperations = Array.isArray(feed.feed_operations) ? feed.feed_operations : [];
  const readWindowAxis = feed.read_window_axis?.trim() || undefined;
  const sourceRevision = createHash('sha256').update(stableJson({
    feedId: feed.id, feedKey: feed.feed_key, connectionId: feed.connection_id,
    connectorKey: feed.connector_key, config: feed.config,
    connectionConfig: feed.connection_config, version: feed.pinned_version ?? feed.definition_version,
    artifact: feed.selected_artifact_hash, mcpConfig: feed.mcp_config, device: feed.device_worker_id,
    authProfile: feed.auth_profile_id, appAuthProfile: feed.app_auth_profile_id,
    operations: feedOperations, readWindowAxis,
  })).digest('hex');
  if (p.sourceRevision && p.sourceRevision !== sourceRevision) {
    throw new ToolError('VALIDATION', 'Source configuration changed during the window read; restart the window.');
  }
  const finish = (result: ReadSourceFeedResult): ReadSourceFeedResult => {
    assertFeedReadWindow(result, p.window, readWindowAxis);
    return { ...result, sourceRevision, linkedEntityIds: parsePgNumberArray(feed.linked_entity_ids) };
  };
  if (!feedOperations.includes('read')) {
    throw new ToolError(
      'VALIDATION',
      `feed '${p.feedId}' does not support source reads`,
    );
  }
  if (p.match) {
    const matchPaths = Array.isArray(feed.match_paths) ? feed.match_paths : [];
    if (!matchPaths.includes(p.match.path)) {
      throw new ToolError('VALIDATION', `feed '${p.feedId}' cannot filter on '${p.match.path}'`);
    }
    if (p.match.values.length === 0) {
      throw new ToolError('VALIDATION', 'A feed match needs at least one value.');
    }
  }
  if (p.window && !readWindowAxis) {
    throw new ToolError(
      'VALIDATION',
      `feed '${p.feedId}' does not declare a source-time window axis`,
    );
  }

  const feedConfig = (feed.config ?? {}) as Record<string, unknown>;
  remainingReadMs(p);

  // Native device connectors (apple.*, os.shell, chrome.*, …) are
  // metadata-only on the server: there is no compiled bundle to run, so their
  // live reads are served natively over the device action queue. `runtime` is
  // descriptive; the absence of executable code is the deciding fact.
  // Bundled connectors may have no stored compiled_code, so include the bundle
  // catalog in that check.
  const hasConnectorCode =
    feed.has_compiled_code === true || findBundledConnectorFile(feed.connector_key) !== null;
  const metadataOnlyDeviceConnector = isMetadataOnlyDeviceConnector(
    feed.runtime,
    hasConnectorCode
  );
  // Compiled connectors can also drive a pinned browser. Gate before choosing
  // the reader; synchronous source reads cannot wait for owner approval.
  if (feed.device_worker_id !== null || metadataOnlyDeviceConnector) {
    const access = decideDeviceAccess(p.scope.chatAccess);
    if (access !== 'run') {
      throw new ToolError(
        'PERMISSION',
        access === 'refuse' ? DEVICE_ACCESS_REFUSED : DEVICE_READ_NEEDS_OWNER
      );
    }
  }
  // Preserve the existing active-only contract for ordinary source adapters.
  // A metadata-only device feed gets one exception: its canonical readiness
  // preflight may explain why reconciliation auto-paused it. It still cannot
  // dispatch while paused.
  if (feed.feed_status !== 'active' && !metadataOnlyDeviceConnector) {
    throw new ToolError('NOT_FOUND', `feed '${p.feedId}' not found or not accessible`);
  }

  if (p.match && (metadataOnlyDeviceConnector || !hasConnectorCode)) {
    throw new ToolError('VALIDATION', 'Only compiled connector feeds can filter source reads by match.');
  }

  if (p.recoveryId && !hasConnectorCode) throw new BrowserInterruptionError('recovery_unavailable', 'Recovery is only valid for its original compiled browser source read.');
  if (metadataOnlyDeviceConnector) {
    if (p.window) {
      throw new ToolError('VALIDATION', 'This device reader does not support source-time windows.');
    }
    remainingReadMs(p);
    return readDeviceFeed({
      organizationId: p.scope.organizationId,
      automationId: p.automationId,
      visibilityUserId: p.scope.principal,
      feedId: Number(feed.id),
      feedKey: feed.feed_key,
      // Same precedence as the compiled path below: connection config first,
      // feed config wins. No credentials — a device connector authenticates as
      // the logged-in desktop app, and the worker never receives secrets.
      feedConfig: mergeExecutionConfig(feed.connection_config, feedConfig),
      connectionId: Number(feed.connection_id),
      connectorKey: feed.connector_key,
      connectorVersion: feed.pinned_version ?? feed.definition_version,
      manifestHash: feed.selected_artifact_hash,
      connectorRuntime: feed.runtime,
      deviceOwnerUserId: feed.device_owner_user_id,
      deviceWorkerId: feed.device_worker_id,
      feedStatus: feed.feed_status,
      requiredCapability: feed.required_capability,
      query: p.query,
      cursor: p.cursor,
      limit: p.limit,
      offset: p.offset,
      sort: p.sort,
      signal: p.signal,
    });
  }

  // Adapter and compiled reads reach the shared source, so they are admitted
  // per connection. A device-pinned read runs on its member's own device.
  if (feed.device_worker_id !== null) {
    return readLiveSourceFeed(p, feed, feedConfig, sourceRevision, sourceSubscription, finish, onBrowserBridge);
  }
  const slot = await sourceAdmission.acquire(Number(feed.connection_id), {
    callerClass: sourceCallerClassOfAccess(p.scope.chatAccess), deadlineAt: p.deadlineAt, signal: p.signal,
  });
  let rateLimited = false;
  try {
    return await raceAbort(readLiveSourceFeed(p, feed, feedConfig, sourceRevision, sourceSubscription, finish, onBrowserBridge), p.signal);
  } catch (error) {
    rateLimited = (error as { httpStatus?: unknown } | null)?.httpStatus === 429;
    throw error;
  } finally {
    slot.release({ rateLimited });
  }
}

/** Read a resolved feed from its source adapter or compiled connector. */
async function readLiveSourceFeed(
  p: ReadSourceFeedParams & { signal: AbortSignal },
  feed: SourceFeedRow,
  feedConfig: Record<string, unknown>,
  sourceRevision: string,
  sourceSubscription: boolean,
  finish: (result: ReadSourceFeedResult) => ReadSourceFeedResult,
  onBrowserBridge: (bridge: ReturnType<typeof createSourceReadBridge>) => void,
): Promise<ReadSourceFeedResult> {
  remainingReadMs(p);
  const adapterResult = p.recoveryId ? null : await raceAbort(readSourceFeedFromAdapter({
    organizationId: p.scope.organizationId,
    connectionId: Number(feed.connection_id),
    connectorKey: feed.connector_key,
    feedKey: feed.feed_key,
    mcpConfig: feed.mcp_config,
    feedConfig,
    connectionConfig: feed.connection_config,
    query: p.query,
    cursor: p.cursor,
    window: p.window,
    limit: p.limit,
    offset: p.offset,
    sort: p.sort,
    signal: p.signal,
    deadlineAt: p.deadlineAt,
  }), p.signal);
  if (adapterResult) {
    return finish({ ...adapterResult, columns: adapterResult.columns ?? [] });
  }

  const compiledCode = await raceAbort(resolveConnectorCodeForKey(
    feed.connector_key,
    p.scope.organizationId,
    feed.pinned_version ?? feed.definition_version
  ), p.signal);

  const { credentials, connectionCredentials, sessionState, httpAuth, onHttpFetch } = await raceAbort(resolveExecutionAuth({
    organizationId: p.scope.organizationId,
    connectionId: feed.connection_id,
    authProfileId: Number(feed.auth_profile_id) || null,
    appAuthProfileId: Number(feed.app_auth_profile_id) || null,
    credentialDb: getDb(),
    logContext: { feedId: String(p.feedId) },
    logMessage: 'Failed to resolve feed source-read credentials',
  }), p.signal);

  // Same merge order as feed-sync / worker poll:
  // connection.config → credentials → feed config → egress.
  // Feed-level keys win so a feed can override connection-level settings.
  const config = {
    ...mergeExecutionConfig(feed.connection_config, connectionCredentials, feedConfig),
    ...dbEgressConfig(),
  };

  remainingReadMs(p);
  // Bundled cloud code can change before its catalog version is refreshed.
  // Bind the read/recovery to the exact bytes passed to the executor below.
  const artifactHash = computeCodeHash(compiledCode);
  const browser = createSourceReadBridge({ ...feed, selected_artifact_hash: artifactHash }, {
    scope: p.scope, automationId: p.automationId, feedId: p.feedId,
    deadlineAt: p.deadlineAt, flowId: p.flowId, recoveryId: p.recoveryId,
    requestHash: sourceRecoveryHash({ feedId: feed.id, revision: sourceRevision, artifact: artifactHash,
      query: p.query, cursor: p.cursor, limit: p.limit, offset: p.offset,
      sort: p.sort, window: p.window, match: p.match }),
    sourceSubscriptionScopeKey: sourceSubscription
      ? sourceFeedScopeKey(feed.config, feed.pinned_version ?? feed.definition_version) : undefined,
  }, p.signal);
  onBrowserBridge(browser);
  return browser.run(async () => {
    const result = await executeCompiledConnector({
      compiledCode,
      job: {
        mode: 'read',
        feedId: feed.id,
        feedKey: feed.feed_key,
        query: p.query,
        cursor: p.cursor,
        window: p.window,
        config,
        // Same whitelist as feed-sync: bundled connectors receive deployment
        // provider keys (Reddit/GitHub/Maps), org-supplied code does not in cloud.
        env: {
          ...connectorRunEnv({
            organizationSupplied: findBundledConnectorFile(feed.connector_key) === null,
            cloud: isCloudMode(),
          }),
          ...dbEgressConfig(),
        },
        sessionState,
        browser: await raceAbort(connectionBrowserGrant(p.scope.organizationId, feed.connection_id, feed.pinned_version ?? feed.definition_version), p.signal),
        credentials,
        httpAuth,
        limit: p.limit,
        offset: p.offset,
        sort: p.sort,
        match: p.match,
      },
      hooks: {
        onHttpFetch, signal: p.signal,
        onChromeDispatch: browser.onChromeDispatch,
      },
      timeoutMs: remainingReadMs(p),
    });

    if (result.mode !== 'read') {
      throw new Error(`Expected read result, got mode=${result.mode}`);
    }
    return finish({
      rows: result.rows,
      rowCursors: result.rowCursors,
      columns: result.columns ?? [],
      total: result.total,
      nextCursor: result.nextCursor,
      hasMore: result.hasMore,
      window: result.window,
    });
  });
}
