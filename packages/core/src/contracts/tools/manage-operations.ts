import { type Static, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { ToolErrorCode } from "../../connector-query-errors";
import type { ActionInput } from "./action-input";
import { MAX_TOOL_PAGE_OFFSET, MAX_TOOL_PAGE_SIZE } from "./pagination";

/** A confirmed recovery step that requires a person. */
export const OperationFixSchema = Type.Object({
  action: Type.Union([
    Type.Literal("reconnect"),
    Type.Literal("wake_device"),
    Type.Literal("ask_admin"),
    Type.Literal("raise_access"),
  ]),
  url: Type.Optional(Type.String()),
  who: Type.Union([Type.Literal("you"), Type.Literal("workspace_admin")]),
  workspace: Type.Union([Type.String(), Type.Null()]),
});
export type OperationFix = Static<typeof OperationFixSchema>;

// manage_operations is flattened to one MCP object, so duplicate properties
// must tell the truth for both actions instead of publishing one false default.
const OperationsPaginationFields = {
  limit: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: MAX_TOOL_PAGE_SIZE,
      description:
        "Page size (default: 100 for list_available; 20 for list_runs; max: 500)",
    })
  ),
  offset: Type.Optional(
    Type.Integer({
      minimum: 0,
      maximum: MAX_TOOL_PAGE_OFFSET,
      description: "Pagination offset (default: 0, max: 1000000)",
    })
  ),
};

export const BackendLiteral = Type.Union(
  [
    Type.Literal("local_action"),
    Type.Literal("mcp_tool"),
    Type.Literal("http_operation"),
    Type.Literal("chat_transport"),
    Type.Literal("standard_webhook"),
  ],
  { description: "Filter by operation backend type" }
);

export const KindLiteral = Type.Union(
  [Type.Literal("read"), Type.Literal("write")],
  { description: "Filter by operation kind (read/write)" }
);

export const ListAvailableAction = Type.Object({
  action: Type.Literal("list_available", {
    description:
      "Discover connector operations (capabilities) across bundled, custom, and device connectors, with per-operation connection readiness. Returns a PUBLIC DTO (no backend_config). Capabilities stay discoverable even with no connection; use the readiness + next_action fields to drive discover → connect/setup → poll → execute.",
  }),
  connector_key: Type.Optional(
    Type.String({ description: "Filter by connector key" })
  ),
  connection_id: Type.Optional(
    Type.Number({ description: "Filter by connection ID" })
  ),
  entity_id: Type.Optional(Type.Number({ description: "Filter by entity ID" })),
  kind: Type.Optional(KindLiteral),
  backend: Type.Optional(BackendLiteral),
  query: Type.Optional(
    Type.String({
      description:
        "Data-driven search over connector name/key, operation name/key, description, and input-schema property names/terms. A query like 'github create issue' returns matching capabilities across every installed connector (including ones with no connection yet).",
    })
  ),
  include_disconnected: Type.Optional(
    Type.Boolean({
      default: true,
      description:
        "Include capabilities whose connector has NO ready connection (default true). Set false to list only executable operations.",
    })
  ),
  include_input_schema: Type.Optional(
    Type.Boolean({
      default: true,
      description: "Include input schema in response",
    })
  ),
  include_output_schema: Type.Optional(
    Type.Boolean({
      default: false,
      description: "Include output schema in response",
    })
  ),
  ...OperationsPaginationFields,
});

