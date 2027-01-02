import type { ConnectorOperationRequest, ConnectorOperationResult } from '@lobu/connector-sdk';
import type {
  AgentTurnEvent,
  AgentTurnInput,
  AgentTurnOutput,
  AgentTurnSteer,
  RuntimeExecRequest,
  RuntimeExecResult,
} from '../agent-turn/types.js';
import type {
  AuthResult,
  ConnectorBrowserRequirement,
  ConnectorWebhookSchema,
  EventEnvelope,
  FeedReadMatch,
  QueryContext,
  SyncCredentials,
  WebhookRegistration,
} from '@lobu/connector-sdk';
import type { ToolErrorCode } from '@lobu/core/connector-query-errors';
import type { ConnectorHttpRequest, ConnectorHttpResponse } from '@lobu/core/contracts/worker/protocol';

/**
 * Executor mode discriminator. The executor speaks the same V1 SDK shapes
 * the connector code expects: `SyncContext` / `ActionContext` / `AuthContext`
 * in, `SyncResult` / `ActionResult` / `AuthResult` out, no envelope.
 */
export type ExecutorJob = {
  /** Gateway-issued resource grant; not connector config. */
  browser?: ConnectorBrowserRequirement;
  /** HTTP credentials stay in the gateway; every fetch uses the host hook. */
  httpAuth?: boolean;
} & (
  | {
      mode: 'sync';
      feedKey?: string | null;
      /** Feed-instance id (feeds.id) — namespaces emitted origin_ids per feed. */
      feedId?: number | null;
      config: Record<string, unknown>;
      checkpoint: Record<string, unknown> | null;
      entityIds: number[];
      credentials: SyncCredentials | null;
      sessionState: Record<string, unknown> | null;
      env: Record<string, string | undefined>;
    }
  | {
      mode: 'action';
      actionKey: string;
      /** The operation run executing this action; surfaced to the connector as `ctx.run.id`. */
      runId: string;
      actionInput: Record<string, unknown>;
      config: Record<string, unknown>;
      credentials: SyncCredentials | null;
      sessionState: Record<string, unknown> | null;
      env: Record<string, string | undefined>;
    }
  | {
      /** Listener setup only; records are delivered by the browser notification transport. */
      mode: 'observe';
      feedId: number;
      feedKey: string;
      checkpoint: Record<string, unknown> | null;
      config: Record<string, unknown>;
      credentials: SyncCredentials | null;
      sessionState: Record<string, unknown> | null;
      env: Record<string, string | undefined>;
    }
  | {
      mode: 'authenticate';
      config: Record<string, unknown>;
      previousCredentials: Record<string, unknown> | null;
      env: Record<string, string | undefined>;
    }
  | {
      mode: 'query';
      query: string;
      exactMatch?: QueryContext['exactMatch'];
      selection?: QueryContext['selection'];
      config: Record<string, unknown>;
      credentials: SyncCredentials | null;
      sessionState: Record<string, unknown> | null;
      env: Record<string, string | undefined>;
      limit?: number;
      offset?: number;
      sort?: { column: string; order: 'asc' | 'desc' };
    }
  | {
      // Configured feed read: source-native filtering with no platform copy.
      mode: 'read';
      feedKey: string;
      feedId?: number | null;
      query?: string;
      cursor?: string;
      window?: { start: string; end: string };
      config: Record<string, unknown>;
      credentials: SyncCredentials | null;
      sessionState: Record<string, unknown> | null;
      env: Record<string, string | undefined>;
      limit?: number;
      offset?: number;
      sort?: { column: string; order: 'asc' | 'desc' };
      match?: FeedReadMatch;
    }
  | {
      // Subscribe with the provider at connect time so deliveries flow to
      // `callbackUrl` (`/api/v1/webhooks/:connectionId`). Runs once per
      // connection, not per delivery. Returns the provider subscription id +
      // signing secret to persist on the connection.
      mode: 'webhook_register';
      config: Record<string, unknown>;
      credentials: SyncCredentials | null;
      sessionState: Record<string, unknown> | null;
      callbackUrl: string;
      env: Record<string, string | undefined>;
    }
  | {
      // One turn of an agent conversation. Not connector code: `compiledCode`
      // is Lobu's own agent-session guest bundle. `credentials.accessToken` is
      // the gateway's own credential for this turn (a signed worker token,
      // never a real provider key): the host pins it onto every
      // gateway request, and the guest sees only the vault's placeholder.
      mode: 'agent_turn';
      turn: AgentTurnInput;
      config: Record<string, unknown>;
      credentials: SyncCredentials | null;
      sessionState: Record<string, unknown> | null;
      env: Record<string, string | undefined>;
    }
  | {
      // Map one verified provider delivery through a `record` feed's
      // `webhook.normalize`. Carries no credentials or session state; callers
      // run it with no allowed domains, so normalization is a pure mapping.
      mode: 'webhook_record';
      feedKey: string;
      eventType: string;
      payload: unknown;
      receivedAt: string;
      /** The feed instance config only. */
      config: Record<string, unknown>;
      env: Record<string, string | undefined>;
    }
  | {
      // Tear down the provider subscription created by `webhook_register` when
      // the connection is removed.
      mode: 'webhook_unregister';
      config: Record<string, unknown>;
      credentials: SyncCredentials | null;
      sessionState: Record<string, unknown> | null;
      externalId: string;
      env: Record<string, string | undefined>;
    });

