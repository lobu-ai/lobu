/**
 * Structured error taxonomy for connector and query (read) tool paths — lobu#2051 (Item 2).
 *
 * This is a *separate* catalog from `AGENT_ERRORS` (errors.ts), which is
 * agent-turn/worker-scoped and wired to `classifyError → renderAgentError → CTA`.
 * Connector/query tools (query_sql, query_sdk, run_sdk, manage_connections.test,
 * connector pushdown) do not go through that pipeline, so folding these codes into
 * `AgentErrorCode` would couple two unrelated flows. Instead this mirrors the
 * `OrchestratorError` precedent (a typed `code` + a `retryable` flag).
 *
 * Two consumers:
 *  - the caller / auto-retry layer branches on `retryable` (retry transient codes,
 *    never retry permanent ones) and correlates a failure via `call_id`;
 *  - the human/agent reads a stable `code` instead of a flaky message string.
 *
 * `retryable` is a *static property of the code*, not something each throw site
 * decides: `RATE_LIMITED` is always retryable, `AUTH_MISSING` never is. Throw sites
 * pick the right code; the catalog is the single source of truth for retryability.
 */

export type ToolErrorCode =
  // ── permanent: retrying the identical call cannot succeed ──
  /** No auth profile configured for a connector that requires one. */
  | "AUTH_MISSING"
  /** Browser work stopped; an explicit bounded recovery or human handoff is required. */
  | "BROWSER_INTERRUPTED"
  /** Credentials were rejected by the upstream (HTTP 401/403). */
  | "AUTH_INVALID"
  /** Connector / feed / connection / resource does not exist (HTTP 404). */
  | "NOT_FOUND"
  /** Malformed args or SQL, or a read-only violation. */
  | "VALIDATION"
  /** Denied by org-scope / cross-org visibility rules. */
  | "PERMISSION"
  /**
   * `manage_entity update` sent `manual_edit: true`, but the caller may not
   * assert a person's edit: it lacks the `entities:manual_edit` scope, or an
   * agent, MCP session or Automation is behind the call (HTTP 403).
   */
  | "MANUAL_EDIT_NOT_ALLOWED"
  /**
   * A state the call requires is not met, so nothing ran; fix it before
   * retrying (HTTP 409). E.g. `manage_entity update` sent `expected` and a
   * field's live value no longer matches it (re-read and retry with the
   * current values), or a device operation's browser is not paired or its
   * setup or permission is missing (complete the setup).
   */
  | "PRECONDITION_FAILED"
  /**
   * The action ran and its target refused it: a shell command exited non-zero,
   * the element to click was covered, the selector matched nothing. Retrying
   * the identical call meets the same refusal; change the input or the
   * target's state first (HTTP 422). A browser tab that closed is
   * UPSTREAM_UNAVAILABLE, not this.
   */
  | "ACTION_FAILED"
  /**
   * A browser ref action's ref no longer resolves: the page re-rendered or
   * navigated, or a newer snapshot replaced it. Take a fresh accessibility
   * snapshot and act on its ref (HTTP 422).
   */
  | "STALE_REF"
  /**
   * `type_ref` with `require_empty` met a field that already holds text or
   * embedded content, so nothing was typed. Leave the field alone, or clear it
   * deliberately before typing (HTTP 422).
   */
  | "FIELD_NOT_EMPTY"
  // ── transient: the same call may succeed on retry ──
  /** Upstream throttled the request (HTTP 429 / too many requests). */
  | "RATE_LIMITED"
  /** Upstream request or DB statement timed out (e.g. PG 57014). */
  | "UPSTREAM_TIMEOUT"
  /** Upstream server error (HTTP 5xx). */
  | "UPSTREAM_5XX"
  /** Network-level failure reaching the upstream (econnrefused/reset/dns/socket). */
  | "NETWORK"
  /** Connector execution, or the browser tab or debugger it drives, was unavailable (oom/crash/closed) — retry once. */
  | "UPSTREAM_UNAVAILABLE"
  // ── fallback ──
  /** Unclassified failure. Non-retryable by default (don't mask real bugs behind retries). */
  | "INTERNAL";

