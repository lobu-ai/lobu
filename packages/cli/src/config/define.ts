/**
 * Declarative authoring API. Each `define*` returns a branded plain object that
 * doubles as a typed handle (e.g. an {@link EntityType} can be passed to
 * {@link defineRelationshipType}, an {@link Agent} to {@link defineAutomation}).
 *
 * These are pure data producers with no side effects — `lobu apply` imports the
 * entrypoint, reads the {@link Project} default export, and maps it to the
 * server's desired state. Executable handlers (connector `sync`/`execute`,
 * Automation reactions) live in their own modules; these objects only declare
 * config and references.
 */

import type {
  AutomationEventTrigger,
  AutomationScheduleTrigger,
  AutomationScriptContext,
  AutomationWorkspaceEventTrigger,
  CollectionPresentation,
  ConnectorClass,
  ConnectorRuntime,
  Dimension,
  EventSet,
  Measure,
  ReactionClient,
  ReactionContext,
  Segment,
} from "@lobu/connector-sdk";
import type { AgentSettingsPatch } from "@lobu/core/contracts/agent-settings";
import type { AutomationExecutionConfig } from "@lobu/core/contracts/tools/manage-automations";
import type { ManageEntitySchemaArgs } from "@lobu/core/contracts/tools/manage-entity-schema";
import {
  Kind,
  OptionalKind,
  type StringOptions,
  type TOptional,
  type TSchema,
  type TString,
  Type,
} from "@sinclair/typebox";
import type { NavigationConfig } from "@lobu/core/contracts/tools/navigation";
import type { SecretRef } from "./secret.js";

/** A connector referenced by its key, or by the class produced by `defineConnector`. */
export type ConnectorRef = string | ConnectorClass;

// ---------------------------------------------------------------------------
// Memory schema
// ---------------------------------------------------------------------------

/**
 * Makes an entity type **derived**: its rows are a read-only SQL view over other
 * relations (events, other entities) instead of inserted/validated rows.
 *
 * Presence is the discriminant: an entity type with `backing` is derived; without
 * it, it is **stored** (the default — a curated entity like a Company or a
 * hand-named Trip). There is no separate `mode` field — "derived" just means
 * "has a view". Read a derived type's rows by running its SQL through `query_sql`.
 * NOTE: with the declared metric layer (see {@link Measure}), measures/dimensions
 * are DECLARED, not inferred on read — a derived type is in the metric catalog
 * only if it declares them.
 */
export interface EntityBacking {
  /** ANSI SELECT over other relations (events, entities, …). */
  sql: string;
  /**
   * Optional connection slug. When set, `sql` runs LIVE against that connection's
   * single external database (read-only, no copy) instead of Lobu's internal
   * store — see {@link defineConnection}. Omitted ⇒ the view runs over internal
   * events/entities (the default). Single-database only: `sql` may reference only
   * tables that exist in the bound connection's database.
   */
  connection?: string;
  /**
   * Column of `sql` that durably and uniquely identifies a row, written as the
   * type's `x-lobu-record-key`. Declaring it makes records addressable by a
   * string `entity_id` (get, record links) instead of a read-only view. Two
   * commitments: the bound connector must support verbatim exact match, and the
   * key cannot change while any link to the type exists. Omitted ⇒ apply leaves
   * an existing key alone, even under prune.
   */
  recordKey?: string;
}

// ---------------------------------------------------------------------------
// Entity-bound metrics — the contract types live in `@lobu/connector-sdk`
// (shared by CLI authoring, connector federation, and server compile/validate;
// the config module may not import `@lobu/core` — see config-isolation.test.ts).
// Re-exported here so configs can import them alongside `defineEntityType`.
// ---------------------------------------------------------------------------
export type {
  Dimension,
  EventSet,
  FactMatchRule,
  Measure,
  MetricReadMode,
  MetricTier,
  Segment,
} from "@lobu/connector-sdk";

/**
 * An event kind (semantic type) declared on an entity type — its metadata
 * contract and optional render template. Mirrors the server's stored
 * `entity_types.event_kinds` shape and a connector feed's `eventKinds`.
 */
export interface EntityEventKind {
  /** Publish this $member kind as a send-only notification inbox. Omitted means closed. */
  inbox?: { accept_from: "authenticated_workspaces"; recipients: "admins" };
  /** Human description of the kind. */
  description?: string;
  /** JSON Schema for the event's metadata. Also the source of the default render template. */
  metadataSchema?: Record<string, unknown>;
  /**
   * Optional authored render template (render-DSL root node). When omitted,
   * events of this kind render a default field card built from `metadataSchema`.
   * It renders the event card only; build an interactive dashboard as a
   * React view (`defineView`) attached with `{ event: "<kind>" }`.
   */
  jsonTemplate?: Record<string, unknown>;
  /**
   * Presentation-neutral user interactions declared by this kind. A template
   * references a key as `@name`; activating it appends the configured event.
   */
  interactions?: Record<string, { emits: string }>;
}

/**
 * The row handed to a write rule, one per row in the write.
 *
 * `patch` is the fully MERGED value set, not a delta — every key of the object
 * is present on every write, most of them carrying unchanged values. Use
 * {@link EntityWriteRow.changed}, which compares values, rather than inspecting
 * `patch` for a key.
 */
export interface EntityWriteRow<Fields = Record<string, unknown>> {
  /** The row as committed, read under its write lock. `{}` for a create. */
  committed: Partial<Fields> & Record<string, unknown>;
  /** The EFFECTIVE merged values — post approval-hold, so held fields are gone. */
  patch: Partial<Fields> & Record<string, unknown>;
  /** `{ ...committed, ...patch }`, i.e. the row as it would commit. */
  next: Partial<Fields> & Record<string, unknown>;
  /**
   * Deletes use the existing row-shaped contract: they arrive as
   * `op: "update"` with `$deleted` changing.
   */
  op: "create" | "update";
  /**
   * True when `field`'s value differs between {@link committed} and
   * {@link next}. Compared structurally, with `undefined` and `null` treated as
   * the same absence.
   *
   * This is a value comparison rather than a presence check because `patch` is
   * the merged value set: every field of the object arrives on every write, so
   * "is this key present" would be true for writes that never touched it.
   */
  changed: (field: string) => boolean;
  /** Reject the write. Terminal: nothing after it in the rule runs. */
  deny: (reason: string) => never;
  /**
   * Hold the write for human approval. The whole write is held, never part of
   * it — `fields` names what triggered the review, for the approver to read.
   * May be called more than once per row: the field sets are unioned and the
   * reasons joined, so every call's fields are recorded. A later `deny` wins.
   */
  escalate: (fields: string | string[], reason: string) => void;
}

/**
 * The shape a write-rule module's default export must satisfy. Used to
 * type-check the `<Rule>` generic on {@link rulesFromFile}.
 */
export type EntityWriteRule<Fields = Record<string, unknown>> = (
  row: EntityWriteRow<Fields>
) => void | Promise<void>;