/**
 * Result shape returned by the executor. One discriminated union per mode
 * mirrors the SDK's `ActionResult` / `AuthResult` directly. Sync is
 * commit-only: events and checkpoints leave through `hooks.onCommit` as the
 * connector commits them, never collected onto the result.
 */
export type ExecutorResult =
  | { mode: 'observe' }
  | {
      mode: 'sync';
      /** How the pass ended; see the SDK's `SyncResult.status`. */
      status: 'complete' | 'more';
      auth_update?: Record<string, unknown> | null;
      metadata?: Record<string, unknown>;
    }
  | {
      mode: 'action';
      output: Record<string, unknown>;
      /**
       * Set when the action returned `success: false`: its message. `output`
       * then holds what it reported alongside, such as a refusal `code`.
       */
      error?: string;
      /** The refusal's typed cause, when the action named a catalog code. */
      error_code?: ToolErrorCode;
    }
  | {
      mode: 'authenticate';
      auth: AuthResult;
    }
  | {
      mode: 'query';
      rows: Record<string, unknown>[];
      columns?: { name: string; type: string }[];
      total?: number;
    }
  | {
      mode: 'read';
      rows: Record<string, unknown>[];
      rowCursors?: string[];
      columns?: { name: string; type: string }[];
      total?: number;
      nextCursor?: string;
      hasMore?: boolean;
      window?: { start: string; end: string; axis: string };
    }
  | {
      mode: 'webhook_register';
      registration: WebhookRegistration;
      /**
       * The connector's declarative `definition.webhook` scheme. The verifier
       * (gateway ingest hot path) needs `signatureHeader`/`algorithm`/etc. to
       * check provider HMACs, but those fields are NOT persisted to the
       * `connector_definitions` catalog. Returning the scheme here lets the
       * server stamp it onto the connection in the same round-trip as the
       * minted secret + externalId — no extra catalog column / migration.
       */
      webhookScheme: ConnectorWebhookSchema | null;
    }
  | {
      mode: 'agent_turn';
      turn: AgentTurnOutput;
    }
  | {
      mode: 'webhook_record';
      event: EventEnvelope | null;
    }
  | {
      mode: 'webhook_unregister';
    };

export interface ExecutionHooks {
  /** Gateway-bound HTTP execution. The callback and its authority never enter the guest. */
  onHttpFetch?: (request: ConnectorHttpRequest, signal?: AbortSignal) => Promise<ConnectorHttpResponse>;
  /**
   * Stop the run from outside: the guest is terminated and `execute` rejects
   * with the abort as its error. An agent turn arms this when the gateway's
   * heartbeat answers `continue: false` — the human cancelled — so the model
   * stops mid-turn instead of spending the rest of the wall clock.
   */
  signal?: AbortSignal;
  /** Agent turns: the guest emitted a token or ended a message, mid-stream. */
  onTurnEvent?: (event: AgentTurnEvent) => Promise<void> | void;
  /**
   * Agent turns: messages that arrived for the conversation while the turn
   * was running, taken once each in arrival order. The guest asks at the
   * points pi drains steering — after an assistant message and after a tool
   * result — and hands what it gets to `agent.steer()`.
   */
  takeSteering?: () => ReadonlyArray<AgentTurnSteer>;
  /**
   * Agent turns on a sandbox-pinned conversation: run one bash command in the
   * remote runtime. The host owns the call — the gateway's exec route, the
   * turn's own token — so the guest never holds a credential or an egress.
   */
  onRuntimeExec?: (request: RuntimeExecRequest) => Promise<RuntimeExecResult>;
  /**
   * Sync runs: persist one chunk of a `ctx.commit` — its events and, on the
   * chunk that completes the commit, the checkpoint (`null` otherwise, and
   * when the connector left the checkpoint unchanged). Resolve only once both
   * are durable; a rejection terminates the run, so the connector never
   * proceeds past a commit that did not land.
   */
  onCommit?: (events: EventEnvelope[], checkpoint: Record<string, unknown> | null) => Promise<void> | void;
  /** Auth runs: connector emitted an artifact (QR/redirect/prompt/status). */
  onAuthArtifact?: (artifact: Record<string, unknown>) => Promise<void> | void;
  /** Auth runs: connector paused until a named signal arrives. */
  onAwaitAuthSignal?: (
    name: string,
    options?: { timeoutMs?: number }
  ) => Promise<Record<string, unknown>>;
  /**
   * Sync runs: connector code invoked
   * `ctx.browser.dispatch(actionKey, actionInput)`.
   * The host (connector-worker daemon) forwards the call to the gateway
   * (POST /api/workers/dispatch-chrome-action), which inserts a chrome
   * connector action run, waits for the paired Owletto extension to claim
   * and complete it, and returns the observation. Implementations MUST
   * reject when no extension is reachable.
   */
  onChromeDispatch?: (
    actionKey: string,
    actionInput: Record<string, unknown>
  ) => Promise<Record<string, unknown>>;
  /** Action runs: delegate through the existing operation admission and device execution path. */
  onOperationExecute?: (request: ConnectorOperationRequest) => Promise<ConnectorOperationResult>;
}