export interface ToolErrorSpec {
  /** Whether retrying the identical call (no other change) may succeed. */
  retryable: boolean;
  /** Default human-facing message when the throw site supplies none. */
  message: string;
}

export const TOOL_ERRORS: Record<ToolErrorCode, ToolErrorSpec> = {
  AUTH_MISSING: {
    retryable: false,
    message: "No auth profile is configured for this connector.",
  },
  BROWSER_INTERRUPTED: {
    retryable: false,
    message:
      "Browser reading was interrupted; see interruption.reason for the next step.",
  },
  AUTH_INVALID: {
    retryable: false,
    message: "The connector's credentials were rejected.",
  },
  NOT_FOUND: {
    retryable: false,
    message: "The requested resource was not found.",
  },
  VALIDATION: {
    retryable: false,
    message: "The request was malformed.",
  },
  PERMISSION: {
    retryable: false,
    message: "Not permitted in this organization scope.",
  },
  MANUAL_EDIT_NOT_ALLOWED: {
    retryable: false,
    message:
      "This caller may not assert a manual edit; it needs the entities:manual_edit scope and no agent, MCP session or Automation behind it.",
  },
  PRECONDITION_FAILED: {
    retryable: false,
    message:
      "A required state is not met, so nothing ran; fix it before retrying.",
  },
  ACTION_FAILED: {
    retryable: false,
    message:
      "The action ran and its target refused it; change the input or the target's state before retrying.",
  },
  STALE_REF: {
    retryable: false,
    message:
      "The element reference no longer resolves; take a new accessibility snapshot and use its ref.",
  },
  FIELD_NOT_EMPTY: {
    retryable: false,
    message: "The field already holds content, so nothing was typed.",
  },
  RATE_LIMITED: {
    retryable: true,
    message: "The upstream rate limit was hit; retry shortly.",
  },
  UPSTREAM_TIMEOUT: {
    retryable: true,
    message: "The upstream request timed out.",
  },
  UPSTREAM_5XX: {
    retryable: true,
    message: "The upstream server returned an error.",
  },
  NETWORK: {
    retryable: true,
    message: "A network error occurred reaching the upstream.",
  },
  UPSTREAM_UNAVAILABLE: {
    retryable: true,
    message:
      "The connector process, or the browser tab it drives, was unavailable.",
  },
  INTERNAL: {
    retryable: false,
    message: "An internal error occurred.",
  },
};

/** Whether a code is retryable, per the catalog. */
export function isRetryable(code: ToolErrorCode): boolean {
  return TOOL_ERRORS[code].retryable;
}

/** Parse a `ToolErrorCode` from an unknown value (payload/DB boundary). */
export function toToolErrorCode(value: unknown): ToolErrorCode | undefined {
  if (typeof value !== "string") return undefined;
  return Object.getOwnPropertyDescriptor(TOOL_ERRORS, value) !== undefined
    ? (value as ToolErrorCode)
    : undefined;
}

/**
 * A typed error for connector/query paths that already *throw* (as opposed to the
 * soft-error paths, which carry `{ code, retryable }` on their result object).
 *
 * `callId` is stamped at the `executeTool` boundary so a thrown failure can be
 * correlated across logs/audit with the single tool invocation that produced it.
 */
export class ToolError extends Error {
  readonly name = "ToolError";
  readonly code: ToolErrorCode;
  readonly retryable: boolean;
  /** Per-invocation correlation id, stamped at the executeTool boundary. */
  callId?: string;

  constructor(
    code: ToolErrorCode,
    message?: string,
    options?: { cause?: unknown; callId?: string }
  ) {
    super(message ?? TOOL_ERRORS[code].message, { cause: options?.cause });
    this.code = code;
    this.retryable = TOOL_ERRORS[code].retryable;
    this.callId = options?.callId;
  }