export const ExecuteAction = Type.Object({
  action: Type.Literal("execute", {
    description:
      "Execute an operation; may queue for approval / device / inline.",
  }),
  connection_id: Type.Number({ description: "Connection ID to execute on" }),
  operation_key: Type.String({ description: "Connector-local operation key" }),
  input: Type.Optional(
    Type.Record(Type.String(), Type.Any(), { description: "Operation input" })
  ),
  idempotency_key: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 256,
      description:
        "Durable caller key. Replays return the original operation run; reusing the key for a different operation or input is rejected.",
    })
  ),
  background: Type.Optional(
    Type.Boolean({
      default: false,
      description:
        "Device operations only: return the durable run_id immediately. The run survives the caller disconnecting; use get_run for results and cancel to stop it. Approval and queue expiry still apply.",
    })
  ),
  activation: Type.Optional(
    Type.Object({
      kind: Type.Literal("page_visit"),
      urls: Type.Array(Type.String({ format: "uri" }), {
        minItems: 1,
        maxItems: 8,
        description:
          "Exact HTTP(S) page URLs that may activate this operation on a user-owned browser tab.",
      }),
      expires_in_seconds: Type.Optional(
        Type.Integer({ minimum: 60, maximum: 604800, default: 86400 })
      ),
    })
  ),
  automation_source: Type.Optional(
    Type.Object({
      automation_id: Type.Number(),
      run_id: Type.Number(),
    })
  ),
});

/** Connector implementation calls use the public operation lifecycle, with a
 * parent-scoped idempotency key and no caller-supplied authority or device id. */
export const ConnectorOperationRequestSchema = Type.Object(
  {
    ...Type.Pick(ExecuteAction, ["operation_key", "input", "background"])
      .properties,
    connection_id: Type.Integer({ minimum: 1 }),
    idempotency_key: Type.String({ minLength: 1, maxLength: 128 }),
  },
  { additionalProperties: false }
);
export type ConnectorOperationRequest = Static<
  typeof ConnectorOperationRequestSchema
>;
export function isConnectorOperationRequest(
  value: unknown
): value is ConnectorOperationRequest {
  return Value.Check(ConnectorOperationRequestSchema, value);
}
type ConnectorOperationReceipt = Extract<
  ManageOperationsResult,
  { action: "execute" } | { error: string }
>;
export type ConnectorOperationResult =
  | Exclude<ConnectorOperationReceipt, { status: "failed" }>
  | (Extract<ConnectorOperationReceipt, { status: "failed" }> & {
      /** The failed child run's own recorded code; absent when it recorded none. */
      error_code?: ToolErrorCode;
    });

/**
 * Run types excluded from `list_runs` when the caller does not name run types
 * explicitly. Every chat reply AND every non-terminal streaming delta is
 * persisted as a `runs` row with run_type='chat_message' (the thread_response
 * queue lane), so an unfiltered list buries real operational history under
 * tens of thousands of streaming fragments (#2051). Pass
 * `run_types: ['chat_message']` to get the low-level trace view.
 */
export const LIST_RUNS_DEFAULT_EXCLUDED_RUN_TYPES = ["chat_message"] as const;

export const ListRunsAction = Type.Object({
  action: Type.Literal("list_runs", {
    description:
      "Paginated operational run list with keyset cursor support. Chat-message transport runs (complete replies + streaming deltas, run_type='chat_message') are excluded unless explicitly requested via run_types.",
  }),
  connection_id: Type.Optional(
    Type.Number({ description: "Filter by connection ID" })
  ),
  connection_ids: Type.Optional(
    Type.Array(Type.Number({ description: "Filter by connection IDs" }))
  ),
  feed_ids: Type.Optional(
    Type.Array(Type.Number({ description: "Filter by feed IDs" }))
  ),
  device_worker_id: Type.Optional(
    Type.String({ description: "Filter by device worker ID" })
  ),
  connector_key: Type.Optional(
    Type.String({ description: "Filter by connector key (e.g. 'github')" })
  ),
  operation_key: Type.Optional(
    Type.String({ description: "Filter by operation key" })
  ),
  status: Type.Optional(Type.String({ description: "Filter by run status" })),
  approval_status: Type.Optional(
    Type.String({ description: "Filter by approval status" })
  ),
  /**
   * Filter by run_type. Omit to list every OPERATIONAL run type (sync, action,
   * automation, auth, …) — chat-message transport runs are excluded by default
   * (see LIST_RUNS_DEFAULT_EXCLUDED_RUN_TYPES); name 'chat_message' explicitly
   * to inspect that low-level trace lane.
   */
  run_types: Type.Optional(
    Type.Array(Type.String({ description: "Filter by run types" }))
  ),
  created_after: Type.Optional(
    Type.String({
      description:
        "Only runs created at or after this ISO 8601 timestamp (inclusive)",
    })
  ),
  created_before: Type.Optional(
    Type.String({
      description:
        "Only runs created before this ISO 8601 timestamp (exclusive)",
    })
  ),
  /** Filter automation runs by automation id(s). */
  automation_ids: Type.Optional(
    Type.Array(
      Type.Number({ description: "Filter by persisted Automation IDs" })
    )
  ),
  /** Keyset cursor: both fields are required together (validated by the handler). */
  before_id: Type.Optional(
    Type.Integer({
      minimum: 1,
      description: "Keyset cursor: return runs before this ID",
    })
  ),
  before_created_at: Type.Optional(
    Type.String({
      description: "Keyset cursor: return runs before this timestamp",
    })
  ),
  ...OperationsPaginationFields,
});