/**
 * Pluggable executor interface. The canonical implementation is `IsolateExecutor`;
 * the seam stays around so tests can stub it.
 */
export interface SyncExecutor {
  execute(
    compiledCode: string,
    job: ExecutorJob,
    hooks?: ExecutionHooks
  ): Promise<ExecutorResult>;
}

export type ConnectorExitReason = 'ok' | 'error_message' | 'timeout' | 'oom' | 'crash';

/**
 * A structured outcome the connector itself declared on the error it threw.
 * `withheld`: the source deliberately withholds the record (SourceWithheldError).
 * `AUTH_MISSING`: the source is signed out. `AUTH_INVALID`: the source rejects
 * the credential or account it was given (a revoked token, the wrong account).
 * Both stop collection until a person signs in.
 */
const CONNECTOR_ERROR_CODES = ['withheld', 'AUTH_MISSING', 'AUTH_INVALID'] as const;
export type ConnectorErrorCode = (typeof CONNECTOR_ERROR_CODES)[number];

/** Guest-reported, so validated on the host side of the boundary. */
export function toConnectorErrorCode(value: unknown): ConnectorErrorCode | undefined {
  return (CONNECTOR_ERROR_CODES as readonly unknown[]).includes(value)
    ? (value as ConnectorErrorCode)
    : undefined;
}

/**
 * The source's own error code, for telemetry only. Guest-reported, so the host
 * keeps it only when it is shaped like a code and cannot be prose or a secret.
 */
export function toSourceErrorCode(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Z0-9_]{1,64}$/.test(value) ? value : undefined;
}

export interface ConnectorExecutionDiagnostics {
  exitCode: number | null;
  exitSignal: string | null;
  outputTail: string;
  exitReason: ConnectorExitReason;
  httpStatus?: number;
  /** Validated PostgreSQL SQLSTATE; distinct from connector outcome codes. */
  pgCode?: string;
  /** See {@link toSourceErrorCode}. Never affects retries, callers or permissions. */
  sourceCode?: string;
  /**
   * The connector's own outcome, or the code of a host capability failure (a
   * browser step's, say) the connector let propagate.
   */
  code?: ConnectorErrorCode | ToolErrorCode;
}

export class ConnectorExecutionError extends Error implements ConnectorExecutionDiagnostics {
  exitCode: number | null;
  exitSignal: string | null;
  outputTail: string;
  exitReason: ConnectorExitReason;
  httpStatus?: number;
  pgCode?: string;
  sourceCode?: string;
  code?: ConnectorErrorCode | ToolErrorCode;

  constructor(
    message: string,
    diagnostics: ConnectorExecutionDiagnostics,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = 'ConnectorExecutionError';
    this.exitCode = diagnostics.exitCode;
    this.exitSignal = diagnostics.exitSignal;
    this.outputTail = diagnostics.outputTail;
    this.exitReason = diagnostics.exitReason;
    this.httpStatus = diagnostics.httpStatus;
    if (diagnostics.pgCode) this.pgCode = diagnostics.pgCode;
    if (diagnostics.sourceCode) this.sourceCode = diagnostics.sourceCode;
    if (diagnostics.code) this.code = diagnostics.code;
  }
}

/** Per-stream ring buffer that preserves the most recent bytes. */
export class RingBuffer {
  private chunks: string[] = [];
  private size = 0;
  constructor(private readonly cap: number) {}

  append(chunk: string): void {
    if (!chunk) return;
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.size > this.cap && this.chunks.length > 0) {
      const front = this.chunks[0];
      const overflow = this.size - this.cap;
      if (front.length <= overflow) {
        this.size -= front.length;
        this.chunks.shift();
      } else {
        this.chunks[0] = front.slice(overflow);
        this.size -= overflow;
      }
    }
  }

  toString(): string {
    return this.chunks.join('');
  }
}
