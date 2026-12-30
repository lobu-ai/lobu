/**
 * Worker ⇄ gateway HTTP protocol contract (TypeBox).
 *
 * Single source of truth for the device/connector-worker job protocol:
 * `POST /api/workers/poll`, `/api/workers/complete`, `/complete-action`,
 * `/complete-embeddings`, `/complete-automation`, `/complete-agent-turn`,
 * `/emit-auth-artifact`, `/poll-auth-signal`, `/stream`, and the chrome-action
 * dispatch.
 *
 * Before this module the wire shapes were typed twice with no compiler link:
 *   - the SERVER, inline as `c.req.json<{…}>()` in `worker-api/*` handlers, and
 *   - the WORKER, as hand-written interfaces in
 *     `connector-worker/src/daemon/client.ts`.
 * A field added on one side and missed on the other was a silent protocol
 * mismatch. Both sides now derive their COMPILE-TIME types from the schemas here
 * (the worker re-exports the `Static<>` types; the server annotates its
 * `c.req.json<T>()` bodies with them), so the type checker enforces agreement.
 * These are TypeBox schemas, so a future pass can also validate request bodies
 * against them at runtime — this change only wires the shared types, not
 * runtime validation.
 *
 * INVARIANT — Workers never receive real credentials (see AGENTS.md). The
 * `credentials` / `connection_credentials` on `PollResponse` carry only
 * placeholders / proxied grants the gateway chose to expose; this contract does
 * not change that boundary, it only types what already crosses it.
 */

import { type Static, Type } from "@sinclair/typebox";
import type { ToolErrorCode } from "../../connector-query-errors";
import type { AgentErrorCode } from "../../errors";
import { SUGGESTION_LIMITS } from "../../suggestions";
import {
  RUN_SKILLS_MAX,
  SKILL_CONTENT_MAX_CHARS,
  SKILL_DIRECTORY_NAME_MAX_CHARS,
} from "../../agent-tooling";
import { ConnectorOperationRequestSchema } from "../tools/manage-operations";

export const CONNECTOR_HTTP_AUTH_CAPABILITY = "http_auth";
export const CONNECTOR_HTTP_MAX_BYTES = 4 * 1024 * 1024;

/** Source identity for device controls, named like the operations activity feed fields. */
export const SourceAttributionSchema = Type.Object(
  {
    platform: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    connection_id: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
    connection_name: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    feed_id: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
    feed_key: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    feed_name: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    automation_id: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
    automation_name: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    agent_id: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    agent_name: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    client_id: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    client_name: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    device_worker_id: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    device_label: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    device_platform: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  },
  { additionalProperties: false }
);
export type SourceAttribution = Static<typeof SourceAttributionSchema>;

export const ConnectorHttpRequestSchema = Type.Object(
  {
    url: Type.String({ maxLength: 16_384 }),
    method: Type.String({ maxLength: 32 }),
    headers: Type.Record(Type.String(), Type.String()),
    body: Type.Optional(
      Type.String({ maxLength: Math.ceil(CONNECTOR_HTTP_MAX_BYTES / 3) * 4 })
    ),
  },
  { additionalProperties: false }
);
export type ConnectorHttpRequest = Static<typeof ConnectorHttpRequestSchema>;
export interface ConnectorHttpResponse {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
}

// Wire mirror of connector-sdk's ConnectorAutomationSignalDraftSchema. Core is
// deliberately dependency-free from connector-sdk; both the worker and gateway
// compile against this schema at the HTTP boundary.
const ConnectorAutomationSignalDraftSchema = Type.Object(
  {
    event_type: Type.String({ minLength: 1, maxLength: 100 }),
    updated_event_type: Type.Optional(
      Type.String({ minLength: 1, maxLength: 100 })
    ),
    resource_type: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
    resource_ref: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
    label: Type.String({ minLength: 1, maxLength: 300 }),
    input_text: Type.String({ maxLength: 32_000 }),
    url: Type.Optional(Type.String({ maxLength: 2_000 })),
    occurred_at: Type.Optional(Type.String({ maxLength: 64 })),
    attributes: Type.Optional(
      Type.Record(
        Type.String({ maxLength: 100 }),
        Type.Union([
          Type.String({ maxLength: 1_000 }),
          Type.Number(),
          Type.Boolean(),
          Type.Null(),
        ])
      )
    ),
  },
  { additionalProperties: false }
);

/** Run kinds the poller can hand back. */
export const RunTypeSchema = Type.Union([
  Type.Literal("sync"),
  Type.Literal("action"),
  Type.Literal("automation"),
  Type.Literal("embed_backfill"),
  Type.Literal("auth"),
  /**
   * One conversation turn executed as one isolate job, claimed only by a fleet
   * worker that advertises the lane and run through `IsolateExecutor`. Distinct
   * from `chat_message`, a lobu-queue row the gateway drains itself and never
   * hands to a poller. A daemon that predates this lane must never claim an
   * `agent_turn`: its dispatch would fall through to a connector sync.
   */
  Type.Literal("agent_turn"),
]);

/** Categorized run exit reason on the failed-run path. */
export const WorkerExitReasonSchema = Type.Union([
  Type.Literal("ok"),
  Type.Literal("cancelled"),
  Type.Literal("error_message"),
  Type.Literal("timeout"),
  Type.Literal("oom"),
  Type.Literal("crash"),
]);

/**
 * Diagnostic fields the connector executor attaches on the failed-run path.
 * The worker redacts `output_tail` before sending; the backend stores it as-is.
 * Shared by `/complete` and `/complete-auth`.
 */
export const WorkerExitDiagnosticsSchema = Type.Object({
  output_tail: Type.Optional(Type.String()),
  exit_code: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
  exit_signal: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  exit_reason: Type.Optional(WorkerExitReasonSchema),
});

/**
 * OAuth grant the gateway hands a worker for a run: the access token for this
 * run only, never the refresh token. The worker host keeps it and the isolate
 * guest sees a per-run placeholder in its place.
 */
export const OAuthCredentialsSchema = Type.Object({
  accessToken: Type.String(),
  provider: Type.String(),
  expiresAt: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  scope: Type.Optional(Type.Union([Type.String(), Type.Null()])),
});

// ── poll ────────────────────────────────────────────────────────────────────

/**
 * Execution backends a worker can advertise capacity for. Declared here, and
 * imported by both the daemon that advertises and the gateway that gates on
 * it, because the two sides only agree by string equality: a typo in either
 * copy silently disables every claim for that worker rather than failing.
 */
export const EXECUTION_BACKENDS = {
  /** Artifact compiled from connector source and executed by the worker. */
  compiledConnector: "compiled_connector",
} as const;

/**
 * What a worker advertises when it sends no `backend_capacity`.
 *
 * Every daemon is compiled-capable by construction: `startDaemonCommand`
 * asserts the compiled runtime resolves and loads before the first poll, so a
 * polling daemon has already proven it.
 *
 * Capacity covers only work the SERVER hands over as code. A connector the
 * endpoint implements itself needs no advertised backend, because the gateway
 * ships nothing to run and the endpoint routes it from its own registry — that
 * is also what lets a device with a broken connector compiler keep serving its
 * native connectors and be recovered through one.
 */
export function defaultBackendCapacity(): Record<string, number> {
  return { [EXECUTION_BACKENDS.compiledConnector]: 1 };
}

/** Source references only. Message bodies and arbitrary attributes never enter this transport. */
const FeedReferenceEventSchema = Type.Object(
  {
    id: Type.String({ minLength: 1, maxLength: 1024 }),
    event_type: Type.String({ minLength: 1, maxLength: 100 }),
    resource_ref: Type.String({ minLength: 1, maxLength: 1024 }),
    resource_type: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
    occurred_at: Type.Optional(Type.String({ maxLength: 64 })),
  },
  { additionalProperties: false }
);