/**
 * A local write-rule source file, compiled server-side at apply time and run at
 * the entity write seam. Carries only the path as plain data — the module is
 * NOT imported at config-eval time. Its imports are merged in at apply time, as
 * for {@link ReactionSource}.
 */
export interface EntityRulesSource {
  readonly kind: "entityRulesSource";
  /** Path to the rule module, relative to the config file. */
  path: string;
}

/**
 * Reference a local write-rule file to compile + ship at apply time.
 *
 * ```ts
 * import type invoiceRules from "./rules/invoice.ts";
 * rules: rulesFromFile<typeof invoiceRules>("./rules/invoice.ts"),
 * ```
 *
 * A rule may only NARROW what is allowed — `deny` and `escalate`, no `allow`.
 * It runs at the physical writer, so it binds every caller equally: an agent,
 * the API and a connector sync all reach the same seam.
 */
export function rulesFromFile<
  _Rule extends EntityWriteRule<never> = EntityWriteRule<never>,
>(path: string): EntityRulesSource {
  return { kind: "entityRulesSource", path };
}

/**
 * An entity type's display fields — `name`, `description`, `icon` (an emoji or
 * icon name) and `color` (for UI display) — typed by the `manage_entity_schema`
 * contract they are sent on unchanged. A declared value is applied; an omitted
 * one is left as it is on the server.
 */
export interface EntityType
  extends Pick<
    ManageEntitySchemaArgs,
    "name" | "description" | "icon" | "color"
  > {
  readonly kind: "entityType";
  /** Stable slug — diff key. */
  key: string;
  /** Required property names for the entity's metadata. Omit when the properties
   * use `field()`/TypeBox — the required list is then derived from which fields
   * are not marked `optional`. An explicit list always wins. */
  required?: string[];
  /**
   * JSON Schema properties for the entity's metadata. Author with the `field()`
   * shorthand (or bare TypeBox `Type.*` schemas) for labels, table-column
   * placement, and per-field optionality; raw JSON Schema objects stay valid.
   */
  properties?: Record<string, unknown>;
  /** Collection presets, table defaults and a read-only facet query. */
  collection?: CollectionPresentation;
  /**
   * Event kinds (semantic types) valid for events linked to this entity type,
   * keyed by semantic_type. Declares each kind's metadata contract + optional
   * render template; applied declaratively so event types are git-audited like
   * the rest of the schema (mirrors a connector feed's `eventKinds`).
   */
  eventKinds?: Record<string, EntityEventKind>;
  /**
   * Write rules for this type, referenced with {@link rulesFromFile}. Compiled
   * server-side on apply and enforced at the entity write seam, so an illegal
   * state is rejected regardless of which caller proposed it.
   */
  rules?: EntityRulesSource;
  /**
   * Entity-resolution policy (the `x-lobu-resolution` metadata_schema key the
   * server reads to decide whether duplicate entities sharing a normalized
   * identity auto-link or queue human review). Declared here so the policy is
   * git-audited like the rest of the schema; `lobu apply` folds it into the
   * type's metadata_schema. A rule's `fields` are metadata keys or identity
   * namespaces (e.g. `email`), `normalizer` is `email` | `phone` | `exact`, and
   * `onMatch` is `auto_link` | `review`. A type without an explicit policy
   * has no matching rules. Association preserves each record and its ID.
   */
  resolutionPolicy?: {
    rules: Array<{
      fields: string[];
      normalizer: "email" | "phone" | "exact";
      onMatch: "auto_link" | "review";
    }>;
  };
  metadata?: Record<string, unknown>;
  /**
   * Present only for DERIVED types — a read-only SQL view (`{ sql }`). Omitted ⇒
   * the type is stored (the default; rows are inserted/validated). Presence is
   * the only discriminant; there is no separate `mode` field.
   */
  backing?: EntityBacking;
  /**
   * How events resolve to this entity, at named grains (the join key). The
   * compiler lowers `eventSets` + `measures` into backing SQL.
   */
  eventSets?: Record<string, EventSet>;
  /**
   * Governed aggregations. DECLARED — there is no on-read inference; an entity is
   * in the metric catalog only if it declares `measures`.
   */
  measures?: Record<string, Measure>;
  /** Governed group-bys. */
  dimensions?: Record<string, Dimension>;
  /** Reusable named population filters. */
  segments?: Record<string, Segment>;
}

/**
 * Entity property shorthand — a JSON Schema field with Lobu's display metadata
 * attached. Emits a TypeBox schema, so it composes with `Type.*` and
 * `Type.Object({...})` and survives `JSON.stringify` as a plain JSON Schema
 * object.
 *
 * The common case is a string column shown in the admin table — just the label:
 *
 * ```ts
 * properties: {
 *   name: field("Name"),                                     // string column
 *   stage: field("Stage", { enum: ["signal", "trial", "customer"] }),
 *   seats: field(Type.Integer(), "Seats"),                   // non-string column
 *   x_handle: field("X", { column: false }),                 // labeled, not a column
 *   email: field("Email", { optional: true }),               // optional (derived required)
 *   notes: Type.String(),                                    // bare TypeBox stays valid
 * }
 * ```
 *
 * `opts` are TypeBox string-schema options plus `column` (show as a table
 * column; default true) and `optional` (wrap in `Type.Optional`, which marks
 * the field optional in the entity's derived `required` array).
 */
export function field(
  label: string,
  opts: FieldOptions & { optional: true }
): TOptional<TString>;
export function field(
  label: string,
  opts?: FieldOptions & { optional?: false }
): TString;
export function field(
  label: string,
  opts: FieldOptions
): TString | TOptional<TString>;
/** Any TypeBox schema as a labeled table column — `field(Type.Integer(), "Seats")`. */
export function field<T extends TSchema>(schema: T, label: string): T;
export function field(
  labelOrSchema: string | TSchema,
  labelOrOpts?: string | FieldOptions
): TSchema {
  if (typeof labelOrSchema === "string") {
    const label = labelOrSchema;
    const opts = (labelOrOpts ?? {}) as FieldOptions;
    const { column, optional, ...schemaOpts } = opts;
    const base = Type.String({
      "x-table-label": label,
      ...(column !== false ? { "x-table-column": true } : {}),
      ...schemaOpts,
    });
    return optional ? Type.Optional(base) : base;
  }
  return {
    ...labelOrSchema,
    "x-table-label": String(labelOrOpts),
    "x-table-column": true,
  } as TSchema;
}

export interface FieldOptions extends StringOptions {
  /** Show this field as a column in the admin table. Default true. */
  column?: boolean;
  /** Make the field optional. Default false. Emits `Type.Optional(...)`. */
  optional?: boolean;
}

function isTypeBoxSchema(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { [Kind]?: unknown })[Kind] !== undefined
  );
}

function isOptionalSchema(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { [OptionalKind]?: unknown })[OptionalKind] !== undefined
  );
}

/**
 * Derive the entity's `required` list from its property schemas when the author
 * uses `field()`/TypeBox and supplies no explicit list: every field not wrapped
 * in `Type.Optional` is required. An explicit `required` always wins, and raw
 * JSON-Schema properties (no TypeBox types) keep today's all-optional default.
 */