export const GetRunAction = Type.Object({
  action: Type.Literal("get_run", {
    description: "Fetch one connector action or internal approval run.",
  }),
  run_id: Type.Number(),
});

export const CancelAction = Type.Object({
  action: Type.Literal("cancel", {
    description:
      "Cancel a connector operation owned by the requester, or as a workspace administrator. Prevents further claims/results and asks the worker to stop on its next heartbeat; already performed effects are not undone.",
  }),
  run_id: Type.Integer({ minimum: 1 }),
});

export const ConfirmAction = Type.Object({
  action: Type.Literal("confirm", {
    description:
      "Release your own operation run held by a workspace check (status pending_check). The statement says, in one sentence, why the action meets the rule; it is recorded with the run. The input cannot change: cancel and execute again to correct it.",
  }),
  run_id: Type.Integer({ minimum: 1 }),
  statement: Type.String({ minLength: 1, maxLength: 280 }),
});

/**
 * Unified workspace attention feed for Home UI + agent context.
 * Member-readable (same tier as list_runs). Optionally collapses adjacent
 * same-connection/same-status runs; always returns deep-links (`href`).
 */
export const ListActivityAction = Type.Object({
  action: Type.Literal("list_activity", {
    description:
      "Org history feed: notifications + recent user-facing runs (Automation/sync/action/internal), with optional adjacent aggregation and deep-links for the UI and agent context. Due external Automation work is automations.list_due; unread messages are notifications.list.",
  }),
  limit: Type.Optional(
    Type.Integer({
      description: "Max cards after aggregation (default 24, max 50)",
      default: 24,
      minimum: 1,
      maximum: 50,
    })
  ),
  /** Include notifications (default true when user is authenticated). */
  include_notifications: Type.Optional(Type.Boolean({ default: true })),
  /** Include runs (default true). */
  include_runs: Type.Optional(Type.Boolean({ default: true })),
  /**
   * Collapse adjacent same-connection (or automation) runs that share status.
   * Failures never merge with successes. Default true.
   */
  aggregate: Type.Optional(Type.Boolean({ default: true })),
  /** Restrict kinds: automation | sync | action | notification (default all).
   * Explicitly request source_changes to discover subscriptions, not per-client unread activity. Follow knowledge.read with your saved cursor. */
  kinds: Type.Optional(Type.Array(Type.String())),
  /**
   * Scope the feed to a single agent: only that agent's Automation runs are
   * returned and notifications are excluded (they are org/user-scoped, not
   * per-agent). Omit for the org-wide feed (Home).
   */
  agent_id: Type.Optional(
    Type.String({ description: "Scope activity to a single agent's runs" })
  ),
});

export const ApproveAction = Type.Object({
  action: Type.Literal("approve", {
    description:
      "Approve a pending run (also handles agent + entity_field_change gates).",
  }),
  run_id: Type.Number(),
  input: Type.Optional(Type.Record(Type.String(), Type.Any())),
});