/** Each reference batch is atomic in the existing browser buffer and delivery transaction. */
const FeedReferenceBatchSchema = Type.Object(
  {
    id: Type.String({ minLength: 1, maxLength: 1024 }),
    events: Type.Array(FeedReferenceEventSchema, { maxItems: 500 }),
    checkpoint: Type.Optional(
      Type.Object(
        {
          previous: Type.Union([
            Type.Record(Type.String(), Type.Unknown()),
            Type.Null(),
          ]),
          next: Type.Record(Type.String(), Type.Unknown()),
        },
        { additionalProperties: false }
      )
    ),
    more: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false }
);

const FeedSubscriptionNotificationSchema = Type.Object(
  {
    scope_key: Type.String({ minLength: 1, maxLength: 100 }),
    binding_id: Type.String({ minLength: 1, maxLength: 200 }),
    epoch: Type.String({ minLength: 1, maxLength: 200 }),
    needs_rebind: Type.Boolean(),
    records: Type.Array(
      Type.Object(
        {
          revision: Type.Integer({
            minimum: 1,
            maximum: Number.MAX_SAFE_INTEGER,
          }),
          payload: FeedReferenceBatchSchema,
        },
        { additionalProperties: false }
      ),
      { maxItems: 25 }
    ),
  },
  { additionalProperties: false }
);

/** Bounded source activity and optional reference deliveries included in a worker poll. */
export const FeedNotificationSchema = Type.Object({
  feed_id: Type.Integer({ minimum: 1 }),
  connection_id: Type.Integer({ minimum: 1 }),
  feed_key: Type.String({ minLength: 1, maxLength: 200 }),
  notification_id: Type.String({ minLength: 1, maxLength: 200 }),
  changed: Type.Boolean(),
  subscription: Type.Optional(FeedSubscriptionNotificationSchema),
});

/**
 * Ceiling on how long the gateway holds an empty claim request. A client that
 * asks for more is rejected, so the client's own hold MUST be read from here
 * rather than restated: the two are one contract, and a client-side literal
 * above the schema maximum 400s every poll — a total dispatch outage.
 */
export const WORKER_POLL_MAX_WAIT_SECONDS = 25;

/** `POST /api/workers/poll` request body. */
export const PollRequestSchema = Type.Object({
  worker_id: Type.String(),
  /** Maximum time to hold an empty claim request; available work returns immediately. */
  wait_seconds: Type.Optional(
    Type.Integer({ minimum: 0, maximum: WORKER_POLL_MAX_WAIT_SECONDS })
  ),
  capabilities: Type.Optional(Type.Record(Type.String(), Type.Boolean())),
  /** Number of additional runs the worker can accept at this instant. */
  capacity_available: Type.Optional(
    Type.Integer({ minimum: 0, maximum: 1024 })
  ),
  /** Per-execution-backend capacity. Zero means the backend is not ready. */
  backend_capacity: Type.Optional(
    Type.Record(Type.String(), Type.Integer({ minimum: 0, maximum: 1024 }))
  ),
  platform: Type.Optional(Type.String()),
  app_version: Type.Optional(Type.String()),
  /**
   * Display name for the device, applied only when this poll is the device's
   * first registration. Later polls ignore it — the name belongs to the user
   * once they set one on the Devices page (`PATCH /api/me/devices/:id`).
   */
  label: Type.Optional(Type.String()),
  connector_manifests: Type.Optional(Type.Unknown()),
  /** Connector feed wake hints, plus source-reference deliveries for subscribed read-only feeds. */
  feed_notifications: Type.Optional(
    Type.Array(FeedNotificationSchema, { maxItems: 64 })
  ),
  /**
   * Agent kinds this device can run for Automations (e.g. `["claude-code"]`).
   * Advertised by the connector-worker daemon, derived from the binaries
   * actually resolvable on that machine — not the build's static kind table,
   * which would make the gate below inert. The gateway
   * persists it on `device_workers.agent_kinds` and withholds device-pinned
   * runs whose `agent_kind` the device did not advertise. Omit the field
   * entirely when the client runs no CLIs and should stay unrestricted; send
   * `[]` to claim no Automation runs at all — including runs that name no
   * `agent_kind`, since a device that runs nothing has no default either.
   */
  agent_kinds: Type.Optional(Type.Array(Type.String())),
});

/**
 * Per-automation device-worker CLI execution settings. Mirrors the server's
 * `automations.execution_config` jsonb column; a missing key means "use the
 * dispatcher/CLI default". Field names are snake_case to match the wire payload.
 */
export const AutomationExecutionConfigSchema = Type.Object({
  /** Wall-clock cap in seconds; the dispatcher enforces it by SIGTERM. */
  timeout_seconds: Type.Optional(Type.Integer()),
  /** Per-run dollar ceiling (claude-only today). */
  max_budget_usd: Type.Optional(Type.Number()),
  /** Model alias/id (`--model` / `-m`). */
  model: Type.Optional(Type.String()),
  /** Tool permission mode (`--permission-mode`). */
  permission_mode: Type.Optional(Type.String()),
  /** Reasoning effort accepted by the selected CLI and model. */
  effort: Type.Optional(Type.String()),
});

/**
 * Automation metadata in the poll envelope. `prompt` is the version-pinned
 * instructions (author prompt + frozen skill snapshots, composed server-side by
 * `formatDeviceAutomationInstructions`); `extraction_schema` is the derived
 * output contract the CLI must satisfy (null for untyped Automations).
 */
export const AutomationPollMetaSchema = Type.Object({
  id: Type.String(),
  name: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  slug: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  agent_kind: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  execution_config: Type.Optional(AutomationExecutionConfigSchema),
  prompt: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  extraction_schema: Type.Optional(
    Type.Union([Type.Record(Type.String(), Type.Unknown()), Type.Null()])
  ),
});

/** Trigger event in the automation poll envelope (`approved_input` verbatim). */
export const AutomationPollEventSchema = Type.Object({
  trigger_event_id: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  fired_at: Type.String(),
  payload: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
});

/** Identity context for a device-local Automation CLI run. */
export const AutomationPollContextSchema = Type.Object({
  device: Type.Object({ worker_id: Type.Optional(Type.String()) }),
  user: Type.Object({
    user_id: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  }),
  // Device execution: the per-run lobu-memory MCP session when the worker
  // advertises automations.execute. Legacy Mac bridge workers omit it.
  // `token` is a WorkerToken minted for the run's ASSIGNED AGENT — never the
  // polling device's PAT (a child PAT is bound to the user's personal org and
  // can't authenticate to a team org). `mcp_url` is the org-scoped direct MCP
  // endpoint (`<public origin>/mcp/<orgSlug>`), where the bearer opens its own
  // session. The daemon hands both to the spawned CLI as its MCP wiring and as
  // LOBU_API_TOKEN / LOBU_MEMORY_URL so `lobu memory` runs as the run's agent.
  // Absent when the run has no usable assigned agent, or when the legacy worker
  // did not advertise automations.execute. A capable standalone daemon fails
  // closed instead of falling back to its device PAT.
  agent_session: Type.Optional(
    Type.Object({
      conversation_id: Type.String(),
      mcp_url: Type.String(),
      token: Type.String(),
      expires_at: Type.Number(),
      /** Exact same-device ACP session to continue; never discovered by listing sessions. */
      resume_session_id: Type.Optional(
        Type.String({ minLength: 1, maxLength: 512 })
      ),
    })
  ),
});

/**
 * `payload` of an automation poll response — the envelope a device-local CLI
 * executor passes to the spawned agent. Built ad hoc by `poll.ts` and
 * hand-decoded by the Mac app's `AutomationDispatcher`; typed here so the TS
 * daemon can express the same job.
 */
export const AutomationPollPayloadSchema = Type.Object({
  automation: AutomationPollMetaSchema,
  event: AutomationPollEventSchema,
  context: AutomationPollContextSchema,
});

/**
 * `payload` of an agent-turn poll response.
 *
 * The provider credential is deliberately NOT here: it rides the response's
 * ordinary `credentials.accessToken`, so the worker host conceals it behind a
 * per-run placeholder exactly as it does a connector's OAuth token. Its value
 * is the gateway's own `lobu_secret_` placeholder for the agent, which only the
 * gateway's secret proxy at `base_url` can resolve — the worker never holds a
 * real provider key at either hop.
 */