function deriveRequired(
  required: string[] | undefined,
  properties: Record<string, unknown> | undefined
): string[] | undefined {
  if (required || !properties) return required;
  const usesTypeBox = Object.values(properties).some(isTypeBoxSchema);
  if (!usesTypeBox) return undefined;
  const derived = Object.entries(properties)
    .filter(([, schema]) => !isOptionalSchema(schema))
    .map(([key]) => key);
  return derived.length > 0 ? derived : undefined;
}

/**
 * Config files are evaluated without typechecking, so a wrongly-typed or empty
 * field would flow through `lobu validate` as valid and only surface (or not)
 * at apply time. Refuse it where the declaration is built, with the field name.
 */
function assertEntityTypeShape(config: unknown): void {
  const c = config as Record<string, unknown> | null;
  const key = c?.key;
  if (typeof key !== "string" || key.trim() === "") {
    throw new Error(
      `defineEntityType: 'key' must be a non-empty string (got ${JSON.stringify(key)}).`
    );
  }
  for (const field of ["name", "description"] as const) {
    const value = c?.[field];
    if (value !== undefined && typeof value !== "string") {
      throw new Error(
        `Entity type '${key}': '${field}' must be a string (got ${typeof value}).`
      );
    }
  }
  const required = c?.required;
  if (
    required !== undefined &&
    (!Array.isArray(required) || required.some((r) => typeof r !== "string"))
  ) {
    throw new Error(
      `Entity type '${key}': 'required' must be an array of property names (got ${Array.isArray(required) ? "a non-string entry" : typeof required}).`
    );
  }
}

export function defineEntityType(config: Omit<EntityType, "kind">): EntityType {
  assertEntityTypeShape(config);
  const { required, properties, ...rest } = config;
  // View templates were retired with the server tool: a stale config must fail
  // loudly here, not silently drop the declaration or die later on a removed
  // tool call.
  if ((rest as { viewTemplate?: unknown }).viewTemplate !== undefined) {
    const key =
      typeof (rest as { key?: unknown }).key === "string"
        ? (rest as { key: string }).key
        : "unknown";
    throw new Error(
      `Entity type '${key}' declares 'viewTemplate', which was retired and removed: delete 'viewTemplate' from lobu.config.ts (detail pages fall back to the schema default).`
    );
  }
  const resolvedRequired = deriveRequired(required, properties);
  return {
    ...rest,
    kind: "entityType",
    ...(properties !== undefined
      ? { properties: stripSymbols(properties) }
      : {}),
    ...(resolvedRequired ? { required: resolvedRequired } : {}),
  };
}

/** Deep JSON round-trip drops TypeBox symbol keys (`Kind`, `Optional`), so the
 * stored properties stay pure JSON Schema and the apply diff against the remote
 * metadata_schema never churns on invisible symbol keys. */
function stripSymbols(value: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}

export interface RelationshipType {
  purpose?: "identity";
  readonly kind: "relationshipType";
  key: string;
  name?: string;
  description?: string;
  /** Allowed source/target entity types (handle or slug). */
  rules?: Array<{ source: EntityType | string; target: EntityType | string }>;
  metadata?: Record<string, unknown>;
}

export function defineRelationshipType(
  config: Omit<RelationshipType, "kind">
): RelationshipType {
  return { ...config, kind: "relationshipType" };
}

// ---------------------------------------------------------------------------
// Connections & auth profiles (code declares wiring; the UI performs OAuth)
// ---------------------------------------------------------------------------

export type AuthProfileKind =
  | "env"
  | "oauth_app"
  | "oauth_account"
  | "browser_session";

export interface AuthProfile {
  readonly kind: "authProfile";
  /** Stable slug — diff key. */
  slug: string;
  connector: ConnectorRef;
  authKind: AuthProfileKind;
  name?: string;
  /**
   * Credential references. Values are `secret(...)` refs (or literal `$VAR`
   * strings). Only meaningful for `env` / `oauth_app`; the OAuth grant for
   * `oauth_account` / `browser_session` is performed at runtime in the UI.
   */
  credentials?: Record<string, string | SecretRef>;
}

export function defineAuthProfile(
  config: Omit<AuthProfile, "kind">
): AuthProfile {
  return { ...config, kind: "authProfile" };
}

export interface ConnectionFeed {
  /** Feed key from the connector definition. */
  feed: string;
  name?: string;
  /**
   * Sync cadence, with three distinct states:
   *   - a cron string — this config owns the cadence and sets it
   *   - `null`        — this config owns the cadence and clears it (manual-only)
   *   - omitted       — this config does NOT manage the cadence; apply leaves
   *                     whatever the feed already has, including a cron set in
   *                     the UI
   * Omitting used to collapse to `null`, so every apply silently wiped crons it
   * had never been told about.
   */
  schedule?: string | null;
  /**
   * Feed instance settings. Declaring this key REPLACES the remote config, so a
   * key you remove disappears; omitting it means this config does not manage
   * the settings and apply leaves the feed's stored config alone.
   */
  config?: Record<string, unknown>;
}

/**
 * Marks a connection as MANAGED by a cloud lender org. The OAuth grant lives
 * in the cloud: a user authorizes through `connections.connectManaged` (consent
 * against the managed app → a connection owned by them, without joining the
 * lender), and the local instance
 * fetches a fresh access token for its own user's connection at runtime via
 * `POST /oauth/connection-token`, authenticating with the instance's cloud PAT
 * (`LOBU_CLOUD_PAT`). The managed client secret + refresh token never leave the
 * cloud.
 *
 * The cloud origin is fixed by the instance's `LOBU_CLOUD_URL` — a connection
 * CANNOT supply a URL, so a malicious config can never redirect where the cloud
 * PAT is sent.
 */
export interface ManagedBy {
  /** The cloud lender org the managed connector lives under. */
  org: string;
  /**
   * Stable slug of the exact caller-owned cloud connection grant, as returned
   * by `connections.connectManaged`; optional only so older single-grant configs continue
   * to work without silently choosing among multiple accounts.
   */
  connectionSlug?: string;
}