export const RejectAction = Type.Object({
  action: Type.Literal("reject", {
    description: "Reject a pending run.",
  }),
  run_id: Type.Number(),
  reason: Type.Optional(Type.String()),
});

/**
 * Explicit scope for a batch decision over queued connector-operation approvals
 * (`run_type='action'`), the lane that accumulates when nobody decides.
 *
 * At least one narrowing filter is REQUIRED — there is deliberately no
 * "decide everything pending" shape. Batch APPROVE executes queued side effects
 * en masse, so the caller must name what they are approving; an unscoped sweep
 * would let one click fire every queued write in the org.
 */
export const ApprovalBatchScope = Type.Object(
  {
    connection_id: Type.Optional(
      Type.Integer({
        minimum: 1,
        description: "Only approvals queued against this connection.",
      })
    ),
    connector_key: Type.Optional(
      Type.String({
        minLength: 1,
        description: "Only approvals for this connector (e.g. 'github').",
      })
    ),
    action_key: Type.Optional(
      Type.String({
        minLength: 1,
        description: "Only approvals for this operation key.",
      })
    ),
    automation_id: Type.Optional(
      Type.Integer({
        minimum: 1,
        description: "Only approvals queued by this Automation.",
      })
    ),
    older_than_days: Type.Optional(
      Type.Integer({
        minimum: 1,
        description:
          "Only approvals queued more than this many days ago. Narrows further; never widens.",
      })
    ),
  },
  {
    description:
      "Scope filters for a connector-approval batch. At least one of connection_id / connector_key / action_key / automation_id is required.",
  }
);

export const ApproveBatchAction = Type.Object({
  action: Type.Literal("approve_batch", {
    description:
      "Approve many pending approvals at once. Either scope by run_id (an Automation run's proposals) or by `scope` (queued connector operations). Exactly one of the two is required — there is no unscoped approve-everything.",
  }),
  run_id: Type.Optional(Type.Number()),
  scope: Type.Optional(ApprovalBatchScope),
  run_ids: Type.Optional(
    Type.Array(Type.Integer({ minimum: 1 }), {
      minItems: 1,
      maxItems: 5000,
      uniqueItems: true,
      description:
        "Exact proposal run IDs shown to the reviewer. The batch fails closed if the pending set changed.",
    })
  ),
});

export const RejectBatchAction = Type.Object({
  action: Type.Literal("reject_batch", {
    description:
      "Reject many pending approvals at once. Either scope by run_id (an Automation run's proposals — the reason is fed back so the agent revises) or by `scope` (queued connector operations). Exactly one of the two is required.",
  }),
  run_id: Type.Optional(Type.Number()),
  scope: Type.Optional(ApprovalBatchScope),
  run_ids: Type.Optional(
    Type.Array(Type.Integer({ minimum: 1 }), {
      minItems: 1,
      maxItems: 5000,
      uniqueItems: true,
      description:
        "Exact proposal run IDs shown to the reviewer. The batch fails closed if the pending set changed.",
    })
  ),
  reason: Type.Optional(Type.String()),
});

/**
 * Result of `manage_operations` — discriminated union (on `action`/`status`,
 * plus an error variant). TypeBox-first: `Static<>` derives the TS type from
 * the same schema exposed as the tool's `outputSchema`. Operation/run rows are
 * wide snapshots, so they're honestly `Record<string, unknown>`.
 */
const DeliveryStatusSchema = Type.Union([
  Type.Literal("queued"),
  Type.Literal("dispatched"),
  Type.Literal("provider_accepted"),
  Type.Literal("delivered"),
  Type.Literal("failed"),
]);