/**
 * Base64 length of the largest image one turn may carry.
 *
 * The byte cap itself lives with the producer that enforces it
 * (`MAX_TURN_IMAGE_BYTES`, 5 MiB, in the server's `agent-turn-attachments.ts`);
 * this is the same number expressed in the units the wire field is measured
 * in, so the schema can reject an oversized payload without importing the
 * server into the contract package.
 */
const MAX_TURN_IMAGE_BASE64_CHARS = Math.ceil((5 * 1024 * 1024) / 3) * 4;

/**
 * Base64 ceiling for ONE non-image attachment, matching the producer's 5 MiB
 * per-file cap (`MAX_TURN_FILE_BYTES` in `agent-turn-attachments.ts`).
 *
 * The same number as an image's, and for the same reason: the whole envelope
 * crosses the isolate bridge as one string, so a file and an image cost the
 * bridge identically and there is no reason to admit more of one than the other.
 */
const MAX_TURN_FILE_BASE64_CHARS = Math.ceil((5 * 1024 * 1024) / 3) * 4;

export const AgentTurnPollPayloadSchema = Type.Object({
  turn: Type.Object({
    agent_id: Type.String({ minLength: 1 }),
    conversation_id: Type.String({ minLength: 1 }),
    message_id: Type.String({ minLength: 1 }),
    /** What the human said, verbatim. May be empty when the turn is attachments only. */
    message_text: Type.String({ maxLength: 32_000 }),
    /**
     * Caller-supplied context for THIS turn only (the API's `ephemeralContext`,
     * or the chat bridge's first-turn attention digest). Delivered on the
     * guest's transient-context channel, never folded into `message_text`:
     * the durable user message replays on every later turn, so a one-turn
     * hint folded there would become permanent history. Bounded at the same
     * 2 KiB the producers already clamp to.
     */
    ephemeral_context: Type.Optional(Type.String({ maxLength: 2_048 })),
    /**
     * Image attachments of THIS message, already resolved to bytes by the
     * gateway and inlined here as base64.
     *
     * They are inlined rather than referenced because the guest must never
     * fetch an attachment: the producer reads each one out of the artifact
     * store by the artifact id the gateway itself minted for this message, so
     * the bytes the model sees are bytes Lobu already owns, and no attachment
     * URL — signed or not — ever crosses into the isolate. Bounded per image
     * and in total by the producer; an attachment over the bound is dropped
     * with a log line rather than truncated.
     *
     * The bounds here RESTATE the producer's own caps
     * (`agent-turn-attachments.ts`: 8 images, 5 MiB each) so the contract is
     * checkable on its own rather than only as a property of the one producer
     * that writes it. `maxLength` is the base64 length of a capped image —
     * 4 characters per 3 bytes, rounded up to the padded quantum.
     */
    message_images: Type.Optional(
      Type.Array(
        Type.Object({
          /** `image/png`, `image/jpeg`, … — the artifact's own stored content type. */
          mime_type: Type.String({ minLength: 1, maxLength: 128 }),
          /** The artifact's bytes, base64. */
          data: Type.String({
            minLength: 1,
            maxLength: MAX_TURN_IMAGE_BASE64_CHARS,
          }),
        }),
        { maxItems: 8 }
      )
    ),
    /**
     * The message's NON-IMAGE attachments, with their bytes.
     *
     * The gateway reads the bytes out of the artifact store it already owns and
     * seeds them into the turn's in-memory `input/` directory. Bytes travel
     * base64 for the same reason an
     * image's do: the guest must never fetch an attachment itself, so no
     * attachment URL, signed or not, crosses into the isolate.
     *
     * `data` is optional because a file the producer could not resolve is still
     * NAMED for the model rather than silently dropped — the model must not
     * answer about a file it was never told existed. A file without `data` is
     * one the turn cannot open, and the prompt says so.
     *
     * The bound RESTATES the producer's own cap (`agent-turn-attachments.ts`)
     * so the contract is checkable on its own. `maxLength` is the base64 length
     * of a capped file: 4 characters per 3 bytes, padded.
     */
    message_files: Type.Optional(
      Type.Array(
        Type.Object({
          name: Type.String({ minLength: 1, maxLength: 512 }),
          mime_type: Type.String({ minLength: 1, maxLength: 128 }),
          size: Type.Optional(Type.Integer({ minimum: 0 })),
          /** The artifact's bytes, base64. Absent when they could not be resolved. */
          data: Type.Optional(
            Type.String({ minLength: 1, maxLength: MAX_TURN_FILE_BASE64_CHARS })
          ),
        }),
        { maxItems: 32 }
      )
    ),
    /**
     * The agent's enabled skills, each already rendered to its `SKILL.md` body.
     *
     * The guest seeds these at `{workspace}/.skills/<name>/SKILL.md` so the
     * agent can read them. They ride the turn rather than being fetched because
     * the guest has no egress and no disk to cache them on.
     */
    skills: Type.Optional(
      Type.Array(
        Type.Object({
          name: Type.String({
            minLength: 1,
            maxLength: SKILL_DIRECTORY_NAME_MAX_CHARS,
          }),
          content: Type.String({ maxLength: SKILL_CONTENT_MAX_CHARS }),
        }),
        { maxItems: RUN_SKILLS_MAX }
      )
    ),
    system_prompt: Type.String(),
    /**
     * Explicit per-turn reasoning effort, resolved from the Automation's
     * `execution_config.effort` or the send-message body. Absent leaves the
     * guest's thinking off, which is what every turn on this lane got before
     * the field existed; the guest rejects a level it does not know or that
     * `provider.reasoning: false` says the model cannot serve.
     */
    effort: Type.Optional(Type.String()),
    /** Native Pi session JSONL, read after this conversation's claim is admitted. */
    session_jsonl: Type.String(),
    provider: Type.Object({
      api: Type.Union([
        Type.Literal("anthropic-messages"),
        Type.Literal("openai-completions"),
        // Official OpenAI is routed through Responses, not Chat Completions,
        // so current reasoning models can use tools — see the promotion in
        // `provider-catalog.ts`. pi-ai implements it on the same `openai` SDK
        // as completions, so it is isolate-compatible for the same reason.
        Type.Literal("openai-responses"),
        Type.Literal("openai-codex-responses"),
      ]),
      provider: Type.String({ minLength: 1 }),
      model_id: Type.String({ minLength: 1 }),
      /**
       * Upstream capabilities pi-ai would otherwise auto-detect from a model's
       * base URL. It cannot here: `base_url` below is the secret proxy, so
       * every provider wears the same hostname. The gateway resolves them
       * while it still holds the real upstream; absent leaves pi-ai to guess.
       */
      compat: Type.Optional(
        Type.Object({
          supportsStore: Type.Optional(Type.Boolean()),
        })
      ),
      /** The gateway's agent-scoped secret-proxy base URL. */
      base_url: Type.String({ minLength: 1 }),
      /**
       * pi-ai's `Model.maxTokens` for this model: the output ceiling the
       * selected adapter is allowed to ask for. Absent → the guest lets the
       * adapter apply its own default rather than inventing a number.
       */
      max_tokens: Type.Optional(Type.Integer({ minimum: 1 })),
      /**
       * pi-ai's `Model.reasoning`: whether this model supports extended
       * thinking. The guest builds its `Model` from this envelope and has no
       * registry to consult. Absent means the model is unknown: reasoning
       * stays off unless the caller explicitly requests an effort level.
       */
      reasoning: Type.Optional(Type.Boolean()),
      /**
       * pi-ai's `Model.thinkingLevelMap`: the provider's name for each
       * thinking level, `null` where the model does not serve that level.
       * gpt-5-mini maps `off` to `null` because it cannot turn reasoning off;
       * without the map pi-ai sends `effort: "none"` and OpenAI rejects it.
       * Absent → pi-ai's own defaults.
       */
      thinking_level_map: Type.Optional(
        Type.Record(Type.String(), Type.Union([Type.String(), Type.Null()]))
      ),
      /**
       * The modalities this model accepts, in pi-ai's own `Model.input`
       * vocabulary and resolved from pi-ai's model registry — NOT guessed
       * here. pi reads it to decide whether an image survives to the wire: a
       * model without `"image"` has every image block replaced by
       * "(image omitted: model does not support images)" before the request is
       * built, which is what a non-vision model must get. Absent →
       * the guest assumes text only.
       */
      input: Type.Optional(
        Type.Array(Type.Union([Type.Literal("text"), Type.Literal("image")]), {
          minItems: 1,
        })
      ),
    }),
    /**
     * Tools the turn may call. Each is an MCP tool the gateway proxies, reached
     * from the guest as `POST {gateway_url}/mcp/{mcp_id}/tools/{name}` with the
     * turn's one credential as the bearer — the same worker token the secret
     * proxy accepts, so a turn with tools still carries exactly one secret.
     * Absent → the turn runs with no tools.
     */
    tools: Type.Optional(
      Type.Object({
        /** The gateway the MCP route lives on, mount path included. */
        gateway_url: Type.String({ minLength: 1 }),
        definitions: Type.Array(
          Type.Object({
            mcp_id: Type.String({ minLength: 1 }),
            name: Type.String({ minLength: 1 }),
            description: Type.String(),
            /** The tool's JSON schema for its arguments, as the MCP server published it. */
            input_schema: Type.Record(Type.String(), Type.Unknown()),
          })
        ),
        /**
         * The workspace tools available for this turn. They run against
         * a per-turn in-memory filesystem inside the isolate: local `bash` is
         * just-bash, the rest are pi's file tools over the same filesystem.
         * Absent or empty → no workspace tools.
         */
        builtin: Type.Optional(
          Type.Array(
            Type.Union([
              Type.Literal("bash"),
              Type.Literal("read"),
              Type.Literal("write"),
              Type.Literal("edit"),
              Type.Literal("grep"),
              Type.Literal("ls"),
              Type.Literal("find"),
            ])
          )
        ),
        /**
         * Present when the conversation is pinned to a remote runtime sandbox.
         * `bash` then runs there — the host posts each command to the gateway's
         * `/internal/runtime/exec` with the turn's own token, whose signed claims
         * name the provider — instead of in the in-memory workspace. File tools
         * remain in the in-memory workspace.
         */
        remote_runtime: Type.Optional(
          Type.Object({ provider_id: Type.String({ minLength: 1 }) })
        ),
        /**
         * The gateway tools available for this turn, by NAME only —
         * `ask_user`, `send_message` and the rest of
         * `@lobu/plugin-conversations`. The guest runs that package's own
         * implementation, so the route, the request body and the schema live
         * there and never on this wire; sending a name the package does not
         * define drops the tool rather than inventing one.
         *
         * They reach the SAME gateway on the SAME bearer as the MCP tools
         * above, so a turn with them still carries exactly one credential.
         */
        gateway: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
        /**
         * The media tools available for this turn, by NAME only —
         * `upload_file`, `generate_image`, `generate_audio` from
         * `@lobu/plugin-media`. Same contract as `gateway` above: the guest
         * runs that package's own implementation, so the routes and schemas
         * live there and never on this wire.
         *
         * `upload_file` additionally needs `builtin` to be non-empty. It reads
         * a file, and on this lane the only filesystem is the turn's in-memory
         * workspace; a turn without one is offered the other two and not it.
         */
        media: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
        /**
         * Which conversation those tools post into. Required whenever
         * `gateway` or `media` is non-empty: a tool that addresses a channel
         * cannot default one, and the guest must never infer routing.
         */
        conversation: Type.Optional(
          Type.Object({
            channel_id: Type.String({ minLength: 1 }),
            conversation_id: Type.String({ minLength: 1 }),
            platform: Type.String({ minLength: 1 }),
          })
        ),
        /**
         * Ask the turn's own model for follow-up chips after it answers and
         * return them with the completion. Set by the gateway only for a
         * human-facing turn; absent → no chips.
         */
        follow_ups: Type.Optional(Type.Literal(true)),
      })
    ),
    /**
     * Long-term memory for this turn: `@lobu/plugin-memory`'s recall hook
     * before the model runs and its capture hook after it answers. Both reach
     * `search_memory`, `read_knowledge` and `save_memory` on the named MCP
     * server, over the SAME route and the SAME bearer every other tool call
     * takes — so a turn with memory still carries exactly one credential and
     * reaches one host.
     *
     * Absent → the turn recalls nothing and captures nothing, which is what a
     * turn whose agent has no Lobu MCP server gets.
     */
    memory: Type.Optional(
      Type.Object({
        /** The MCP server the two memory tools are mounted on. */
        mcp_id: Type.String({ minLength: 1 }),
        /** The agent a captured observation is attributed to. */
        agent_id: Type.String({ minLength: 1 }),
        /**
         * What recall searches for, when `message_text` is not it. An
         * Automation run's message is a dispatch prompt that opens with fixed
         * text, so the producer, which still holds the run's event and
         * instructions, states the query here.
         *
         * Absent → recall searches with `message_text`. Empty → the turn has
         * nothing worth searching for and recall is skipped; capture still runs.
         */
        recall_query: Type.Optional(Type.String({ maxLength: 2_000 })),
      })
    ),
    /**
     * pi's compaction settings for this turn plus the model's context window,
     * which is what the trigger is measured against. Absent → no compaction.
     */
    compaction: Type.Optional(
      Type.Object({
        enabled: Type.Boolean(),
        context_window: Type.Integer({ minimum: 1 }),
        reserve_tokens: Type.Integer({ minimum: 0 }),
        keep_recent_tokens: Type.Integer({ minimum: 0 }),
      })
    ),
    /**
     * Lobu's pre-compaction memory flush: a silent prompt asking the model to
     * store what it would lose, run once per compaction cycle when the next
     * prompt would land within `soft_threshold_tokens` of compaction. Whether it
     * is due is derived from the native session entries. Absent → no flush.
     */
    memory_flush: Type.Optional(
      Type.Object({
        enabled: Type.Boolean(),
        soft_threshold_tokens: Type.Integer({ minimum: 0 }),
        system_prompt: Type.String(),
        prompt: Type.String(),
      })
    ),
    /**
     * Hosts the turn may reach. An agent turn is deny-all by default, unlike a
     * connector's open one, so this is normally just the gateway.
     */
    allowed_hosts: Type.Array(Type.String({ minLength: 1 })),
  }),
});