  toJSON(): {
    code: ToolErrorCode;
    retryable: boolean;
    message: string;
    call_id?: string;
  } {
    return {
      code: this.code,
      retryable: this.retryable,
      message: this.message,
      ...(this.callId ? { call_id: this.callId } : {}),
    };
  }
}

/** Narrow an unknown thrown value to a `ToolError`. */
export function isToolError(error: unknown): error is ToolError {
  return error instanceof ToolError;
}

/**
 * A structured signal describing an upstream/execution failure. Any field that is
 * present is trusted over the message string. `message` is the last-resort input:
 * keyword matching is fragile (a user's data can contain "429" or "timeout"), so it
 * only runs when no structured field classifies the error.
 */
export interface ToolErrorSignal {
  /** HTTP status from an upstream call (connector remote API). */
  httpStatus?: number;
  /** PostgreSQL SQLSTATE, e.g. "57014" (query_canceled / statement timeout). */
  pgCode?: string;
  /** Connector run exit reason, when the failure came from the executor. */
  exitReason?: "timeout" | "oom" | "crash" | "error_message";
  /** Whether an upstream HTTP layer already judged this transient (from withHttpRetry). */
  transient?: boolean;
  /** Raw message — used only as a fallback when nothing above classifies. */
  message?: string;
}

const RATE_LIMIT_MESSAGE_KEYWORDS = ["429", "rate limit", "too many requests"];

const NETWORK_MESSAGE_KEYWORDS = [
  "network",
  "econnrefused",
  "etimedout",
  "enotfound",
  "econnreset",
  "epipe",
  "eai_again",
  "fetch failed",
  "socket",
  "connection reset",
  "connection refused",
  "connection terminated",
  "connection timeout",
  "service unavailable",
  "gateway timeout",
  "server closed",
];

/**
 * Map a structured signal (preferred) — or, as a last resort, a message string —
 * to a `ToolErrorCode`. Precedence: HTTP status → PG code → run exit reason
 * → explicit `transient` judgment → message keywords → `INTERNAL`.
 *
 * This replaces the duplicated keyword lists in connector-sdk/src/retry.ts; those
 * should source their retry decision from `isRetryable(classifyToolError(...))`.
 */
export function classifyToolError(signal: ToolErrorSignal): ToolErrorCode {
  const { httpStatus, pgCode, exitReason, transient, message } = signal;

  if (typeof httpStatus === "number") {
    if (httpStatus === 429) return "RATE_LIMITED";
    if (httpStatus === 401 || httpStatus === 403) return "AUTH_INVALID";
    if (httpStatus === 404) return "NOT_FOUND";
    if (httpStatus === 408 || httpStatus === 504) return "UPSTREAM_TIMEOUT";
    if (httpStatus >= 500) return "UPSTREAM_5XX";
    if (httpStatus >= 400) return "VALIDATION";
  }

  // Only a real 5-char SQLSTATE is authoritative here. The postgres.js driver also
  // surfaces connection-level failures with a non-SQLSTATE `code` (e.g.
  // 'ECONNREFUSED', 'CONNECTION_CLOSED') — those must fall through to the message
  // matching below so a transient DB-connection drop stays NETWORK, not VALIDATION.
  // A five-letter errno such as 'EPIPE' fits the SQLSTATE shape too. Generic
  // `Error.code` callers cannot prove an E-prefixed value came from PostgreSQL,
  // so let those ambiguous codes fall through to message matching.
  if (pgCode && /^[0-9A-Z]{5}$/.test(pgCode) && !pgCode.startsWith("E")) {
    if (pgCode === "57014") return "UPSTREAM_TIMEOUT"; // query_canceled / statement_timeout
    // 08xxx = connection exceptions (transient); 40001 = serialization failure; 40P01 = deadlock.
    if (pgCode.startsWith("08") || pgCode === "40001" || pgCode === "40P01")
      return "NETWORK";
    // Everything else (syntax, constraint, etc.) is the caller's fault → not retryable.
    return "VALIDATION";
  }

  if (exitReason) {
    if (exitReason === "timeout") return "UPSTREAM_TIMEOUT";
    if (exitReason === "oom" || exitReason === "crash")
      return "UPSTREAM_UNAVAILABLE";
    // "error_message" is the connector-thrown case with no structured signal —
    // fall through to message matching below.
  }

  if (transient === true) return "NETWORK";

  if (message) {
    const lower = message.toLowerCase();
    if (RATE_LIMIT_MESSAGE_KEYWORDS.some((kw) => lower.includes(kw)))
      return "RATE_LIMITED";
    if (NETWORK_MESSAGE_KEYWORDS.some((kw) => lower.includes(kw)))
      return "NETWORK";
  }

  return "INTERNAL";
}