export interface Connection {
  readonly kind: "connection";
  /** Stable slug — diff key. */
  slug: string;
  connector: ConnectorRef;
  name?: string;
  /** Runtime/account auth profile (handle or slug). */
  authProfile?: AuthProfile | string;
  /** OAuth-app auth profile (handle or slug). */
  appAuthProfile?: AuthProfile | string;
  /**
   * Connection settings — same rule as a feed's `config`: declaring this key
   * REPLACES the remote config, omitting it leaves the connection's stored
   * settings (including anything set in the UI) alone.
   */
  config?: Record<string, unknown>;
  /**
   * Where this connection's credential lives:
   *   - `byo`: this is a chat connection whose credential is supplied here in
   *     `config` (e.g. `{ botToken: secret("SLACK_BOT_TOKEN") }`). Required
   *     for declarative BYO chat; omit for ordinary data connections. BYO chat
   *     does not support auth profiles, device pinning, or declarative feeds.
   *   - `hosted`: the **hosted Lobu bot** — no `config` needed. `lobu run`
   *     prints a `/lobu link <code>` you redeem by DMing the bot (or in a
   *     channel), which binds an agent by creating a message Automation. Only
   *     valid for slack/telegram. Hosted declarations do not support auth
   *     profiles, device pinning, or declarative feeds.
   *   - `managed`: an OAuth grant owned by a cloud (public) org; see
   *     {@link ManagedBy}. Set via `managedBy`, not usually by hand.
   */
  credentialMode?: "byo" | "hosted" | "managed";
  /**
   * Hosted chat only (`credentialMode: "hosted"`): which surfaces a
   * `/lobu link` code may bind — a DM with the bot, or a channel. Defaults to
   * `["dm"]`. Ignored for `byo`/`managed` connections.
   */
  surfaces?: Array<"dm" | "channel">;
  /**
   * Hosted chat only: short-lived claim-code TTL in minutes (capped by the
   * hosted API). Defaults to 15. Ignored for `byo`/`managed` connections.
   */
  codeTtlMinutes?: number;
  /**
   * Mark this connection as managed by a cloud (public) org — the grant lives
   * in the cloud and the local instance fetches its token at runtime. See
   * {@link ManagedBy}.
   */
  managedBy?: ManagedBy;
  /** UUID pinning syncs/actions to a specific device worker. */
  deviceWorkerId?: string;
  feeds?: ConnectionFeed[];
}

export function defineConnection(config: Omit<Connection, "kind">): Connection {
  return { ...config, kind: "connection" };
}

/**
 * The shape a connector module's default export must satisfy: a class extending
 * {@link ConnectorRuntime} (`export default class Foo extends ConnectorRuntime
 * {…}`). Used to type-check the `<Connector>` generic on
 * {@link connectorFromFile} against the referenced module.
 */
// The connector's checkpoint type param appears in both variance positions
// (`sync(ctx: SyncContext<C, F>)` reads `ctx.checkpoint: C` and hands `C` to
// `ctx.commit`), so `any` is the only instantiation that accepts every
// concrete subclass; `unknown`/`never` reject real connectors typed
// `ConnectorRuntime<MyCheckpoint, MyConfig>`. Only the constructor shape is
// load-bearing here, never the type params.
export type ConnectorClassExport = new (
  ...args: never[]
) => ConnectorRuntime<any, any>;

/**
 * A local connector source file to compile and ship at `lobu apply`. Built with
 * {@link connectorFromFile} and listed in {@link Project.connectors}. This is
 * explicit — only listed connectors are compiled and uploaded; there is no
 * `./connectors` directory auto-discovery. Connections reference the connector
 * by key (or its `defineConnector` class), independent of this list.
 */
export interface ConnectorSource {
  readonly kind: "connectorSource";
  /** Path to a `*.connector.ts`, relative to the config file. */
  path: string;
}

/**
 * Reference a local connector source file to compile + ship at apply time.
 *
 * Pass the connector's module type via the generic for go-to-def / rename and a
 * `tsc` error if the module's default export drifts from
 * {@link ConnectorClassExport} (a {@link ConnectorRuntime} subclass):
 *
 * ```ts
 * import type StripeCharges from "./stripe-charges.connector.ts";
 * connectorFromFile<typeof StripeCharges>("./stripe-charges.connector.ts"),
 * ```
 *
 * The `import type` is erased at compile time (zero runtime cost; jiti drops it),
 * so the connector module is never imported during config eval.
 */
export function connectorFromFile<
  _Connector extends ConnectorClassExport = ConnectorClassExport,