/** Exact source revisions accepted by a successful connector sync. */
export const FeedSourceAckSchema = Type.Object({
  binding_id: Type.String({ minLength: 1, maxLength: 200 }),
  epoch: Type.String({ minLength: 1, maxLength: 200 }),
  records: Type.Array(
    Type.Object({
      id: Type.String({ minLength: 1, maxLength: 1024 }),
      revision: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    }),
    { maxItems: 1000 }
  ),
});
export type FeedSourceAck = Static<typeof FeedSourceAckSchema>;

/** `POST /api/workers/poll` response body (a claimed run, or a poll-again). */
export const PollResponseSchema = Type.Object({
  /** Server-owned display identity. Never sourced from action_input. */
  source_attribution: Type.Optional(SourceAttributionSchema),
  /** The page of whoever `source_attribution` names (agent, MCP client or Automation), else the run's. */
  source_url: Type.Optional(Type.String()),
  next_poll_seconds: Type.Optional(Type.Number()),
  feed_notification_receipts: Type.Optional(
    Type.Array(
      Type.Object({
        feed_id: Type.Integer(),
        connection_id: Type.Integer(),
        feed_key: Type.String(),
        notification_id: Type.String(),
        active: Type.Boolean(),
        ack: Type.Optional(Type.Union([FeedSourceAckSchema, Type.Null()])),
      })
    )
  ),
  /** Server-derived parent sync authority; never taken from action input. */
  feed_context: Type.Optional(
    Type.Object({
      dry_run: Type.Boolean(),
      connection_id: Type.Integer(),
      feed_id: Type.Integer(),
      feed_key: Type.String(),
      device_worker_id: Type.String(),
      ack: Type.Union([FeedSourceAckSchema, Type.Null()]),
      subscription: Type.Optional(
        Type.Object({
          scope_key: Type.String(),
          event_types: Type.Array(Type.String()),
        })
      ),
    })
  ),
  page_activations: Type.Optional(
    Type.Array(
      Type.Object({
        run_id: Type.Integer(),
        urls: Type.Array(Type.String()),
        // What the draft's notice tells its owner; null for a draft without one.
        title: Type.Union([Type.String(), Type.Null()]),
        text: Type.Union([Type.String(), Type.Null()]),
      })
    )
  ),
  run_id: Type.Optional(Type.Integer()),
  run_type: Type.Optional(RunTypeSchema),
  auth_profile_id: Type.Optional(Type.Integer()),
  previous_credentials: Type.Optional(
    Type.Union([Type.Record(Type.String(), Type.Unknown()), Type.Null()])
  ),
  connector_key: Type.Optional(Type.String()),
  feed_key: Type.Optional(Type.String()),
  /**
   * Contract identity of the pinned manifest artifact, so a device can refuse
   * a manifest it does not implement at that exact hash.
   */
  connector_manifest_hash: Type.Optional(Type.String({ minLength: 1 })),
  config: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  db_egress_policy: Type.Optional(
    Type.Union([Type.Literal("block-private"), Type.Literal("allow-private")])
  ),
  /**
   * Operator-configured exact hosts (comma-separated) exempt from the private-IP
   * range check under `block-private` — e.g. a Tailscale/CGNAT DB. Travels the
   * same gateway-authoritative channel as `db_egress_policy` and REPLACES any
   * worker-local list. Never exempts metadata/link-local/multicast.
   */
  db_egress_allow_hosts: Type.Optional(Type.String()),
  checkpoint: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  entity_ids: Type.Optional(Type.Array(Type.Integer())),
  credentials: Type.Optional(Type.Union([OAuthCredentialsSchema, Type.Null()])),
  connection_credentials: Type.Optional(
    Type.Record(Type.String(), Type.Unknown())
  ),
  /** Gateway-only credential delivery. Requires the http_auth worker capability. */
  http_auth: Type.Optional(Type.Boolean()),
  connection_id: Type.Optional(Type.Integer()),
  feed_id: Type.Optional(Type.Integer()),
  compiled_code: Type.Optional(Type.String()),
  session_state: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  browser_grant: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  connector_version: Type.Optional(Type.String()),
  action_key: Type.Optional(Type.String()),
  /** Native device operation key; public connector operations use action_key. */
  operation_key: Type.Optional(Type.String()),
  action_input: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  entity: Type.Optional(
    Type.Object({
      id: Type.Integer(),
      name: Type.String(),
      entity_type: Type.String(),
      metadata: Type.Record(Type.String(), Type.Unknown()),
    })
  ),
  /** Owning org of a claimed device-local CLI run. */
  organization_id: Type.Optional(Type.String()),
  /**
   * Envelope for an `automation` run (a device-local CLI) or an `agent_turn`
   * run. The gateway composes the prompt context and the worker reports
   * through the matching completion endpoint. No connector code is shipped.
   */
  payload: Type.Optional(
    Type.Union([AutomationPollPayloadSchema, AgentTurnPollPayloadSchema])
  ),
});