export const NotificationDeliverySchema = Type.Object({
  outcome: Type.Union([
    DeliveryStatusSchema,
    Type.Literal("no_target"),
    Type.Literal("partial"),
  ]),
  event_id: Type.Integer(),
  automation_id: Type.Union([Type.Integer(), Type.Null()]),
  run_id: Type.Union([Type.Integer(), Type.Null()]),
  targets: Type.Array(
    Type.Object({
      connection_id: Type.String(),
      channel: Type.String(),
      platform: Type.String(),
      attempts: Type.Array(
        Type.Object({
          attempt: Type.Integer(),
          idempotency_key: Type.String(),
          status: DeliveryStatusSchema,
          observed_at: Type.String(),
          provider_timestamp: Type.Union([Type.String(), Type.Null()]),
          provider_message_id: Type.Union([Type.String(), Type.Null()]),
          error: Type.Union([
            Type.Object({ code: Type.String(), retryable: Type.Boolean() }),
            Type.Null(),
          ]),
        })
      ),
    })
  ),
});

export type NotificationDelivery = Static<typeof NotificationDeliverySchema>;

/** Why a connector operation was held or blocked, and the rules that decided it. */
export const OperationPolicyExplanationSchema = Type.Object({
  reason: Type.Union([
    Type.Literal("matched_rule"),
    Type.Literal("guardrail"),
    Type.Literal("default_auto"),
    Type.Literal("device_owner"),
    Type.Literal("unresolved_principal"),
    Type.Literal("parent_approval"),
    Type.Literal("unavailable_operation"),
    /** The caller's allowed actions list, not a workspace rule, decided it. */
    Type.Literal("allowlist"),
  ]),
  rules: Type.Array(
    Type.Object({
      id: Type.Integer(),
      kind: Type.Union([Type.Literal("grant"), Type.Literal("guardrail")]),
      note: Type.Optional(Type.String()),
    })
  ),
  /**
   * The caller the decision was made for: `runs.policy_principal_kind/id`
   * (null id for a person) and its name at decision time. Cards written
   * before it was recorded have none.
   */
  principal: Type.Optional(
    Type.Object({
      kind: Type.Union([
        Type.Literal("user"),
        Type.Literal("agent"),
        Type.Literal("automation"),
        Type.Literal("app"),
      ]),
      id: Type.Union([Type.String(), Type.Null()]),
      label: Type.Union([Type.String(), Type.Null()]),
    })
  ),
});

export type OperationPolicyExplanation = Static<
  typeof OperationPolicyExplanationSchema
>;

const OperationLimitWindowSchema = Type.Union([
  Type.Object({ kind: Type.Literal("fixed"), seconds: Type.Integer() }),
  Type.Object({
    kind: Type.Literal("calendar"),
    unit: Type.Union([
      Type.Literal("day"),
      Type.Literal("week"),
      Type.Literal("month"),
    ]),
    timezone: Type.String(),
  }),
  /** At least `seconds` between calls: an admitted call opens the gap. */
  Type.Object({ kind: Type.Literal("gap"), seconds: Type.Integer() }),
]);
const OperationLimitCounterSchema = Type.Union([
  Type.Literal("used"),
  Type.Literal("refused"),
  Type.Literal("over"),
]);

/**
 * One usage limit on an `operations.listAvailable` execution target
 * (`execution_targets[].limits[]`). A workspace manager, or the owner of a
 * per-connection limit's connection, sees the budget and its usage; any other
 * caller sees only whether a blocking limit is exhausted and when it resets.
 * A limit kept per person shows every caller their own counter.
 * A custom policy file's entry is `conditional`: whether a call counts depends
 * on the call, so discovery shows only its Block/Log choice.
 */