>(path: string): ConnectorSource {
  return { kind: "connectorSource", path };
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

export interface ViewSource {
  readonly kind: "viewSource";
  /** Path to a view module (`views/<type>/<key>.tsx`), relative to the config file. */
  path: string;
}

/**
 * Reference a Lobu view module to bundle + ship at apply time.
 *
 * The module declares itself with `export const view = defineView({ key,
 * attach, params, actions })` from `@lobu/views` plus a default-export
 * component (hooks inside, no document access); the `attach` line in the
 * file says where it appears, the folder is only a convention. `lobu apply`
 * bundles the module where the project's node_modules exists (relative files
 * and npm deps resolved) and ships source + bundle + extracted metadata;
 * `lobu run` watches the listed files and re-applies on change. Explicit
 * list, no directory auto-discovery — mirroring `connectorFromFile`.
 */
export function viewFromFile(path: string): ViewSource {
  return { kind: "viewSource", path };
}

// ---------------------------------------------------------------------------
// Automations
// ---------------------------------------------------------------------------

/**
 * The shape an Automation reaction module's default export must satisfy:
 * `export default async (ctx, client, params?) => …`. Used to type-check the
 * `<Handler>` generic on {@link reactionFromFile} against the referenced module.
 */
export type ReactionHandler = (
  ctx: ReactionContext,
  client: ReactionClient,
  params?: Record<string, unknown>
) => Promise<unknown>;

/** Optional preparation export in an Automation reaction module. */
export type PreparationHandler = (
  ctx: AutomationScriptContext,
  client: ReactionClient
) => Promise<Record<string, Record<string, unknown>[]>>;

/**
 * A local lifecycle module: optional `prepare` before the native agent and/or
 * a default completion reaction, both run in the shared sandbox. Built with {@link reactionFromFile} and set on
 * {@link Automation.reaction}. Like {@link ConnectorSource}, this carries only the
 * path as plain data — the handler module is NOT imported at config-eval time;
 * `lobu apply` merges in the project files and installed packages it imports,
 * and the server compiles the result.
 */
export interface ReactionSource {
  readonly kind: "reactionSource";
  /** Path to a `*.reaction.ts`, relative to the config file. */
  path: string;
}

/**
 * Reference a local lifecycle module to compile + ship at apply time.
 * A preparation-only module needs no generic: `reactionFromFile("./prepare.ts")`.
 * Its `prepare` export returns named arrays of records, saved per run and read
 * by the agent through `knowledge.read({ automation_id, run_id }).sources`.
 *
 * Pass the handler's module type via the generic for go-to-def / rename and a
 * `tsc` error if the module's default export drifts from {@link ReactionHandler}:
 *
 * ```ts
 * import type triage from "./inbound-triage.reaction.ts";
 * reaction: reactionFromFile<typeof triage>("./inbound-triage.reaction.ts"),
 * ```
 *
 * The `import type` is erased at compile time (zero runtime cost; jiti drops it),
 * so the handler module is never imported during config eval.
 */
export function reactionFromFile<
  _Handler extends (...args: never[]) => Promise<unknown> = ReactionHandler,
>(path: string): ReactionSource {
  return { kind: "reactionSource", path };
}

export interface AutomationEntityOutput {
  /** Stored entity type (a config handle or slug). */
  entity: EntityType | string;
  /**
   * One to four fields forming one exact composite identity tuple, scoped to
   * this Automation, output name, and entity type. Every row must contain every
   * field as a non-blank string (max 256 UTF-8 bytes), safe integer, or boolean.
   * Field order is significant; use durable source IDs rather than editable
   * labels.
   */
  key: string[];
  /** Optional fields used to build a readable entity name. Defaults to key. */
  name?: string[];
}

export interface AutomationEventOutput {
  /** Semantic type assigned to every standard event draft in this output. */
  event: string;
  /**
   * Optional one to four metadata fields forming one exact composite identity
   * tuple, scoped to the semantic type (not the Automation, so a migration can
   * seed rows the Automation later adopts). Every draft must contain every
   * field in `metadata` as a non-blank string, safe integer, or boolean.
   * Field order is significant. When set, each run supersedes the current
   * event carrying the same key values. Omit for append-only per-item logs.
   */
  key?: string[];
}

export type AutomationOutput = AutomationEntityOutput | AutomationEventOutput;

/**
 * Declarative event trigger. The persisted API contract uses an integer
 * `connection_id`; config may instead name a stable project connection handle
 * or slug, which `lobu apply` resolves after creating/updating connections.
 */
export type AutomationEventTriggerConfig = Omit<
  AutomationEventTrigger,
  "connection_id"
> & {
  connection_id?: number;
  connection?: Connection | string;
};

export type AutomationTriggerConfig =
  | AutomationEventTriggerConfig
  | AutomationWorkspaceEventTrigger
  | AutomationScheduleTrigger;

export interface Automation {
  readonly kind: "automation";
  /** Stable slug — diff key. */
  slug: string;
  /** Managed agent identity. Omit for device-only or external analysis. */
  agent?: Agent | string | null;
  /** Canonical execution options. Omit to preserve; null clears. Cannot overlap the model helper. */
  executionConfig?: AutomationExecutionConfig | null;
  name?: string;
  description?: string;
  /**
   * Connector events, declared event outputs from other Automations, and/or a
   * cadence that activate this Automation. Omit for manual-only execution.
   */
  triggers?: AutomationTriggerConfig[];
  /**
   * The task this Automation performs, in plain text — *what to do when it fires*,
   * as distinct from the reusable know-how in {@link Automation.skills}.
   *
   * Delivered to the agent verbatim, with no template expansion; the window's
   * data arrives separately in the knowledge-read payload. Skills are NOT
   * concatenated into it — they ship as files the agent reads on demand — so a
   * prompt saying "draft the brief using deal-brief" works without pasting the
   * skill body here.
   */
  prompt?: string;
  /**
   * Ordered skill names from the workspace skill library (`lobu skills list`).
   * On save the server freezes each named skill's current body onto the
   * Automation's version, so a run gets the text as it stood at apply time; an
   * unknown name fails the apply. Editing the library later does not reach an
   * existing Automation until the next `lobu apply`; re-applying is the
   * explicit upgrade action for a declarative project.
   *
   * Supply {@link Automation.prompt}, `skills`, a {@link Automation.reaction}
   * script. Any one is required for schedule triggers, event
   * triggers with execution `"window"`, and Automations with no triggers
   * (manual runs); an event trigger with execution `"turn"` may omit all
   * instruction sources, since the incoming event is the content and a built-in
   * default applies.
   */
  skills?: string[];
  /**
   * Named top-level arrays the Automation persists after each completed window.
   * Entity output schemas live on their entity types; event outputs use Lobu's
   * standard event draft. Event triggers on an Automation with outputs must use
   * execution `"window"`; conversational `"turn"` triggers belong in a
   * separate Automation. Omit for a run-result-only or reaction-only Automation.
   */
  outputs?: Record<string, AutomationOutput> | null;
  /**
   * Named SQL data sources. Value is either a query string or
   * `{ query, context? }` — `context: true` marks a context-only source
   * (included in the Automation payload's `sources` field but not the window's
   * event set).
   */
  sources?: Record<string, string | { query: string; context?: boolean }>;
  minCooldownSeconds?: number;
  tags?: string[];
  /** LLM guidance for the Automation's downstream reaction agent. */
  reactionsGuidance?: string;
  /** Agent runtime override for firings. */
  agentKind?: string;
  /**
   * UUID pinning this Automation's runs to a specific device worker. Only
   * meaningful together with `agentKind` — the pinned device's local CLI
   * (selected by `agentKind`) executes the run.
   */
  deviceWorkerId?: string;
  /**
   * Model override for managed or device execution. Omit to preserve a stored
   * override; null removes it so execution uses the agent/provider defaults.
   */
  model?: string | null;
  /**
   * A sibling TypeScript module, built with {@link reactionFromFile}. Export
   * `prepare` to save named sources before analysis and/or a default handler
   * for completion. Without prompt, skills, input schema or declared outputs,
   * the module runs as code without a model. The path stays under the config
   * directory so it can be typechecked and bundled portably.
   *
   * Omit to preserve a previously installed reaction. Set explicitly to `null`
   * to remove it after the remaining definition has its required instructions.
   */
  reaction?: ReactionSource | null;
}

export function defineAutomation(config: Omit<Automation, "kind">): Automation {
  return { ...config, kind: "automation" };
}

/**
 * Connector event trigger shorthand — *when this happens*. Produces the
 * canonical authoring form, which `lobu apply` normalizes exactly like the raw
 * literal so downstream defaults and connector event-catalog validation stay
 * unchanged.
 *
 * Connector key and event type are separate arguments because connector keys
 * may themselves contain dots (`google.gmail`); a single dotted string would
 * be ambiguous. Pass an array of event types to listen to several on one
 * trigger.
 *
 * ```ts
 * defineAutomation({
 *   slug: "triage",
 *   agent: ops,
 *   triggers: [
 *     on("slack", "message.created", {
 *       connection: supportChannel,          // optional connection handle/slug
 *       match: { channel_id: "#support" },   // optional exact-match filters
 *     }),
 *     every("0 9 * * 1", { timezone: "Europe/Istanbul" }),
 *   ],
 *   prompt: "Triage the incoming request…",
 * })
 * ```
 */
export function on(
  connectorKey: string,
  eventType: string | string[],
  opts?: Omit<
    AutomationEventTriggerConfig,
    "kind" | "source" | "connector_key" | "event_types"
  >
): AutomationEventTriggerConfig {
  return {
    ...opts,
    kind: "event",
    source: "connector",
    connector_key: connectorKey,
    event_types: Array.isArray(eventType)
      ? Array.from(new Set(eventType))
      : [eventType],
  };
}

/**
 * Schedule trigger shorthand — *on a cadence*. Produces the canonical schedule
 * trigger object; downstream cron and timezone validation remains unchanged.
 *
 * ```ts
 * every("0 9 * * 1", { timezone: "Europe/Istanbul" })
 * ```
 */
export function every(
  cron: string,
  opts?: Omit<AutomationScheduleTrigger, "kind" | "cron">
): AutomationScheduleTrigger {
  return { ...opts, kind: "schedule", cron };
}

/**
 * Context source shorthand — reference data handed to the agent for reasoning,
 * never linked into the window's event set. Emits the canonical
 * `{ query, context: true }` source object, so a projected `id` is not
 * interpreted as an `events.id`.
 *
 * ```ts
 * sources: {
 *   recent_events: "SELECT … FROM events …",   // event content (bare string)
 *   candidates: context("SELECT id, … FROM entities …"),  // reference data
 * }
 * ```
 */
export function context(query: string): { query: string; context: true } {
  return { query, context: true };
}

// ---------------------------------------------------------------------------
// Agents
// ---------------------------------------------------------------------------

/**
 * Model suffix for a provider with no resolved concrete model. Kept in lockstep
 * with the server's `UNRESOLVED_MODEL_SUFFIX` (a `<slug>/__unresolved__` ref is
 * a restriction sentinel: it keeps the agent gated, never routes, never emits
 * `<slug>/auto`). Duplicated here rather than imported so the CLI never depends
 * on the server package.
 */
export const UNRESOLVED_MODEL_SUFFIX = "__unresolved__";

export interface ProviderConfig {
  /**
   * Provider slug (`openai`, `chatgpt`, an org inference-provider slug, …).
   * REQUIRED — a provider entry with no id is meaningless (it would map to a
   * `/__unresolved__` ref the server rejects).
   */
  id: string;
  /**
   * Concrete model id for this provider (`gpt-5`, or a provider-native id that
   * may itself contain slashes). OPTIONAL: some providers have no catalog
   * default (e.g. ChatGPT) and `lobu init --provider <id>` omits it; a provider
   * with no model maps to the `<slug>/__unresolved__` restriction sentinel in
   * the agent's ordered `models` list (the operator picks a concrete model
   * later). Never emits `<slug>/auto`.
   */
  model?: string;
  key?: string | SecretRef;
}

/** Modalities an org inference provider may declare a capability block for. */
export type InferenceModality = "text" | "image" | "stt" | "tts";

/**
 * Per-modality upstream override for an {@link OrgProvider}. Omit a modality
 * entirely to keep the provider's static (built-in) semantics for it. All fields
 * are optional; the server validates them (base_url must be https:// with no
 * userinfo/query/fragment, models_endpoint a relative path).
 */
export interface InferenceCapabilityBlock {
  /** Full base URL of the OpenAI-compatible endpoint (https:// only). */
  base_url?: string;
  /** Default model id for this modality. */
  model?: string;
  /** Relative path (`/models`) for model discovery. */
  models_endpoint?: string;
}

/**
 * An ORG-owned inference provider, declared at the PROJECT level
 * (`defineConfig({ providers: [...] })`) — NOT under an agent. `lobu apply`
 * reconciles these against the org's `/inference-providers` API: creates a
 * missing provider, updates changed per-modality capability blocks, and rotates
 * the API key when the config declares one (the key can't be read back, so the
 * rotate is idempotent — it is re-pushed on every apply).
 */
export interface OrgProvider {
  /** Stable slug identifying the provider within the org (create/update key). */
  slug: string;
  /** Provider kind, e.g. `openai` — how the gateway talks to the upstream. */
  kind: string;
  /** API key: a `secret(...)` ref or literal `$VAR` string resolved at apply time. */
  key: string | SecretRef;
  /** Optional human-readable display name. */
  displayName?: string;
  /** Optional per-modality upstream overrides. Omit ⇒ static semantics. */
  capabilities?: Partial<Record<InferenceModality, InferenceCapabilityBlock>>;
}

export interface NetworkConfig {
  /** Domains the worker may reach (exact or `.wildcard`). */
  allowed?: string[];
  /** Domains explicitly blocked (takes precedence over `allowed`). */
  denied?: string[];
}

export interface Agent {
  readonly kind: "agent";
  id: string;
  name?: string;
  description?: string;
  /** Canonical settings. Omitted keys stay unmanaged; supplied settings replace their stored value. */
  settings?: AgentSettingsPatch;
  /**
   * Agent directory holding `SOUL.md` / `IDENTITY.md` / `USER.md`. Relative to
   * the config file; defaults to `./agents/<id>`.
   */
  dir?: string;
  /**
   * Skills declared for this agent — built inline with {@link defineSkill} or
   * loaded from a `SKILL.md` with {@link skillFromFile}. `lobu apply` writes
   * each into the workspace skill library, applied to this agent; agents that
   * declare the same name must declare the same body. Apply never archives a
   * library skill: dropping one here only stops applying it to this agent.
   */
  skills?: Skill[];
  providers?: ProviderConfig[];
  network?: NetworkConfig;
  /** Nix packages provisioned into the worker environment. */
  nixPackages?: string[];
  /**
   * Up to three conversation starters, shown on an empty web chat and as
   * Slack assistant thread-start prompts. `message` is sent as the user.
   */
  starters?: Array<{ title: string; message: string }>;
  // NOTE: the memory schema (entity/relationship types) and connections —
  // including chat connections (slack/telegram, `credentialMode: "byo" |
  // "hosted"`) — are declared at the PROJECT level (`defineConfig({ entities,
  // relationships, connections })`), matching the apply model. Agent binding
  // for a chat connection is an Automation with a channel trigger, not an
  // agent-scoped field here.
}

export function defineAgent(config: Omit<Agent, "kind">): Agent {
  if ("tools" in config) {
    throw new Error(
      `Agent '${config.id}' declares removed 'tools' settings. Delete this block; action permissions are managed in Settings → Policies.`
    );
  }
  return { ...config, kind: "agent" };
}

// ---------------------------------------------------------------------------
// Skills
// ---------------------------------------------------------------------------

/**
 * A skill an agent can use — an instruction block (`content`). Skills are
 * referenced explicitly from {@link Agent.skills}; there is no directory
 * auto-discovery.
 *
 * Build one of two ways, both producing this same object:
 *   - {@link defineSkill} — inline: `content` is a string, the rest is JSON.
 *   - {@link skillFromFile} — from a `SKILL.md` file (a directory containing
 *     one, or a `.md` path). The loader reads it at `lobu apply` and fills the
 *     fields from its frontmatter + body. `path` is mutually exclusive with the
 *     inline fields.
 *
 * Skills are instruction text only. Packages belong on the agent
 * ({@link Agent.nixPackages}) or on a connector's `agentTooling` — a skill
 * declares none.
 */
export interface Skill {
  readonly kind: "skill";
  /**
   * Skill name — the reference and dedup key. Required for inline skills. For
   * {@link skillFromFile}, derived from the file's frontmatter `name` (or its
   * folder name) when omitted.
   */
  name?: string;
  description?: string;
  /** The skill body (markdown instructions shown to the agent). */
  content?: string;
  /**
   * Load body + frontmatter from a `SKILL.md`, relative to the config file. Set
   * by {@link skillFromFile}; resolved by the loader. Mutually exclusive with
   * the inline fields above.
   */
  path?: string;
}

/** Declare a skill inline — `content` is the body, the rest is JSON frontmatter. */
export function defineSkill(
  config: Omit<Skill, "kind" | "path"> & { name: string }
): Skill {
  return { ...config, kind: "skill" };
}

/**
 * Reference a skill stored as a `SKILL.md` file. `path` is a directory holding
 * `SKILL.md` (or a `.md` file directly), relative to the config file. The
 * loader reads it at apply time; pass `name` to override the frontmatter name.
 */
export function skillFromFile(path: string, opts?: { name?: string }): Skill {
  return { kind: "skill", path, ...(opts?.name ? { name: opts.name } : {}) };
}

// ---------------------------------------------------------------------------
// Project (default export of lobu.config.ts)
// ---------------------------------------------------------------------------

// ── Policies ───────────────────────────────────────────────────────────────

/** What happens to a matching call, as the Policies page names it: Auto, Ask first, Check, Log or Block. */
export type PolicyMode = "auto" | "ask" | "check" | "log" | "block";

/**
 * Compares the value at `field`, a JSON pointer into the call's input (`""`
 * is the whole input). A missing field makes every op but `exists` false.
 * `in` / `not_in` take a non-empty list, `ends_with` / `not_ends_with` a
 * non-empty string, and `exists` no value; a value is at most 4 KB of JSON.
 * `has_word` takes a list of words and holds when the text contains one of
 * them as a whole word, ignoring capitals.
 *
 * On an action that names a page element, `/$target/label`, `/$target/role`
 * and `/$target/url` read what Lobu stored about that element. One it doesn't
 * know makes a rule that asks or blocks apply, and a rule that allows not.
 */
export type PolicyFieldCondition =
  | { field: string; op: "exists" }
  | { field: string; op: "in" | "not_in"; value: unknown[] }
  | { field: string; op: "has_word"; value: string[] }
  | { field: string; op: "ends_with" | "not_ends_with"; value: string }
  | { field: string; op: "eq" | "neq" | "contains"; value: unknown };

/** Runs the shared secret or PII detector on the value at `field`. */
export interface PolicyScanCondition {
  scan: "secrets" | "pii";
  field: string;
}

/**
 * Asks the workspace classifier `classify` whether the text at `field` is one
 * of `is` (distinct labels). Without `model`, the workspace default model is
 * pinned when the rule is first stored.
 */
export interface PolicyClassifyCondition {
  classify: string;
  field: string;
  is: string[];
  model?: string;
}

/**
 * A condition on the call's input, the same ones the Policies page writes,
 * for example `{ field: "/to", op: "ends_with", value: "@acme.com" }` or
 * `{ scan: "secrets", field: "/body" }`. A rule holds 1 to 8 conditions, at
 * most 2 of them classify, and all must hold.
 */
export type PolicyCondition =
  | PolicyFieldCondition
  | PolicyScanCondition
  | PolicyClassifyCondition;

/**
 * A permission rule's code condition: a policy file whose default export gets
 * the call's facts FLAT, `{ connector, operation, connection_id, input, caller,
 * person, conversation, now }`, and returns true or false. This differs from a
 * custom policy file ({@link CustomPolicy}), whose default export gets
 * `{ call, config }` and returns a limit or null. A throw, a timeout or any
 * other return counts as unknown, so a restricting rule applies, and the
 * refusal names the error. At most one per rule, on `kind: "rule"` only.
 *
 * ```ts
 * // policies/after-lookup.ts
 * export default ({ conversation }) => !!conversation &&
 *   (conversation.truncated || conversation.operations.includes("crm::lookup"));
 *
 * // lobu.config.ts
 * { key: "no-send-after-lookup", kind: "rule", connector: "gmail", operation: "send",
 *   mode: "block", when: [{ code: policyFromFile("./policies/after-lookup.ts") }] }
 * ```
 *
 * `conversation` is `{ id, operations, truncated }` inside a Lobu-managed agent
 * turn and null otherwise; `operations` lists the `connector::action` keys
 * admitted in it so far (at most 128, then `truncated`).
 */
export interface PolicyCodeCondition {
  code: PolicySource;
}

interface PolicyEntryBase {
  /**
   * The entry's identity, unique in the project. `lobu apply` updates the
   * policy with this key in place and prunes this project's keyed policies no
   * longer declared; policies created in the Policies page are never touched.
   * With a project `id`, it is stored as `<id>/<key>`, 128 characters in all.
   */
  key: string;
}

/**
 * An action a usage limit or custom policy covers, as `connector::action`, on
 * every connection or on the one whose slug `connection` names. `lobu apply`
 * resolves the slug to the workspace connection's id, and stops before writing
 * anything when no connection has that slug.
 */
export interface PolicyTarget {
  operation: string;
  connection?: string;
}

/** A usage limit: at most `maxCalls` matching calls per window. */
export interface UsageLimitPolicy extends PolicyEntryBase {
  kind: "usage_limit";
  /** Actions that share this limit. */
  targets: PolicyTarget[];
  /** With `countBy`, the number of different values; with a gap, 1. */
  maxCalls: number;
  /**
   * A calendar period in a timezone (default UTC), a fixed window of 60s to a
   * year, or `{ kind: "gap", seconds }` (1s to a day): at least that long
   * between calls, which needs `maxCalls: 1`.
   */
  window:
    | { calendar: "day" | "week" | "month"; timezone?: string }
    | { seconds: number }
    | { kind: "gap"; seconds: number };
  /**
   * One shared counter (default), one per connection, or one per verified
   * person (the chat sender, an Automation's creator, or whoever is signed in).
   */
  per?: "pooled" | "connection" | "person";
  /**
   * Count each different value at this JSON pointer into the call's input once
   * per window: a value already seen is free, a new one costs a call, and a
   * call without one is not counted. Not with a gap.
   */
  countBy?: { field: string };
  /** Refuse calls over the limit (default), or let them run and record them. */
  onExceed?: "block" | "log";
  /** Keep the list of counted calls for review. Default false. */
  keepCallHistory?: boolean;
}

/**
 * A local custom policy file, shipped as source at apply time and compiled by
 * the server. Carries only the path; the module is NOT imported at config-eval
 * time. Mirrors {@link EntityRulesSource}.
 */
export interface PolicySource {
  readonly kind: "policySource";
  /** Path to the policy module, relative to the config file. */
  path: string;
}

/**
 * Reference a local custom policy file to ship at apply time.
 *
 * ```ts
 * // policies/bulk-exports.ts
 * export const description = "Count only bulk exports";
 * export const configSchema = { type: "object", required: ["max"],
 *   properties: { max: { type: "integer", minimum: 1, maximum: 10000 } } };
 * export default ({ call, config }) => call.input.mode === "bulk"
 *   ? { key: "bulk", max: config.max, window: { calendar: "day", timezone: "UTC" } }
 *   : null;
 *
 * // lobu.config.ts
 * source: policyFromFile("./policies/bulk-exports.ts"),
 * ```
 *
 * The file runs in Lobu's isolate with no SDK and 50 ms per call. It returns at
 * most one `{ key, max, window, once? }` for the call, or `null` to leave it
 * uncounted; anything else is an error, which refuses the call under Block.
 * `window` has a usage limit's shape, `{ calendar, timezone? }` or
 * `{ seconds }`; a file cannot return a minimum gap.
 * With `once`, each different value counts once per window (`once: null`
 * leaves the call uncounted).
 */
export function policyFromFile(path: string): PolicySource {
  return { kind: "policySource", path };
}

/**
 * A custom policy file attached to actions: the file decides, call by call,
 * which counter a call charges. Its default export gets `{ call, config }`
 * (unlike a rule's code condition, which gets the facts flat) and returns a
 * limit or null. `call` is `{ connector, operation, connection_id, input,
 * caller: { kind, id }, person, conversation, now }`; `person` is the verified
 * person's user id, or null when the call has none; `conversation` is as in
 * {@link PolicyCodeCondition}.
 */
export interface CustomPolicy extends PolicyEntryBase {
  kind: "custom";
  /** Actions the file sees. */
  targets: PolicyTarget[];
  /** The policy module, referenced with {@link policyFromFile}. At most 16 KB. */
  source: PolicySource;
  /** Passed to the file as `config`; checked against its exported `configSchema`. */
  config?: Record<string, unknown>;
  /** Refuse calls over the file's limit, or when it fails (default), or let them run and record them. */
  onExceed?: "block" | "log";
  /** Keep the list of counted calls for review. Default false. */
  keepCallHistory?: boolean;
}

/** A permission rule, with the fields of the Policies page rule editor. */
export interface PermissionRulePolicy extends PolicyEntryBase {
  kind: "rule";
  /**
   * Who it binds: every caller (default), every agent (including the
   * Automations they own), or apps connected through sign-in. A rule for
   * agents or apps can only ask, check, log or block.
   */
  appliesTo?: "everyone" | "agents" | "apps";
  /** A connector key; omit with `category` alone to cover every connector. */
  connector?: string;
  /** One action of `connector` (or `connector::action`). */
  operation?: string;
  /** Every action of a kind, instead of one `operation`. */
  category?: "read" | "write" | "destructive";
  mode: PolicyMode;
  /** Shown to whoever the rule holds or blocks. */
  note?: string;
  /** Applies only where at least this audience sees the result. */
  audience?: "workspace" | "external";
  /** 1 to 8 conditions that must all hold; at most one is a {@link PolicyCodeCondition}. */
  when?: Array<PolicyCondition | PolicyCodeCondition>;
}

/** A rule on agent messages, replies or tool calls. */
export interface MessageRulePolicy extends PolicyEntryBase {
  kind: "message_rule";
  hook: "message_in" | "reply_out" | "tool_call";
  mode: "log" | "block";
  /** `tool_call` only: tool name patterns (`github__*`). */
  tools?: string[];
  note?: string;
  when?: PolicyCondition[];
}

/** A permission on changing record or relationship types. */
export interface SchemaRulePolicy extends PolicyEntryBase {
  kind: "schema_rule";
  action:
    | "create_type"
    | "update_type"
    | "delete_type"
    | "create_relationship_type"
    | "update_relationship_type"
    | "delete_relationship_type";
  mode: "auto" | "ask" | "block";
}

export type PolicyEntry =
  | UsageLimitPolicy
  | CustomPolicy
  | PermissionRulePolicy
  | MessageRulePolicy
  | SchemaRulePolicy;

export interface Project {
  readonly kind: "project";
  /**
   * A stable id you choose for this project, unique among the projects that
   * apply to one workspace: 2-64 lowercase letters, digits or `-`, starting
   * and ending with a letter or digit. With an id, `lobu apply` stores each
   * policy key as `<id>/<key>` and plans and prunes only those, so several
   * projects can manage policies in one workspace without deleting each
   * other's. Without one, keys are stored as declared and prune covers every
   * unprefixed key in the workspace, never another project's prefixed keys.
   * Changing the id re-creates this project's policies under the new prefix
   * (prune deletes nothing under the old one).
   */
  id?: string;
  /** Lobu Cloud org slug this project applies to. */
  org?: string;
  /**
   * When true, `lobu apply` deletes definitions (entity/relationship types,
   * Automations, connector definitions) that are absent from this config —
   * INCLUDING ones created via the dashboard/API. Data, connections, auth
   * profiles, and agents are never pruned. Default false.
   */
  prune?: boolean;
  /** Display name used if `lobu apply` offers to provision the org. */
  orgName?: string;
  /** Org description. */
  orgDescription?: string;
  /** Resolved Lobu Cloud org id — `lobu apply` matches against it. */
  organizationId?: string;
  agents: Agent[];
  entities?: EntityType[];
  relationships?: RelationshipType[];
  connections?: Connection[];
  authProfiles?: AuthProfile[];
  automations?: Automation[];
  /**
   * Org-owned inference providers (`[[providers]]`). Reconciled by `lobu apply`
   * against the org's `/inference-providers` API. NOT pruned: a provider absent
   * from the config is reported as drift (deleting an org credential is
   * destructive), never auto-deleted.
   */
  providers?: OrgProvider[];
  /**
   * Local connector source files (`*.connector.ts`) to compile and ship,
   * built with {@link connectorFromFile}. Explicit list, no `./connectors`
   * auto-discovery; only listed connectors are uploaded.
   */
  connectors?: ConnectorSource[];
  /**
   * Local view modules (`views/<type>/<key>.tsx`) to bundle and ship, built
   * with {@link viewFromFile}. Explicit list, no directory auto-discovery;
   * only listed views are uploaded. The module's `defineView` says where it
   * appears; `lobu run` watches the listed files and their import graph.
   */
  views?: ViewSource[];
  /**
   * The workspace sidebar navigation, replacing the stored document on apply.
   * The document is shared with the app's editor and agents, so apply only
   * replaces what this config last applied: if someone changed it since (or
   * it was exported before a later edit), apply blocks until this file adopts
   * that change, and a concurrent edit during apply fails it (409) instead of
   * being overwritten. A freshly exported file applies once as a no-op to
   * record that starting point. Omit to leave it unmanaged; `null` returns
   * the workspace to the automatic default (every workspace view). Targets
   * must resolve when applied, so list the views they name in `views`.
   */
  navigation?: NavigationConfig | null;
  /**
   * Workspace policies, the same ones the Policies page lists, managed by key.
   * Apply upserts each entry by `key` and needs a personal access token with
   * `policies:write`, which a workspace owner or admin creates in Settings →
   * API tokens or with `POST /api/<workspace>/tokens` from a signed-in browser
   * session; then `lobu login --token <pat>`. Policies created
   * in the page are never touched; with `prune: true`, this project's keyed
   * policies no longer declared are deleted (see `id`: another project's keys
   * are never touched). Omit to leave policies unmanaged.
   */
  policies?: PolicyEntry[];
}

export function defineConfig(config: Omit<Project, "kind">): Project {
  return { ...config, kind: "project" };
}