export const ActivatePageRequestSchema = Type.Object({
  worker_id: Type.String({ minLength: 1 }),
  run_id: Type.Integer({ minimum: 1 }),
  tab_id: Type.Integer({ minimum: 0 }),
  url: Type.String({ format: "uri" }),
});

export const ActivatePageResponseSchema = Type.Object({
  status: Type.Union([Type.Literal("activated"), Type.Literal("unavailable")]),
});

// ── stream ──────────────────────────────────────────────────────────────────

/**
 * One collected item in a `/stream` batch. This is the SERVER-accepted superset:
 * the connector-worker's `ContentItem` sends the plain-content subset (id,
 * payload_text, author/source/score/embedding…), while richer producers (the
 * chrome extension and media feeds) also send `payload_type` with
 * structured `payload_data` and `attachments`. All are optional
 * so a bare content item still validates.
 */
export const ContentItemSchema = Type.Object({
  id: Type.String(),
  title: Type.Optional(Type.String()),
  payload_type: Type.Optional(
    Type.Union([
      Type.Literal("text"),
      Type.Literal("markdown"),
      Type.Literal("media"),
      Type.Literal("empty"),
    ])
  ),
  payload_text: Type.String(),
  payload_data: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  attachments: Type.Optional(Type.Array(Type.Unknown())),
  author_name: Type.Optional(Type.String()),
  occurred_at: Type.String(),
  source_url: Type.Optional(Type.String()),
  score: Type.Optional(Type.Number()),
  metadata: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  origin_parent_id: Type.Optional(Type.String()),
  embedding: Type.Optional(Type.Array(Type.Number())),
  embedding_model: Type.Optional(Type.String()),
  origin_type: Type.Optional(Type.String()),
  semantic_type: Type.Optional(Type.String()),
  automation_signals: Type.Optional(
    Type.Array(ConnectorAutomationSignalDraftSchema, { maxItems: 16 })
  ),
});

/**
 * `POST /api/workers/stream` batch body. `worker_id` is optional here (unlike
 * the /complete family): a legacy streamer may omit it, and the run-ownership
 * gate on /stream keys off the run's claimed_by, not this field.
 */
export const StreamBatchSchema = Type.Object({
  type: Type.Literal("batch"),
  run_id: Type.Integer(),
  worker_id: Type.Optional(Type.String()),
  items: Type.Array(ContentItemSchema),
  checkpoint: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
});

// ── complete family ─────────────────────────────────────────────────────────

/** `POST /api/workers/complete` (sync/automation run terminal report). */
export const CompleteRequestSchema = Type.Composite([
  Type.Object({
    run_id: Type.Integer(),
    worker_id: Type.String(),
    status: Type.Union([Type.Literal("success"), Type.Literal("failed")]),
    items_collected: Type.Optional(Type.Integer()),
    error_message: Type.Optional(Type.String()),
    /**
     * Why a `failed` sync failed, as a typed code, when the worker can tell
     * from structure (an HTTP status, a host step's code, or a code the
     * connector declared). Carried as a plain string on the wire like
     * `/complete-action`'s: the gateway ignores a value it does not know.
     */
    error_code: Type.Optional(Type.Unsafe<ToolErrorCode>(Type.String())),
    checkpoint: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    more: Type.Optional(Type.Boolean()),
    auth_update: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  }),
  WorkerExitDiagnosticsSchema,
]);

/** `POST /api/workers/complete-action`. */
export const CompleteActionRequestSchema = Type.Object({
  run_id: Type.Integer(),
  worker_id: Type.String(),
  status: Type.Union([Type.Literal("success"), Type.Literal("failed")]),
  action_output: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  error_message: Type.Optional(Type.String()),
  /**
   * Why a `failed` action failed, as a typed code, when the worker can tell
   * from structure (an exit code, an HTTP status, a page refusal). Typed as a
   * `ToolErrorCode` for producers but carried as a plain string on the wire:
   * the gateway ignores a value it does not know, so a worker on a newer
   * catalog never fails its completion, and an older worker simply omits it.
   */
  error_code: Type.Optional(Type.Unsafe<ToolErrorCode>(Type.String())),
});

/** One event returned by `/fetch-events-for-embedding` for the worker to embed. */
export const EmbedEventSchema = Type.Object({
  id: Type.Integer(),
  content: Type.String(),
  title: Type.Union([Type.String(), Type.Null()]),
});

/** One (event, chunk) embedding in a `/complete-embeddings` batch. */
export const EmbeddingEntrySchema = Type.Object({
  event_id: Type.Integer(),
  chunk_index: Type.Integer(),
  embedding: Type.Array(Type.Number()),
  embedding_model: Type.Optional(Type.String()),
});