export const OperationTargetLimitSchema = Type.Union([
  Type.Object({
    budget_id: Type.String(),
    per: Type.Union([
      Type.Literal("pooled"),
      Type.Literal("connection"),
      Type.Literal("person"),
    ]),
    window: OperationLimitWindowSchema,
    max_calls: Type.Integer(),
    on_exceed: Type.Union([Type.Literal("deny"), Type.Literal("log")]),
    /** Each different value at this input pointer counts once per window. */
    count_by: Type.Optional(Type.Object({ field: Type.String() })),
    used: Type.Integer(),
    remaining: Type.Integer(),
    reset_at: Type.String(),
    /** Managers only. */
    refused: Type.Optional(Type.Integer()),
    /** Managers only. */
    over: Type.Optional(Type.Integer()),
    /** Counters that reached their ceiling: the true value is at least the one shown. */
    at_least: Type.Optional(Type.Array(OperationLimitCounterSchema)),
  }),
  /**
   * Managers only: a limit kept per person when the call has no verified
   * person to count against. Block refuses such a call; Log records it as over.
   */
  Type.Object({
    budget_id: Type.String(),
    per: Type.Literal("person"),
    window: OperationLimitWindowSchema,
    max_calls: Type.Integer(),
    on_exceed: Type.Union([Type.Literal("deny"), Type.Literal("log")]),
    count_by: Type.Optional(Type.Object({ field: Type.String() })),
    no_person: Type.Literal(true),
  }),
  Type.Object({ on_exceed: Type.Literal("log") }),
  Type.Object({
    on_exceed: Type.Literal("deny"),
    exhausted: Type.Boolean(),
    reset_at: Type.String(),
  }),
  Type.Object({
    on_exceed: Type.Union([Type.Literal("deny"), Type.Literal("log")]),
    conditional: Type.Literal(true),
    /** `/explain` only, which evaluates the file for its sample input without charging. */
    budget_id: Type.Optional(Type.String()),
    /** `/explain` only: the counter the file chose, or null when the call does not count. */
    result: Type.Optional(
      Type.Union([
        Type.Null(),
        Type.Object({
          key: Type.String(),
          max: Type.Integer(),
          window: OperationLimitWindowSchema,
          /** The distinct value this call is counted by: one already seen in the window costs nothing. */
          once: Type.Optional(Type.Unknown()),
        }),
      ])
    ),
    /** `/explain` only: why the file failed. Block refuses such a call; Log only records it. */
    error: Type.Optional(Type.String()),
    /** `/explain` only, for the chosen counter. */
    used: Type.Optional(Type.Integer()),
    remaining: Type.Optional(Type.Integer()),
    reset_at: Type.Optional(Type.String()),
    refused: Type.Optional(Type.Integer()),
    over: Type.Optional(Type.Integer()),
    at_least: Type.Optional(Type.Array(OperationLimitCounterSchema)),
  }),
]);

export type OperationTargetLimit = Static<typeof OperationTargetLimitSchema>;