/**
 * The typed code a failed connector or operation execution names by its own
 * structure: a typed `code` it carries, or the HTTP status, SQLSTATE or exit
 * reason of a connector execution error. Undefined when the structure names no
 * cause, so the failure stays unclassified instead of being guessed from its
 * message.
 */
export function executionFailureCode(
  error: unknown
): ToolErrorCode | undefined {
  if (!error || typeof error !== "object") return undefined;
  const e = error as {
    code?: unknown;
    httpStatus?: unknown;
    pgCode?: unknown;
    exitReason?: unknown;
  };
  const exitReason =
    e.exitReason === "timeout" ||
    e.exitReason === "oom" ||
    e.exitReason === "crash"
      ? e.exitReason
      : undefined;
  const code =
    toToolErrorCode(e.code) ??
    classifyToolError({
      httpStatus: typeof e.httpStatus === "number" ? e.httpStatus : undefined,
      pgCode: typeof e.pgCode === "string" ? e.pgCode : undefined,
      exitReason,
    });
  return code === "INTERNAL" ? undefined : code;
}

/** Produced at the connector's page boundary, never inferred from error prose. */
const PAGE_INTERRUPTION_REASON_VALUES = [
  "challenge_required",
  "login_required",
  "account_mismatch",
  "loading_failure",
] as const;
export type BrowserInterruptionReason =
  | (typeof PAGE_INTERRUPTION_REASON_VALUES)[number]
  | "timeout"
  | "recovery_unavailable";
const PAGE_INTERRUPTION_REASONS = new Set<string>(
  PAGE_INTERRUPTION_REASON_VALUES
);
export interface BrowserRecovery {
  recovery_id: string;
  expires_at: string;
  tab_id: number;
  target_id: string;
  window_id: number;
  device_worker_id: string;
  chrome_connection_id: number;
}
export class BrowserInterruptionError extends ToolError {
  constructor(
    readonly reason: BrowserInterruptionReason,
    message: string,
    readonly recovery?: BrowserRecovery
  ) {
    super("BROWSER_INTERRUPTED", message);
  }
  override toJSON() {
    return {
      ...super.toJSON(),
      reason: this.reason,
      ...(this.recovery ? { recovery: this.recovery } : {}),
    };
  }
}
/**
 * What a host throws for a browser step that did not complete. The step's own
 * completion may name why it failed (`error_code`, unknown values ignored); the
 * thrown error carries that code so the run the step served is classified by
 * it instead of left unclassified.
 */
export function browserStepFailure(
  step: { error_message?: string; error_code?: unknown },
  fallbackMessage: string
): Error {
  const message = step.error_message ?? fallbackMessage;
  const code = toToolErrorCode(step.error_code);
  return code ? new ToolError(code, message) : new Error(message);
}
export function browserPageInterruption(
  value: unknown
): { reason: BrowserInterruptionReason; message: string } | undefined {
  const marker = (
    value as {
      __lobu_browser_interruption?: { reason?: unknown; message?: unknown };
    } | null
  )?.__lobu_browser_interruption;
  if (
    !marker ||
    typeof marker.reason !== "string" ||
    !PAGE_INTERRUPTION_REASONS.has(marker.reason) ||
    typeof marker.message !== "string"
  )
    return undefined;
  return {
    reason: marker.reason as BrowserInterruptionReason,
    message: marker.message.slice(0, 1000),
  };
}