/** `POST /api/workers/complete-embeddings`. */
export const CompleteEmbeddingsRequestSchema = Type.Object({
  run_id: Type.Integer(),
  worker_id: Type.String(),
  embeddings: Type.Array(EmbeddingEntrySchema),
  error_message: Type.Optional(Type.String()),
});

/**
 * `POST /api/workers/complete-auth` (auth run terminal report). Carries the
 * same exit diagnostics as `/complete`.
 */
export const CompleteAuthRequestSchema = Type.Composite([
  Type.Object({
    run_id: Type.Integer(),
    worker_id: Type.String(),
    status: Type.Union([Type.Literal("success"), Type.Literal("failed")]),
    credentials: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    metadata: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    error_message: Type.Optional(Type.String()),
  }),
  WorkerExitDiagnosticsSchema,
]);

/**
 * `POST /api/workers/me/runs/:runId/complete-automation` (device-side EXIT
 * REPORT). The run id travels in the URL, not the body. Reports process exit
 * metadata for an automation run executed by a local CLI agent; `finalize_attempt`
 * is the finalize round the reporting spawn ran under (0 for the first), which
 * makes the report replayable across a lost response.
 */
export const CompleteAutomationRequestSchema = Type.Object({
  worker_id: Type.String(),
  output: Type.Optional(Type.String()),
  error: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  duration_ms: Type.Optional(Type.Integer()),
  exit_code: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
  exit_signal: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  exit_reason: Type.Optional(WorkerExitReasonSchema),
  finalize_attempt: Type.Optional(Type.Integer()),
  /**
   * The provider fault behind `error`, when the agent's adapter reported it by
   * type rather than in prose. A plain string on the wire: the server ignores
   * a value it does not know, and an older device simply omits it.
   */
  error_code: Type.Optional(Type.Unsafe<AgentErrorCode>(Type.String())),
});

/**
 * Response from `complete-automation`. `status: "resume"` means the run is
 * still claimed and the device should re-spawn its CLI with `nudge` appended
 * (bounded by `max_attempts`). Other statuses are terminal.
 */
export const CompleteAutomationResponseSchema = Type.Object({
  ok: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
  status: Type.String(),
  reason_code: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  attempt: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
  max_attempts: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
  nudge: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  error: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  run_id: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
  idempotent: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
});

/**
 * `POST /api/workers/complete-agent-turn`.
 *
 * `session_jsonl` is Pi's native session state, to resume the next turn, and
 * the same body carries the reply.
 */
/** What of a tool's output travels with its trace. */
export const TURN_TOOL_OUTPUT_MAX_CHARS = 2_000;

/**
 * One finished tool call on an `agent_turn`, as the client should see it.
 *
 * The server renders this into the established `tool_use` custom event, so the
 * SPA, promptfoo provider and menubar keep one tool-trace shape.
 *
 * Mandatory external-effect evidence. The worker retains each trace until the
 * server explicitly acknowledges durable storage; capacity overflow fails the
 * turn honestly rather than dropping evidence.
 */
export const TurnToolEventSchema = Type.Object({
  tool_call_id: Type.String({ maxLength: 256 }),
  name: Type.String({ maxLength: 256 }),
  /**
   * The accepted input run this call was started for, so a result that lands
   * after a mid-turn follow-up stays attributed to the message that initiated
   * it rather than to whichever input is active when it finishes. Absent on
   * traces from workers that predate per-input attribution; the completion
   * route then attributes them to the owning input.
   */
  input_run_id: Type.Optional(Type.Integer({ minimum: 1 })),
  /**
   * The call's arguments, as the model sent them. The SPA renders `input` as
   * the tool row's args. Absent when the start of the call was not observed.
   */
  input: Type.Optional(Type.Unknown()),
  is_error: Type.Boolean(),
  output: Type.String({ maxLength: TURN_TOOL_OUTPUT_MAX_CHARS }),
  /**
   * Structured retrieval evidence, built by the worker from the UNCLIPPED
   * result. `output` above is clipped for display and a truncated JSON body
   * parses to nothing, so this cannot be re-derived server-side — the
   * promptfoo provider's `retrievedContext` is only as complete as this field.
   */
  result_summary: Type.Optional(
    Type.Object({
      event_ids: Type.Optional(Type.Array(Type.Integer())),
      snippets: Type.Optional(
        Type.Array(
          Type.Object({
            id: Type.Integer(),
            text: Type.String({ maxLength: TURN_TOOL_OUTPUT_MAX_CHARS }),
          }),
          { maxItems: 16 }
        )
      ),
    })
  ),
});

/**
 * How many finished tool traces a turn holds at once, on the worker's queue and
 * as the bound on the completion body's trailing batch.
 *
 * One definition because it is now both: the worker fails the turn rather than
 * exceed this cap, and the completion route rejects a body that exceeds it. A
 * trace is mandatory external-effect evidence, so a turn that spends its budget
 * on tool calls fails honestly with its retained prefix instead of growing an
 * unbounded queue, shedding the oldest silently, or filing an unbounded
 * request.
 */
export const TURN_TOOL_EVENT_QUEUE_MAX = 50;

/** Per-execution input bound shared by repeatable offers and committed receipts. */
export const AGENT_TURN_INPUT_MAX = 32;

export const CompleteAgentTurnRequestSchema = Type.Object({
  run_id: Type.Integer(),
  worker_id: Type.String(),
  /**
   * The agent turn credential this attempt was claimed with (the poll's
   * `credentials.accessToken`, or its refresh). The server accepts the report
   * only while it names the run's current attempt (`isCurrentAgentTurnAttempt`
   * in the server): after a requeue, a stalled attempt re-claimed under the
   * same worker id is refused with 409 and must stop the turn. Once a turn
   * has been re-run, a report without it is refused too, and an attempt whose
   * heartbeats never carry it is not re-run when its worker dies.
   */
  turn_credential: Type.Optional(
    Type.String({ minLength: 1, maxLength: 65_536 })
  ),
  status: Type.Union([Type.Literal("completed"), Type.Literal("failed")]),
  text: Type.Optional(Type.String()),
  stop_reason: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  usage: Type.Optional(
    Type.Union([
      Type.Object({ input: Type.Integer(), output: Type.Integer() }),
      Type.Null(),
    ])
  ),
  /** Required for success; may be absent when the guest failed before session initialization. */
  session_jsonl: Type.Optional(Type.String()),
  /** Required for success; identifies new native user entries committed with this turn. */
  consumed_inputs: Type.Optional(
    Type.Array(
      Type.Object({
        run_id: Type.Integer({ minimum: 1 }),
        session_entry_id: Type.String({ minLength: 1 }),
        /**
         * This input's own answer text, not the execution's. Present on
         * receipts from workers with per-input attribution; absent on
         * receipts from older workers, which the completion route delivers
         * as one execution-wide reply (the pre-#3662 contract those claims
         * were admitted under).
         */
        response_text: Type.Optional(
          Type.String({ minLength: 1, maxLength: 32_000 })
        ),
        /**
         * The tools this input's answer actually used, in first-call order.
         * Per-input like the answer: never the execution-wide ledger, which
         * would attribute a sibling input's calls to this reply.
         */
        tools_used: Type.Optional(
          Type.Array(Type.String({ maxLength: 256 }), { maxItems: 50 })
        ),
        /**
         * The first tool error attributed to this input, quoted exactly as the
         * tool returned it. Preserved independently of how the model paraphrases
         * the failure in prose, so the durable record keeps the actionable
         * message even when the reply does not.
         */
        first_error: Type.Optional(
          Type.String({ minLength: 1, maxLength: TURN_TOOL_OUTPUT_MAX_CHARS })
        ),
      }),
      { maxItems: AGENT_TURN_INPUT_MAX }
    )
  ),
  /**
   * Every tool this turn invoked, first-call order. Absent and `[]` are NOT
   * the same: absent means the worker did not record a ledger, `[]` means the
   * turn called nothing, so a successful turn must send the array even when
   * it called nothing.
   */
  tools_used: Type.Optional(Type.Array(Type.String())),
  /**
   * The owner input's first tool error, quoted exactly as the tool returned
   * it. Steered inputs carry theirs on their `consumed_inputs` receipts, so
   * every terminal reply is stamped with its own input's failure rather than
   * the execution-wide first one. Preserved independently of how the model
   * paraphrases the failure in prose.
   */
  first_error: Type.Optional(
    Type.String({ minLength: 1, maxLength: TURN_TOOL_OUTPUT_MAX_CHARS })
  ),
  /**
   * The turn already posted its answer INTO the conversation it is replying to,
   * through the `send_message`/`present_event` conversation tool. The user has
   * read that message, so delivering `text` as well is the double-post.
   *
   * The guest learns this from the plugin's own `onInBandReplyDelivered` hook.
   * It travels here so the completion route can stamp `repliedInBand` on the
   * terminal `thread_response`, where the renderers' existing suppression
   * (`chat-response-bridge`) already acts on it.
   */
  replied_in_band: Type.Optional(Type.Boolean()),
  /**
   * Follow-up chips for the owner's answer, proposed by the same model after it
   * answered (`tools.follow_ups`). The worker is untrusted, so the completion
   * route re-sanitizes them; the gateway delivers them with the reply.
   */
  suggestions: Type.Optional(
    Type.Array(Type.Object({ title: Type.String(), message: Type.String() }), {
      maxItems: SUGGESTION_LIMITS.maxPrompts,
    })
  ),
  /**
   * Tool traces that finished too late to ride a heartbeat, oldest first.
   *
   * The heartbeat publish is fenced on the run still being `running`, and THIS
   * request is what makes it `completed`, so a trace flushed on the final beat
   * matches no row and is dropped. A turn whose only tool call ends just before
   * it answers loses its only trace that way every time, not occasionally.
   *
   * Delivered here instead of acknowledged on the beat: the completion route
   * already holds the run lock with the reply envelope in scope, so a trace
   * that arrives with the answer is written on the same transaction as the
   * answer rather than racing it.
   */
  turn_tool_events: Type.Optional(
    Type.Array(TurnToolEventSchema, { maxItems: TURN_TOOL_EVENT_QUEUE_MAX })
  ),
  error: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  exit_reason: Type.Optional(WorkerExitReasonSchema),
});