export const ManageOperationsResultSchema = Type.Union([
  Type.Object({
    error: Type.String(),
    policy: Type.Optional(OperationPolicyExplanationSchema),
    /** Why operations.confirm refused: the run is not held by a check, its window lapsed, or the policy now asks a person. */
    reason: Type.Optional(
      Type.Union([
        Type.Literal("not_pending_check"),
        Type.Literal("check_expired"),
        Type.Literal("policy_changed"),
      ])
    ),
  }),
  Type.Object({
    action: Type.Literal("execute"),
    run_id: Type.Integer(),
    status: Type.Literal("cancelled"),
    error: Type.String(),
    error_code: Type.Literal("RATE_LIMITED"),
    reason: Type.Literal("quota_exhausted"),
    retry_at: Type.String(),
  }),
  Type.Object({
    action: Type.Literal("list_available"),
    // AvailableOperation is a typed descriptor; modeled as unknown so the
    // handler's typed array satisfies the schema without forcing an index
    // signature onto the interface.
    operations: Type.Array(Type.Unknown()),
    total: Type.Integer(),
    limit: Type.Integer(),
    offset: Type.Integer(),
  }),
  Type.Object({
    action: Type.Literal("execute"),
    run_id: Type.Integer(),
    event_id: Type.Optional(Type.Integer()),
    approval_url: Type.Optional(Type.String()),
    status: Type.Literal("pending_approval"),
    message: Type.String(),
    policy: Type.Optional(OperationPolicyExplanationSchema),
  }),
  Type.Object({
    action: Type.Literal("execute"),
    run_id: Type.Integer(),
    /** Held by a workspace check: confirm or cancel before expires_at. */
    status: Type.Literal("pending_check"),
    expires_at: Type.String(),
    message: Type.String(),
    policy: OperationPolicyExplanationSchema,
  }),
  Type.Object({
    action: Type.Literal("execute"),
    run_id: Type.Integer(),
    status: Type.Literal("completed"),
    // A connector/device operation's `action_output` is arbitrary JSON — it can
    // be an array or a scalar, not just an object. Declaring `output` as an
    // object-only Record made a non-object body fail structuredContent
    // validation (no variant matched), turning a SUCCESSFUL run into a client
    // error. `Type.Unknown()` accepts any JSON shape the run actually produced.
    output: Type.Unknown(),
    metadata: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  }),
  Type.Object({
    action: Type.Literal("execute"),
    run_id: Type.Integer(),
    status: Type.Literal("in_progress"),
    message: Type.String(),
  }),
  Type.Object({
    action: Type.Literal("execute"),
    run_id: Type.Integer(),
    status: Type.Literal("failed"),
    error_message: Type.String(),
    fix: Type.Optional(OperationFixSchema),
    /**
     * Issue grouping key of this failure; cite it when reporting the issue.
     * Absent when the run was cancelled or rejected rather than failed, or was
     * refused before it started for a reason that is not a defect, such as an
     * offline device.
     */
    failure_fingerprint: Type.Optional(
      Type.String({ pattern: "^[0-9a-f]{32}$" })
    ),
    /** What to do instead of retrying, including where to report on this deployment. */
    next_action: Type.String(),
    // Failure details (such as an open browser dialog) may be needed to recover.
    output: Type.Optional(Type.Unknown()),
  }),
  Type.Object({
    action: Type.Literal("execute"),
    run_id: Type.Integer(),
    status: Type.Literal("timeout"),
    error_message: Type.String(),
    /** Whether the action may already have taken effect, and so whether running it again is safe. */
    next_action: Type.String(),
  }),
  Type.Object({
    action: Type.Literal("list_runs"),
    runs: Type.Array(Type.Record(Type.String(), Type.Unknown())),
    total: Type.Integer(),
    limit: Type.Integer(),
    offset: Type.Integer(),
    has_more: Type.Boolean(),
  }),
  Type.Object({
    action: Type.Literal("get_run"),
    run: Type.Record(Type.String(), Type.Unknown()),
  }),
  Type.Object({
    action: Type.Literal("list_activity"),
    items: Type.Array(
      Type.Object({
        id: Type.String(),
        kind: Type.String(),
        title: Type.String(),
        body: Type.Union([Type.String(), Type.Null()]),
        at: Type.String(),
        status: Type.Union([Type.String(), Type.Null()]),
        count: Type.Integer(),
        href: Type.Union([Type.String(), Type.Null()]),
        unread: Type.Optional(Type.Boolean()),
        notification_id: Type.Optional(Type.Integer()),
        delivery: Type.Optional(NotificationDeliverySchema),
        browser_url: Type.Optional(Type.String()),
        browser_handoff: Type.Optional(
          Type.Object({
            run_id: Type.Union([Type.Integer(), Type.Null()]),
            state: Type.Union([
              Type.Literal("ready"),
              Type.Literal("preparing"),
              Type.Literal("expired"),
              Type.Literal("completed"),
            ]),
            expires_at: Type.Union([Type.String(), Type.Null()]),
            error_message: Type.Union([Type.String(), Type.Null()]),
          })
        ),
        run_id: Type.Optional(Type.Integer()),
        /**
         * Kind of pending interaction behind this notification (events
         * `interaction_type` vocabulary — 'approval' today).
         */
        interaction_type: Type.Optional(Type.String()),
        /**
         * Live interaction state, from the interaction's authoritative
         * per-type source. For 'approval' it is passed through verbatim from
         * the run's approval_status (e.g. 'pending', 'approved', 'rejected',
         * 'expired', 'auto'). Not a fixed enum — treat any value not
         * explicitly handled as non-actionable.
         */
        interaction_status: Type.Optional(Type.String()),
        /** This interaction can be completed inline from the feed. */
        interaction_inline: Type.Optional(Type.Boolean()),
        /**
         * ISO deadline after which this approval can no longer be decided
         * (an ask's `notifications.send` `expires_at`). Absent when it has none.
         */
        interaction_expires_at: Type.Optional(Type.String()),
        /**
         * What the asker said it will do at `interaction_expires_at` (an
         * ask's `notifications.send` `on_expire`). Absent when it has none.
         */
        interaction_on_expire: Type.Optional(Type.String()),
        member_run_ids: Type.Optional(Type.Array(Type.Integer())),
        platform: Type.Optional(Type.String()),
        connection_id: Type.Optional(Type.Integer()),
        connection_name: Type.Optional(Type.String()),
        feed_id: Type.Optional(Type.Integer()),
        feed_key: Type.Optional(Type.String()),
        feed_name: Type.Optional(Type.String()),
        automation_id: Type.Optional(Type.Integer()),
        automation_name: Type.Optional(Type.String()),
        next_action: Type.Optional(
          Type.Object({
            method: Type.Literal("knowledge.read"),
            input: Type.Object({
              automation_id: Type.Integer(),
              view: Type.Literal("changes"),
            }),
          })
        ),
        agent_id: Type.Optional(Type.String()),
        agent_name: Type.Optional(Type.String()),
        client_id: Type.Optional(Type.String()),
        client_name: Type.Optional(Type.String()),
        device_worker_id: Type.Optional(Type.String()),
        device_label: Type.Optional(Type.String()),
        device_platform: Type.Optional(Type.String()),
      })
    ),
    total: Type.Integer(),
    limit: Type.Integer(),
  }),
  Type.Object({
    action: Type.Literal("approve"),
    approved: Type.Literal(true),
    run_id: Type.Integer(),
    event_id: Type.Optional(Type.Integer()),
    message: Type.String(),
  }),
  Type.Object({
    action: Type.Literal("cancel"),
    run_id: Type.Integer(),
    status: Type.String(),
    cancelled: Type.Boolean(),
  }),
  Type.Object({
    action: Type.Literal("reject"),
    rejected: Type.Literal(true),
    run_id: Type.Integer(),
    event_id: Type.Optional(Type.Integer()),
  }),
  Type.Object({
    action: Type.Literal("approve_batch"),
    /** Present when the batch was scoped by an Automation run. */
    run_id: Type.Optional(Type.Integer()),
    approved_count: Type.Integer(),
    failed_count: Type.Integer(),
    run_ids: Type.Array(Type.Integer()),
    message: Type.String(),
  }),
  Type.Object({
    action: Type.Literal("reject_batch"),
    /** Present when the batch was scoped by an Automation run. */
    run_id: Type.Optional(Type.Integer()),
    rejected_count: Type.Integer(),
    run_ids: Type.Array(Type.Integer()),
    message: Type.String(),
  }),
]);
export type ManageOperationsResult = Static<
  typeof ManageOperationsResultSchema
>;

export const ManageOperationsSchema = Type.Union([
  ListAvailableAction,
  ExecuteAction,
  ListRunsAction,
  GetRunAction,
  CancelAction,
  ConfirmAction,
  ListActivityAction,
  ApproveAction,
  RejectAction,
  ApproveBatchAction,
  RejectBatchAction,
]);

export type ManageOperationsArgs = Static<typeof ManageOperationsSchema>;

export type OperationListAvailableInput = ActionInput<
  ManageOperationsArgs,
  "list_available"
>;
export type OperationExecuteInput = ActionInput<
  ManageOperationsArgs,
  "execute"
>;
export type OperationListActivityInput = ActionInput<
  ManageOperationsArgs,
  "list_activity"
>;

export type OperationListRunsInput = ActionInput<
  ManageOperationsArgs,
  "list_runs"
>;
export type OperationApproveInput = ActionInput<
  ManageOperationsArgs,
  "approve"
>;
export type OperationRejectInput = ActionInput<ManageOperationsArgs, "reject">;
export type OperationConfirmInput = ActionInput<
  ManageOperationsArgs,
  "confirm"
>;