export const CompleteAgentTurnResponseSchema = Type.Object({
  ok: Type.Boolean(),
  status: Type.Union([
    Type.Literal("completed"),
    Type.Literal("failed"),
    Type.Literal("cancelled"),
  ]),
  idempotent: Type.Optional(Type.Boolean()),
});

// ── auth signalling ─────────────────────────────────────────────────────────

/** `POST /api/workers/emit-auth-artifact`. */
export const EmitAuthArtifactRequestSchema = Type.Object({
  run_id: Type.Integer(),
  worker_id: Type.String(),
  artifact: Type.Record(Type.String(), Type.Unknown()),
});

/** `POST /api/workers/poll-auth-signal` request. */
export const PollAuthSignalRequestSchema = Type.Object({
  run_id: Type.Integer(),
  worker_id: Type.String(),
  signal_name: Type.String(),
});

/** `POST /api/workers/poll-auth-signal` response. */
export const PollAuthSignalResponseSchema = Type.Object({
  signal: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
});

/**
 * Ceiling on ONE streamed turn delta batch, in characters.
 *
 * A delta is INCREMENTAL — the span of reply the client has not been sent yet,
 * not the reply so far — so this bounds one batch, never the answer. Text the
 * cap holds back stays queued on the worker and rides the next batch, so a
 * reply longer than this arrives in several batches rather than losing its
 * head. (The whole reply's own bound is `TURN_MESSAGE_CHARS`, applied by the
 * gateway to the terminal text; the two are deliberately unrelated numbers.)
 */
export const TURN_DELTA_MAX_CHARS = 24_000;

/**
 * The isolate bridge's string cap for one agent turn.
 *
 * The guest receives the whole turn as ONE JSON string across the bridge, and
 * the worker terminates the run over this many bytes. The server's admission
 * budget is counted in RAW bytes against the same ceiling, so raw admission
 * has to leave room for base64's ~4/3 inflation plus the session journal and
 * the system prompt.
 *
 * ONE value, in the contract both sides already import: the producer that
 * admits an envelope and the bridge that terminates over it must agree, and
 * two package-local literals agreed only by coincidence — a change on either
 * side left the other's assertion green.
 */
export const AGENT_TURN_BRIDGE_BYTES = 32 * 1024 * 1024;

/**
 * JSON-encoded bytes of extracted PDF text the worker may add to one agent
 * turn, across all its attachments; about 1,000 dense pages. It crosses the
 * same bridge string, so the server's envelope budget counts it.
 */
export const AGENT_TURN_PDF_TEXT_BYTES = 3 * 1024 * 1024;

/**
 * `POST /api/workers/heartbeat`. `progress` is a coarse liveness counter, not an
 * authoritative item count (that arrives on `/stream` + `/complete`).
 */
export const HeartbeatRequestSchema = Type.Object({
  run_id: Type.Integer(),
  worker_id: Type.String(),
  /**
   * The agent turn credential this attempt was claimed with (the poll's
   * `credentials.accessToken`, or its refresh). The server accepts the report
   * only while it names the run's current attempt (`isCurrentAgentTurnAttempt`
   * in the server): after a requeue, a stalled attempt re-claimed under the
   * same worker id is refused with 409 and must stop the turn. Once a turn
   * has been re-run, a report without it is refused too, and an attempt whose
   * heartbeats never carry it is not re-run when its worker dies.
   */
  turn_credential: Type.Optional(
    Type.String({ minLength: 1, maxLength: 65_536 })
  ),
  /** Durable checkpoint written before the first prompt in a new ACP session. */
  agent_session: Type.Optional(
    Type.Object({
      protocol: Type.Literal("acp"),
      agent_kind: Type.Union([
        Type.Literal("claude-code"),
        Type.Literal("codex"),
        Type.Literal("opencode"),
      ]),
      session_id: Type.String({ minLength: 1, maxLength: 512 }),
    })
  ),
  progress: Type.Optional(
    Type.Object({
      items_collected_so_far: Type.Optional(Type.Integer()),
    })
  ),
  /**
   * The next span of assistant text an `agent_turn` has produced, so a client
   * watching the conversation sees the answer arrive instead of a blank screen
   * for the length of the turn.
   *
   * It rides the heartbeat rather than a route of its own because the turn
   * already beats on an interval for exactly this reason — to say it is still
   * alive — and a delta is that same statement carrying its evidence. The
   * connector `/stream` route is not the vehicle: that one ingests connector
   * EVENTS into an org's memory, which a chat delta is not.
   *
   * `text` is INCREMENTAL, and that is a contract with the renderers, not a
   * preference: every consumer of a `thread_response` delta APPENDS it
   * (`ApiResponseRenderer` → the SPA's `textOut += content`). A cumulative
   * snapshot sent down the same path renders as the reply repeated back to
   * itself, so the worker sends increments.
   *
   * A dropped batch cannot leave a hole, because the worker only retires text
   * the server has ACKNOWLEDGED (`turn_delta_ack`): an unacknowledged batch is
   * re-sent on the next beat under the SAME sequence, and the server's
   * sequence fence makes the duplicate a no-op. The turn's terminal `finalText`
   * remains the authoritative repair for anything lost below that (a delta row
   * claimed on a pod that does not hold the client's socket).
   *
   * Routing is deliberately absent. The server reads where to deliver from the
   * run's own row, never from this body — a worker may be compromised, and the
   * same rule already governs `/worker/response`.
   */
  turn_delta: Type.Optional(
    Type.Object({
      text: Type.String({ maxLength: TURN_DELTA_MAX_CHARS }),
      /**
       * Monotonic per turn, and STABLE across a retry of the same batch. The
       * server keeps the highest it has published and refuses anything at or
       * below it, so a retried or reordered heartbeat can neither duplicate a
       * span of the visible reply nor walk it backwards.
       */
      sequence: Type.Integer({ minimum: 0 }),
    })
  ),
  /**
   * Tool calls this `agent_turn` finished since the last beat, oldest first.
   *
   * Rides the same beat as `turn_delta` rather than a route of its own, for
   * the same reason: the turn already reports on this interval, and where the
   * traces are delivered is read from the run's own row, never from this body.
   */
  turn_tool_events: Type.Optional(
    Type.Array(TurnToolEventSchema, { maxItems: TURN_TOOL_EVENT_QUEUE_MAX })
  ),
});

/**
 * Request the gateway delegate a native device operation on behalf of a
 * running connector action. Scoped to the parent run's live claim.
 */
export const ExecuteConnectorOperationRequestSchema = Type.Object(
  {
    parent_run_id: Type.Integer({ minimum: 1 }),
    worker_id: Type.String({ minLength: 1 }),
    request: ConnectorOperationRequestSchema,
  },
  { additionalProperties: false }
);
export type ExecuteConnectorOperationRequest = Static<
  typeof ExecuteConnectorOperationRequestSchema
>;

/**
 * Request the gateway dispatch a chrome connector action on behalf of a
 * running sync. Scoped to the parent run's org.
 */
export const DispatchChromeActionRequestSchema = Type.Object({
  parent_run_id: Type.Integer(),
  worker_id: Type.String(),
  action_key: Type.String(),
  action_input: Type.Record(Type.String(), Type.Unknown()),
});

/** Gateway → worker result of a dispatched chrome action. */
export const DispatchChromeActionResponseSchema = Type.Object({
  status: Type.Union([
    Type.Literal("completed"),
    Type.Literal("failed"),
    Type.Literal("timeout"),
  ]),
  output: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  error_message: Type.Optional(Type.String()),
  /** The `error_code` the step's own `/complete-action` reported, relayed as is. */
  error_code: Type.Optional(Type.Unsafe<ToolErrorCode>(Type.String())),
});

export type RunType = Static<typeof RunTypeSchema>;
export type WorkerExitReason = Static<typeof WorkerExitReasonSchema>;
export type WorkerExitDiagnostics = Static<typeof WorkerExitDiagnosticsSchema>;
export type OAuthCredentials = Static<typeof OAuthCredentialsSchema>;
export type PollRequest = Static<typeof PollRequestSchema>;
export type PollResponse = Static<typeof PollResponseSchema>;
export type AutomationExecutionConfig = Static<
  typeof AutomationExecutionConfigSchema
>;
export type AutomationPollMeta = Static<typeof AutomationPollMetaSchema>;
export type AutomationPollEvent = Static<typeof AutomationPollEventSchema>;
export type AutomationPollContext = Static<typeof AutomationPollContextSchema>;
export type AutomationPollPayload = Static<typeof AutomationPollPayloadSchema>;
export type CompleteAutomationRequest = Static<
  typeof CompleteAutomationRequestSchema
>;
export type CompleteAutomationResponse = Static<
  typeof CompleteAutomationResponseSchema
>;
export type AgentTurnPollPayload = Static<typeof AgentTurnPollPayloadSchema>;
export type CompleteAgentTurnRequest = Static<
  typeof CompleteAgentTurnRequestSchema
>;
export type CompleteAgentTurnResponse = Static<
  typeof CompleteAgentTurnResponseSchema
>;
export type ActivatePageRequest = Static<typeof ActivatePageRequestSchema>;
export type ActivatePageResponse = Static<typeof ActivatePageResponseSchema>;
export type ContentItem = Static<typeof ContentItemSchema>;
export type StreamBatch = Static<typeof StreamBatchSchema>;
export type CompleteRequest = Static<typeof CompleteRequestSchema>;
export type CompleteActionRequest = Static<typeof CompleteActionRequestSchema>;
export type EmbedEvent = Static<typeof EmbedEventSchema>;
export type EmbeddingEntry = Static<typeof EmbeddingEntrySchema>;
export type CompleteEmbeddingsRequest = Static<
  typeof CompleteEmbeddingsRequestSchema
>;
export type CompleteAuthRequest = Static<typeof CompleteAuthRequestSchema>;
export type EmitAuthArtifactRequest = Static<
  typeof EmitAuthArtifactRequestSchema
>;
export type PollAuthSignalRequest = Static<typeof PollAuthSignalRequestSchema>;
export type PollAuthSignalResponse = Static<
  typeof PollAuthSignalResponseSchema
>;
export type HeartbeatRequest = Static<typeof HeartbeatRequestSchema>;
export type HeartbeatResponse = Static<typeof HeartbeatResponseSchema>;
export type AgentTurnToolEvent = Static<typeof TurnToolEventSchema>;
/**
 * The heartbeat's reply, and the only channel the gateway has back into a run
 * it has already handed to a worker. A claimed run belongs to whichever fleet
 * worker holds its lease, and the gateway cannot address that process — so
 * anything it needs to tell a turn in flight rides the beat the worker is
 * already making.
 *
 * `continue` is optional because a worker older than this schema answers with a
 * body that has no such field; absent means "keep going", so the flag only ever
 * has to be sent to stop something.
 *
 * `continue: false` means stop: a human cancelled the run while this worker
 * still owned it, so the worker ends the turn instead of finishing an answer
 * nobody will read. A lost lease is not a signal here — it is the 409 the
 * heartbeat has always answered.
 *
 * `steer` carries the messages that arrived for this conversation while the
 * turn was running and are meant for the model now rather than for the next
 * turn — pi's steering. Pending native runs are offered repeatedly, in order.
 * Only completion with native transcript receipts retires those inputs.
 *
 * `turn_delta_ack` is the honest answer to "did that batch land". The worker
 * does not retire the text it sent until the sequence comes back acknowledged,
 * so a publish that failed, was fenced out by a lost lease, or never reached
 * the database is re-sent rather than silently dropped.
 *
 * `published: false` is a real outcome, not an error: a turn whose sequence was
 * already passed acknowledges without publishing, and the worker retires the
 * batch — there is nothing more it can do about it. Only the ABSENCE of an ack
 * keeps the text queued.
 *
 * `turn_tool_ack` is the same honesty for the tool traces that rode the beat:
 * `received` names how many of the sent traces the server durably stored. The
 * worker retires only that prefix and re-sends the rest. A liveness-only beat
 * carries no ack and acknowledges nothing; only its absence keeps evidence
 * queued.
 */
export const HeartbeatResponseSchema = Type.Object({
  continue: Type.Optional(Type.Boolean()),
  /** Why the gateway asked the worker to stop. Only set when `continue` is false. */
  stop_reason: Type.Optional(Type.Literal("cancelled")),
  steer: Type.Optional(
    Type.Array(
      Type.Object({
        run_id: Type.Integer({ minimum: 1 }),
        message_id: Type.String(),
        text: Type.String(),
        /**
         * This message's own transient context, delivered on the guest's
         * transient-context channel exactly as the turn's own
         * `turn.ephemeral_context` is — see that field for why it never rides
         * `text`.
         *
         * Carried per steered message rather than per turn because it IS
         * per-message: the API attaches a live workspace-attention digest that
         * differs between two messages sent seconds apart, and an automation
         * attaches its own instructions. Dropping it here would silently lose
         * a caller's `ephemeralContext`, so the offer policy would have to
         * refuse to steer any message carrying one — which is the same data
         * loss, moved earlier.
         */
        ephemeral_context: Type.Optional(Type.String({ maxLength: 2_048 })),
      }),
      { maxItems: AGENT_TURN_INPUT_MAX }
    )
  ),
  turn_delta_ack: Type.Optional(
    Type.Object({
      sequence: Type.Integer({ minimum: 0 }),
      published: Type.Boolean(),
    })
  ),
  turn_tool_ack: Type.Optional(
    Type.Object({
      received: Type.Integer({ minimum: 0 }),
    })
  ),
});
export type DispatchChromeActionRequest = Static<
  typeof DispatchChromeActionRequestSchema
>;
export type DispatchChromeActionResponse = Static<
  typeof DispatchChromeActionResponseSchema
>;
