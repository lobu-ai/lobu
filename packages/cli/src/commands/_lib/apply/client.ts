import type { NavigationConfig } from "@lobu/core/contracts/tools/navigation";
import type { EntityMetrics } from "@lobu/connector-sdk";
import {
  type AgentMetadata,
  type AgentSettings,
  getToolResultFailure,
  isPendingToolApproval,
} from "@lobu/core";
import type { FlatActionInput } from "@lobu/core/contracts/tools/action-input";
import { RECORD_KEY_ANNOTATION } from "@lobu/core/contracts/entity-reference";
import type {
  AuthProfileCreateInput,
  AuthProfileUpdateInput,
  ManageAuthProfilesArgs,
} from "@lobu/core/contracts/tools/manage-auth-profiles";
import type {
  LegacyAutomationExecutionConfig,
  ManageAutomationsArgs,
} from "@lobu/core/contracts/tools/manage-automations";
import type { ManageCatalogArgs } from "@lobu/core/contracts/tools/manage-catalog";
import type {
  ConnectionCreateInput,
  ConnectionsArgs,
  ConnectionUpdateInput,
  InstallConnectorInput,
  UpdateConnectorSourceInput,
} from "@lobu/core/contracts/tools/manage-connections";
import type { ManageEntitySchemaArgs } from "@lobu/core/contracts/tools/manage-entity-schema";
import type {
  FeedCreateInput,
  FeedUpdateInput,
  ManageFeedsArgs,
} from "@lobu/core/contracts/tools/manage-feeds";
import type {
  InferenceCapabilityBlock,
  InferenceModality,
  InferenceProviderCreateInput,
} from "@lobu/core/contracts/tools/manage-inference-providers";
import {
  type SkillInput,
  SKILLS_LIST_MAX_LIMIT,
  type WorkspaceSkill,
} from "@lobu/core/contracts/tools/manage-skills";
import type { ViewSetInput } from "@lobu/core/contracts/tools/manage-views";
import { ApiClient, type HttpMethod } from "../../../internal/api-client.js";
import { resolveApiClient } from "../../../internal/index.js";
import { ApiError } from "../../memory/_lib/errors.js";
import type { DeploymentSummary } from "./deployment.js";
import type { RemotePolicyCollection } from "./policies.js";
import type {
  DesiredAgentMetadata,
  DesiredEntityType,
  DesiredRelationshipType,
} from "./desired-state.js";
import {
  type AutomationSource,
  ENTITY_TYPE_DISPLAY_FIELDS,
  type EntityBacking,
  type EntityTypeDisplayFields,
  isRecord,
  type RelationshipRule,
} from "./shared.js";

// ── Wire types ─────────────────────────────────────────────────────────────

export interface RemoteAgent {
  agentId: string;
  name: string;
  description?: string;
}

export interface RemoteDeployment {
  id: number;
  applyId: string;
  createdAt: string;
  title: string | null;
  status: string | null;
  gitSha: string | null;
  gitDirty: boolean | null;
  manifestHash: string | null;
  rollbackOf: string | null;
  /** Stored snapshot ({version, state, connector_versions}); null on legacy deployments. */
  manifest: {
    version: number;
    state: Record<string, unknown>;
    connector_versions: Record<string, string>;
    /** Attribution baseline (effective remote after apply); absent on legacy. */
    attribution?: {
      entityTypes: unknown[];
      relationshipTypes: unknown[];
      automations: unknown[];
    };
    /** Kind-qualified incarnation identities this config applied. */
    owned?: string[];
    /** Library skills as this config left them; absent before apply managed skills. */
    skills?: unknown[];
  } | null;
  /** Blocking-drift candidates + confirm token, present on `blocked` runs. */
  candidates?: {
    token?: string;
    items?: Array<Record<string, unknown>>;
  } | null;
}

export interface DeploymentPauseState {
  paused: boolean;
  pausedAt?: string;
  applyId?: string | null;
  rollbackOf?: string | null;
  pausedBy?: string | null;
}

export interface RemoteEntityType extends EntityTypeDisplayFields {
  /** Persistent incarnation id (`entity_types.id`) — the `owned` identity for deletes. */
  id?: number;
  slug: string;
  required?: string[];
  properties?: Record<string, unknown>;
  /** Event kinds keyed by semantic_type (mirrors {@link DesiredEntityType.eventKinds}); hoisted from the row's `event_kinds`. */
  eventKinds?: Record<string, unknown>;
  /** Present only for derived types (mirrors {@link DesiredEntityType.backing}). */
  backing?: EntityBacking;
  /** Declared metrics (mirrors {@link DesiredEntityType.metrics}); hoisted from the row's `metrics_config`. */
  metrics?: EntityMetrics;
  /**
   * Top-level `metadata_schema` extension keys not hoisted into dedicated remote
   * fields. This includes `x-lobu-resolution`: apply compares it when config
   * declares a policy and carries it forward untouched when config omits it.
   *
   * `upsertEntityType` REBUILDS `metadata_schema` from the config's flat
   * `properties`/`required` and the server stores what it is sent verbatim, so
   * without carrying these forward every apply would silently erase them. Set
   * only when the stored schema has at least one such key, so a plain type
   * stays `undefined`.
   */
  schemaExtras?: Record<string, unknown>;
  /**
   * Write rules as stored, hoisted from the row's `rules_source`. The compiled
   * artifact is never fetched — it is a build output, so diffing it would churn
   * on a compiler change rather than on a rule change.
   */
  rulesSource?: string | null;
  /**
   * Owning org id. The list endpoint also returns *public* types from OTHER
   * orgs (`o.visibility = 'public'`), so prune must compare this against the
   * target org and never delete a type this org doesn't own.
   */
  organization_id?: string;
}

export interface RemoteRelationshipType {
  purpose?: string | null;
  /** Persistent incarnation id (`entity_relationship_types.id`) — the `owned` identity for deletes. */
  id?: number;
  slug: string;
  name?: string;
  description?: string;
  rules?: RelationshipRule[];
  /** Owning org id — see RemoteEntityType.organization_id (public-type guard). */
  organization_id?: string;
}

interface RemoteOrg {
  id: string;
  slug: string;
  name?: string;
}

/** One org-owned inference provider as returned by `GET /inference-providers`. */
export interface RemoteInferenceProvider {
  id: number;
  slug: string;
  kind: string;
  displayName: string | null;
  capabilities: Record<string, Record<string, string>>;
  hasCustomUpstream: boolean;
  status: string;
  createdAt: string;
}

/** An applied view as `manage_views list` reports it (metadata, never bundles). */
export interface RemoteView {
  key: string;
  name: string;
  content_hash: string;
  attach: Array<Record<string, unknown>>;
  last_writer: string;
  updated_at: string;
}

export type SetViewPayload = ViewSetInput;

export interface RemoteAutomation {
  slug: string;
  name?: string;
  automation_id?: string;
  managed_agent_id?: string | null;
  triggers?: import("@lobu/core/contracts/tools/manage-automations").AutomationTrigger[];
  device_worker_id?: string | null;
  goal_id?: number | null;
  agent_kind?: ManageAutomationsArgs["agent_kind"];
  execution_config?: LegacyAutomationExecutionConfig | null;
  /** Read for the `init --from-org` notice; config has no field for it. */
  delivery_target?: ManageAutomationsArgs["delivery_target"];
  min_cooldown_seconds?: number | null;
  tags?: string[] | null;
  sources?: AutomationSource[] | null;
  // include_details=true → version-bound fields
  description?: string | null;
  prompt?: string | null;
  /**
   * Frozen skill copies on the current version, flagged against the workspace
   * library. NULL/absent on Automations created before the column existed,
   * which the diff treats as "no skills".
   */
  skills?: Array<{
    name: string;
    content: string;
    missing?: boolean;
    outdated?: boolean;
  }> | null;
  outputs?: Record<string, unknown> | null;
  reactions_guidance?: string | null;
  // NB: reaction_script is not included in Automation lists — push always (idempotent).
}

/** Whether apply creates a schema type or updates the existing one. */
type SchemaWriteVerb = "create" | "update";

interface UpsertEntityTypeResult {
  created?: boolean;
  updated?: boolean;
  noop?: boolean;
}

// ── Connectors / auth profiles / connections wire types ────────────────────

export interface RemoteConnectorDefinition {
  /** Persistent incarnation id (`connector_definitions.id`) — the `owned` identity for deletes. */
  id?: number;
  key: string;
  name?: string;
  version?: string;
  options_schema?: Record<string, unknown> | null;
  feeds_schema?: Record<string, unknown> | null;
  auth_schema?: Record<string, unknown> | null;
  installed?: boolean;
  installable?: boolean;
  catalog_origin?: string;
  /** `file://` URI of the bundled source on the server host (catalog entries). */
  source_uri?: string | null;
  /** Non-secret remote MCP transport metadata exposed by the connector catalog. */
  mcp_config?: Record<string, unknown> | null;
  /** Trusted in-memory connector artifact synthesized from a managed Cloud catalog. */
  managed_mcp_source?: string;
}

export interface RemoteAuthProfile {
  id?: number;
  slug: string;
  display_name?: string;
  connector_key: string;
  profile_kind: string;
  status: string;
}

export interface RemoteConnection {
  id: number;
  slug: string;
  connector_key: string;
  display_name?: string;
  status: string;
  auth_profile_slug?: string | null;
  app_auth_profile_slug?: string | null;
  config?: Record<string, unknown> | null;
  device_worker_id?: string | null;
  agent_id?: string | null;
  credential_mode?: "managed" | "byo" | null;
  effective_credential_mode?: "managed" | "byo" | null;
}

export interface RemoteFeed {
  id: number;
  connection_id: number;
  feed_key: string;
  display_name?: string;
  status: string;
  schedule?: string | null;
  config?: Record<string, unknown> | null;
}

/**
 * The mutable fields of a connection update. Every key is optional and a key
 * that is ABSENT is not written — the server leaves that column alone. This is
 * what makes "undeclared means unmanaged" expressible on the wire, so the
 * builders in `diff.ts` construct these payloads a key at a time from the
 * diff's changed-field list rather than listing every field unconditionally.
 */
export interface UpdateConnectionPayload {
  name?: ConnectionUpdateInput["display_name"];
  authProfileSlug?: ConnectionUpdateInput["auth_profile_slug"];
  appAuthProfileSlug?: ConnectionUpdateInput["app_auth_profile_slug"];
  config?: NonNullable<ConnectionUpdateInput["config"]>;
  deviceWorkerId?: ConnectionUpdateInput["device_worker_id"];
}

/** The mutable fields of a feed update — same absent-means-unwritten rule. */
export interface UpdateFeedPayload {
  name?: FeedUpdateInput["display_name"];
  schedule?: FeedUpdateInput["schedule"];
  config?: NonNullable<FeedUpdateInput["config"]>;
}

interface InstallConnectorResult {
  connectorKey: string;
  updated: boolean;
  version?: string;
}

type CliInstallConnectorPayload = {
  connectorId?: InstallConnectorInput["connector_id"];
  sourceCode?: InstallConnectorInput["source_code"];
  sourceUrl?: InstallConnectorInput["source_url"];
  sourceUri?: InstallConnectorInput["source_uri"];
  compiled?: InstallConnectorInput["compiled"];
  compiledCode?: InstallConnectorInput["compiled_code"];
  sourceFiles?: InstallConnectorInput["source_files"];
  dependencies?: InstallConnectorInput["dependencies"];
};

/**
 * Result of ensuring an auth profile exists. For interactive kinds
 * (`oauth_account` / `browser_session`) `connectUrl` carries the URL the
 * operator must open to complete auth; `status` is the state the server
 * reports (`pending_auth` until auth completes).
 */
interface EnsureAuthProfileResult {
  created: boolean;
  updated: boolean;
  status?: string;
  connectUrl?: string;
}

// ── Shape predicates ───────────────────────────────────────────────────────

/**
 * Read the first array-valued key from a response body. Endpoints that may
 * return either a snake_case or camelCase collection key go through this so the
 * `body.snake ?? body.camel ?? []` triple isn't repeated at every call site.
 */
function pickArray<T>(body: Record<string, unknown>, ...keys: string[]): T[] {
  for (const key of keys) {
    const value = body[key];
    if (Array.isArray(value)) return value as T[];
  }
  return [];
}

/**
 * Core JSON Schema keys hoisted to dedicated remote fields. Extension keys stay
 * in {@link RemoteEntityType.schemaExtras} so apply can diff a declared owner or
 * preserve an undeclared/out-of-band value.
 */
const HOISTED_SCHEMA_KEYS: ReadonlySet<string> = new Set([
  "type",
  "properties",
  "required",
]);

/**
 * The server stores entity-type per-field config as a single `metadata_schema`
 * JSON Schema. The diff compares the desired config's flat `properties`/
 * `required` against the remote snapshot, so hoist them out of the returned
 * `metadata_schema` to the row's top level. Mirrors `upsertEntityType`, which
 * folds the flat fields back into `metadata_schema` when writing.
 *
 * Every other top-level key is collected into `schemaExtras`. The diff may own
 * a declared extension such as `x-lobu-resolution`; otherwise upsert carries it
 * forward so rebuilding the core schema cannot erase it silently.
 */
function hoistEntityTypeSchema(
  row: RemoteEntityType & {
    metadata_schema?: unknown;
    event_kinds?: unknown;
    backing_sql?: string | null;
    backing_source?: string | null;
    metrics_config?: unknown;
    rules_source?: string | null;
  }
): RemoteEntityType {
  const schema = row.metadata_schema;
  const out: RemoteEntityType = {
    ...(row.id !== undefined ? { id: row.id } : {}),
    slug: row.slug,
    // Preserve owning org so prune can skip public types from other orgs.
    ...(row.organization_id !== undefined
      ? { organization_id: row.organization_id }
      : {}),
  };
  for (const field of ENTITY_TYPE_DISPLAY_FIELDS) {
    if (row[field] !== undefined) out[field] = row[field];
  }
  if (isRecord(schema)) {
    if (isRecord(schema.properties)) out.properties = schema.properties;
    if (Array.isArray(schema.required)) {
      out.required = schema.required.filter(
        (v): v is string => typeof v === "string"
      );
    }
    const extras: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(schema)) {
      if (HOISTED_SCHEMA_KEYS.has(key)) continue;
      extras[key] = value;
    }
    if (Object.keys(extras).length > 0) out.schemaExtras = extras;
  }
  // A type is derived iff it has view SQL; stored types carry no backing, so it
  // compares equal to the desired side without churn. `backing_source` (a
  // connection slug) is hoisted to `backing.connection` only when set, so an
  // internal-backed view stays `{ sql }` and never churns.
  if (typeof row.backing_sql === "string") {
    out.backing = {
      sql: row.backing_sql,
      ...(typeof row.backing_source === "string" && row.backing_source
        ? { connection: row.backing_source }
        : {}),
    };
  }
  // Hoist metrics_config → `metrics` only when the column holds a non-empty
  // object, so a type with no declared metrics stays `undefined` on both sides
  // and never churns the diff (mirrors `backing`).
  if (
    isRecord(row.metrics_config) &&
    Object.keys(row.metrics_config).length > 0
  ) {
    out.metrics = row.metrics_config as EntityMetrics;
  }
  // Hoist event_kinds only when non-empty, so a type with no declared kinds
  // stays `undefined` on both sides and never churns the diff (mirrors metrics).
  if (isRecord(row.event_kinds) && Object.keys(row.event_kinds).length > 0) {
    out.eventKinds = row.event_kinds as Record<string, unknown>;
  }
  // Hoist rules_source only when non-empty, so a type with no rules stays
  // `undefined` on both sides and never churns (mirrors metrics/eventKinds).
  if (typeof row.rules_source === "string" && row.rules_source.length > 0) {
    out.rulesSource = row.rules_source;
  }
  return out;
}

// ── Client ─────────────────────────────────────────────────────────────────

interface ApplyClientConfig {
  apiBaseUrl: string;
  orgSlug: string;
  /** Null for a public read, which sends no credential. */
  token: string | null;
  /** Sent as `x-lobu-apply-id` on every request so the server can group this run's config-audit events into one deployment. */
  applyId?: string;
  /**
   * The deployment this run is restoring, sent as `x-lobu-rollback-of`. Set by
   * `lobu rollback` only. The server refuses mutating apply-run requests while
   * promotions are paused; rollbacks are exempt, because rolling back FURTHER is
   * the main thing an operator does while paused. A rollback sets the pause
   * BEFORE its first mutation, so without this it would be blocked by its own
   * pause. The server verifies the named deployment is a restorable snapshot in
   * the org rather than trusting the header.
   */
  rollbackOf?: string;
}

/**
 * Typed wrappers for the existing server endpoints `lobu apply` calls.
 *
 * The class is open over an injectable `fetchImpl` so tests can stub the
 * network without monkey-patching globals. Real callers leave `fetchImpl`
 * unset and pick up `globalThis.fetch`.
 */
export class ApplyClient {
  private readonly orgSlug: string;
  private readonly http: ApiClient;
  private readonly agentRevisions = new Map<string, string>();

  constructor(cfg: ApplyClientConfig, fetchImpl: typeof fetch = fetch) {
    this.orgSlug = cfg.orgSlug;
    this.http = new ApiClient(cfg.apiBaseUrl, cfg.token, fetchImpl, {
      ...(cfg.applyId ? { "x-lobu-apply-id": cfg.applyId } : {}),
      ...(cfg.rollbackOf ? { "x-lobu-rollback-of": cfg.rollbackOf } : {}),
    });
  }

  /**
   * Delegates the fetch/parse/non-ok-error pipeline to the shared
   * {@link ApiClient}, then layers on the apply-specific shape:
   *   - the body is coerced to a record (`undefined`→`{}`, non-record→`{value}`)
   *   - a body-level `error` string is treated as a failure even on a 2xx
   *
   * Apply endpoints only ever return the listed `okStatuses` (200/201/204) on
   * success or a 4xx/5xx on failure, so `ApiClient`'s status gate produces the
   * same outcome the local pipeline did. `Content-Type: application/json` is
   * sent on every request (no `Accept`) to mirror the previous wire shape.
   */
  private async request<T>(
    method: HttpMethod,
    path: string,
    body?: unknown,
    okStatuses: number[] = [200, 201, 204],
    headers?: Record<string, string>
  ): Promise<{ status: number; body: T; headers: Headers }> {
    const {
      status,
      body: raw,
      headers: responseHeaders,
    } = await this.http.requestWithStatus<unknown>(method, path, body, {
      okStatuses,
      sendAccept: false,
      alwaysJsonContentType: true,
      headers,
    });

    let parsed: Record<string, unknown>;
    if (raw === undefined) {
      parsed = {};
    } else if (isRecord(raw)) {
      parsed = raw;
    } else {
      parsed = { value: raw };
    }

    if (isPendingToolApproval(parsed)) {
      const run = parsed.run_id != null ? ` (run ${parsed.run_id})` : "";
      throw new ApiError(
        `Configuration change requires approval${run}. This apply is incomplete; approve the pending change before retrying.`,
        status,
        "approval_pending"
      );
    }
    const failure = getToolResultFailure(`${method} ${path}`, parsed);
    if (failure) {
      throw new ApiError(
        `${method} ${path} returned error: ${failure.message}`,
        status
      );
    }

    return { status, body: parsed as T, headers: responseHeaders };
  }

  // ── Organization ──────────────────────────────────────────────────────────

  /**
   * Orgs the authenticated user belongs to, read from the OAuth userinfo
   * endpoint — the same source `lobu org list` uses. Used to check whether the
   * `[memory].org` slug already resolves to one of the operator's orgs. Does
   * not depend on `this.orgSlug`. (`lobu apply` can't create an org headlessly
   * — that needs a logged-in browser session — so there is no `createOrg`.)
   */
  async listOrgs(): Promise<RemoteOrg[]> {
    const { body } = await this.request<{ organizations?: unknown }>(
      "GET",
      `/oauth/userinfo`
    );
    const orgs = Array.isArray(body.organizations) ? body.organizations : [];
    const out: RemoteOrg[] = [];
    for (const entry of orgs) {
      if (!isRecord(entry)) continue;
      const id = typeof entry.id === "string" ? entry.id : "";
      const slug = typeof entry.slug === "string" ? entry.slug : "";
      if (!id || !slug) continue;
      out.push({
        id,
        slug,
        ...(typeof entry.name === "string" ? { name: entry.name } : {}),
      });
    }
    return out;
  }

  // ── Agents ────────────────────────────────────────────────────────────────

  async listAgents(): Promise<RemoteAgent[]> {
    const { body } = await this.request<{ agents?: RemoteAgent[] }>(
      "GET",
      `/api/${this.orgSlug}/agents`
    );
    return body.agents ?? [];
  }

  /**
   * Idempotent create: PR-2 makes `POST /` return 200 with the existing
   * payload when an agent of the same ID already exists in the same org.
   * Cross-org collision still surfaces as 409 with a clear `error.code` —
   * we re-throw verbatim so `lobu apply` can show the operator the link
   * to the org-scoped IDs issue.
   */
  async upsertAgent(agent: DesiredAgentMetadata): Promise<RemoteAgent> {
    const { body } = await this.request<RemoteAgent>(
      "POST",
      // No trailing slash — Hono matches `routes.post('/', ...)` mounted at
      // `/api/:orgSlug/agents` against `/api/dev/agents`, not `/api/dev/agents/`.
      `/api/${this.orgSlug}/agents`,
      agent,
      [200, 201]
    );
    return body;
  }

  async patchAgentMetadata(
    agentId: string,
    updates: Partial<DesiredAgentMetadata>
  ): Promise<void> {
    const revision = this.agentRevisions.get(agentId);
    const { headers } = await this.request(
      "PATCH",
      `/api/${this.orgSlug}/agents/${encodeURIComponent(agentId)}`,
      updates,
      undefined,
      revision ? { "If-Match": revision } : undefined
    );
    const next = headers.get("etag");
    if (next) this.agentRevisions.set(agentId, next);
  }

  async getAgentSettings(
    agentId: string,
    metadata?: RemoteAgent
  ): Promise<AgentSettings | null> {
    try {
      // Apply needs metadata and settings from one revision. Bootstrap callers
      // that only read settings retain the smaller /config response.
      const path = `/api/${this.orgSlug}/agents/${encodeURIComponent(agentId)}`;
      if (metadata) {
        const { body, headers } = await this.request<
          AgentMetadata & { settings: AgentSettings }
        >("GET", path);
        const revision = headers.get("etag");
        if (revision) this.agentRevisions.set(agentId, revision);
        metadata.name = body.name;
        metadata.description = body.description;
        return body.settings;
      }
      const { body, headers } = await this.request<AgentSettings>(
        "GET",
        `${path}/config`
      );
      const revision = headers.get("etag");
      if (revision) this.agentRevisions.set(agentId, revision);
      return body;
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return null;
      throw err;
    }
  }

  async patchAgentSettings(
    agentId: string,
    settings: Partial<AgentSettings>
  ): Promise<void> {
    const revision = this.agentRevisions.get(agentId);
    await this.request(
      "PATCH",
      `/api/${this.orgSlug}/agents/${encodeURIComponent(agentId)}/config`,
      settings,
      undefined,
      revision ? { "If-Match": revision } : undefined
    );
  }

  /**
   * Record this apply run as a deployment (`POST /api/<org>/deployments`).
   * The server dedupes on apply_id, so a retried post is safe. Callers treat
   * failure as a warning — the apply itself already succeeded (or already
   * failed) independently of the audit record.
   */
  async postDeploymentSummary(summary: DeploymentSummary): Promise<void> {
    await this.request("POST", `/api/${this.orgSlug}/deployments`, summary);
  }

  /** Fetch one deployment's record, including its stored manifest snapshot. */
  async getDeployment(applyId: string): Promise<RemoteDeployment | null> {
    try {
      const { body } = await this.request<{ deployment?: RemoteDeployment }>(
        "GET",
        `/api/${this.orgSlug}/deployments/${encodeURIComponent(applyId)}`
      );
      return body.deployment ?? null;
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return null;
      throw err;
    }
  }

  /** Latest `succeeded` deployment — the attribution baseline (null when none). */
  async getLatestDeployment(): Promise<RemoteDeployment | null> {
    try {
      const { body } = await this.request<{ deployment?: RemoteDeployment }>(
        "GET",
        `/api/${this.orgSlug}/deployments/latest`
      );
      return body.deployment ?? null;
    } catch (err) {
      // The route always answers 200 (`{deployment: null}` when there is none),
      // so a 404 means the server predates it — a self-hosted deployment older
      // than this CLI. That is the legacy-manifest case, not a transport
      // failure: resolve to "no baseline" so declared definitions can use the
      // two-way diff while provenance-dependent deletes remain blocked.
      // Every other error still propagates and fails the apply closed.
      if (err instanceof ApiError && err.status === 404) return null;
      throw err;
    }
  }

  /** Promotions-pause state (set by `lobu rollback`). */
  async getDeploymentPause(): Promise<DeploymentPauseState> {
    const { body } = await this.request<DeploymentPauseState>(
      "GET",
      `/api/${this.orgSlug}/deployments/pause`
    );
    return body;
  }

  async setDeploymentPause(params: {
    applyId: string;
    rollbackOf: string;
  }): Promise<void> {
    await this.request("PUT", `/api/${this.orgSlug}/deployments/pause`, {
      apply_id: params.applyId,
      rollback_of: params.rollbackOf,
    });
  }

  async clearDeploymentPause(): Promise<void> {
    await this.request("DELETE", `/api/${this.orgSlug}/deployments/pause`);
  }

  // ── Org inference providers ────────────────────────────────────────────────
  // Org-scoped, mounted UNDER the agents router (`/api/:orgSlug/agents`), so the
  // full path is `/api/<org>/agents/inference-providers…` — verified against
  // `app.route("/api/:orgSlug/agents", agentRoutes)` in packages/server/src/index.ts.

  /** List the org's inference providers (never returns the api key). */
  async listInferenceProviders(): Promise<RemoteInferenceProvider[]> {
    const { body } = await this.request<{
      providers?: RemoteInferenceProvider[];
    }>("GET", `/api/${this.orgSlug}/agents/inference-providers`);
    return body.providers ?? [];
  }

  /** Create an org inference provider. 409 (surfaced as ApiError) on slug conflict. */
  async createInferenceProvider(
    body: InferenceProviderCreateInput
  ): Promise<RemoteInferenceProvider> {
    const { body: res } = await this.request<{
      provider: RemoteInferenceProvider;
    }>("POST", `/api/${this.orgSlug}/agents/inference-providers`, body);
    return res.provider;
  }

  /** Upsert one modality's capability block (`{ base_url?, model?, models_endpoint? }`). */
  async updateInferenceProviderCapabilities(
    slug: string,
    modality: InferenceModality,
    block: InferenceCapabilityBlock
  ): Promise<void> {
    await this.request(
      "PUT",
      `/api/${this.orgSlug}/agents/inference-providers/${encodeURIComponent(slug)}/capabilities/${encodeURIComponent(modality)}`,
      { block }
    );
  }

  /**
   * Rotate an org provider's API key. Idempotent — the current key can't be read
   * back, so apply re-pushes the declared value on every run; a matching value
   * is a harmless no-op server-side, a changed one rotates.
   */
  async rotateInferenceProviderKey(slug: string, value: string): Promise<void> {
    await this.request(
      "PUT",
      `/api/${this.orgSlug}/agents/inference-providers/${encodeURIComponent(slug)}/key`,
      { value }
    );
  }

  /** Soft-delete an org inference provider. */
  async deleteInferenceProvider(slug: string): Promise<void> {
    await this.request(
      "DELETE",
      `/api/${this.orgSlug}/agents/inference-providers/${encodeURIComponent(slug)}`
    );
  }

  // ── Skills ────────────────────────────────────────────────────────────────

  /**
   * The workspace skill library in delivery order, every page. The library is
   * bounded workspace configuration, so callers get it whole rather than a
   * cursor.
   */
  async listSkills(
    opts: { includeArchived?: boolean } = {}
  ): Promise<WorkspaceSkill[]> {
    const skills: WorkspaceSkill[] = [];
    let cursor: string | null = null;
    do {
      const page: {
        body: { items?: WorkspaceSkill[]; next_cursor?: string | null };
      } = await this.request("POST", `/api/${this.orgSlug}/manage_skills`, {
        action: "list",
        limit: SKILLS_LIST_MAX_LIMIT,
        ...(opts.includeArchived ? { include_archived: true } : {}),
        ...(cursor ? { cursor } : {}),
      });
      skills.push(...(page.body.items ?? []));
      cursor = page.body.next_cursor ?? null;
    } while (cursor);
    return skills;
  }

  /** One unarchived library skill by name. */
  async getSkill(name: string): Promise<WorkspaceSkill> {
    const { body } = await this.request<{ skill: WorkspaceSkill }>(
      "POST",
      `/api/${this.orgSlug}/manage_skills`,
      { action: "get", name }
    );
    return body.skill;
  }

  /**
   * Create (no `id`, revision 0) or replace a library skill; 409 when
   * `expectedRevision` is stale or a create's name is taken.
   */
  async putSkill(
    skill: SkillInput,
    target: { id: string; expectedRevision: number } | null
  ): Promise<WorkspaceSkill> {
    const { body } = await this.request<{ skill?: WorkspaceSkill }>(
      "POST",
      `/api/${this.orgSlug}/manage_skills`,
      {
        action: "put",
        skill,
        ...(target
          ? { id: target.id, expected_revision: target.expectedRevision }
          : { expected_revision: 0 }),
      }
    );
    if (!body.skill) {
      throw new Error(
        `manage_skills put returned no skill for "${skill.name}"`
      );
    }
    return body.skill;
  }

  // ── Views ─────────────────────────────────────────────────────────────────

  /** Applied views (metadata only — the list never returns bundles). */
  async listViews(): Promise<RemoteView[]> {
    const { body } = await this.request<{ views?: RemoteView[] }>(
      "POST",
      `/api/${this.orgSlug}/manage_views`,
      { action: "list" }
    );
    return body.views ?? [];
  }

  /**
   * Store a view: source + CLI-bundled browser bundle. The server reads the
   * view's key, attach, params, actions and resources from the source. Returns whether a
   * write happened (same executable artifact is a server-side no-op).
   */
  async setView(
    payload: SetViewPayload
  ): Promise<{ written: boolean; content_hash: string }> {
    const { body } = await this.request<{
      written?: boolean;
      view?: { content_hash?: string };
    }>("POST", `/api/${this.orgSlug}/manage_views`, {
      action: "set",
      ...payload,
    });
    return {
      written: body.written ?? false,
      content_hash: body.view?.content_hash ?? "",
    };
  }

  /**
   * The stored navigation document and its revision. Needs editor access: the
   * raw document is only returned to a caller who could also write it.
   */
  async getNavigation(): Promise<{
    revision: number;
    config: NavigationConfig | null;
  }> {
    const { body } = await this.request<{
      revision?: number;
      config?: NavigationConfig | null;
    }>("POST", `/api/${this.orgSlug}/manage_views`, {
      action: "get_navigation",
    });
    if (body.config === undefined) {
      throw new Error(
        "This login cannot read the workspace navigation document; an owner or admin with admin access manages navigation."
      );
    }
    return { revision: body.revision ?? 0, config: body.config };
  }

  /** Replace the navigation document; 409 when `expectedRevision` is stale. */
  async setNavigation(
    expectedRevision: number,
    config: NavigationConfig | null
  ): Promise<{ revision: number }> {
    const { body } = await this.request<{ revision?: number }>(
      "POST",
      `/api/${this.orgSlug}/manage_views`,
      { action: "set_navigation", expected_revision: expectedRevision, config }
    );
    return { revision: body.revision ?? expectedRevision + 1 };
  }

  // ── Policies ──────────────────────────────────────────────────────────────
  // The workspace policy collections the Policies page edits. Keyed rows (from
  // lobu.config) are written only with a policies:write token.

  /** One policy collection and its revision (`query` selects hook/caller). */
  async getPolicyCollection(query: string): Promise<RemotePolicyCollection> {
    const { body } = await this.request<{
      revision?: string;
      rules?: Record<string, unknown>[];
      invalid?: Record<string, unknown>[];
    }>(
      "GET",
      `/api/${this.orgSlug}/write-permissions/connector-actions${query}`
    );
    return {
      revision: body.revision ?? "",
      rules: body.rules ?? [],
      ...(body.invalid ? { invalid: body.invalid } : {}),
    };
  }

  /**
   * Replace one policy collection; 409 when `body.revision` is stale. A dry
   * run makes every check the write makes and writes nothing.
   */
  async putPolicyCollection(
    query: string,
    body: Record<string, unknown>,
    options: { dryRun?: boolean } = {}
  ): Promise<void> {
    await this.request(
      "PUT",
      `/api/${this.orgSlug}/write-permissions/connector-actions${withDryRun(query, options.dryRun)}`,
      body
    );
  }

  /** The organization's policy floor rows (record and schema rules). */
  async getPolicyFloor(): Promise<Record<string, unknown>[]> {
    const { body } = await this.request<{ agent?: Record<string, unknown>[] }>(
      "GET",
      `/api/${this.orgSlug}/write-permissions`
    );
    return body.agent ?? [];
  }

  /** Upsert a keyed schema rule by its config key. */
  async putSchemaPolicy(
    wire: Record<string, unknown>,
    options: { dryRun?: boolean } = {}
  ): Promise<void> {
    await this.request(
      "PUT",
      `/api/${this.orgSlug}/write-permissions${withDryRun("", options.dryRun)}`,
      { resource_class: "entity_schema", ...wire }
    );
  }

  /** Delete a keyed schema rule. */
  async deleteSchemaPolicy(
    configKey: string,
    options: { dryRun?: boolean } = {}
  ): Promise<void> {
    const query = new URLSearchParams({
      resource_class: "entity_schema",
      config_key: configKey,
    });
    await this.request(
      "DELETE",
      `/api/${this.orgSlug}/write-permissions${withDryRun(`?${query.toString()}`, options.dryRun)}`
    );
  }

  /** Delete an applied view by key (prune-gated removal). */
  async removeView(key: string): Promise<void> {
    await this.request("POST", `/api/${this.orgSlug}/manage_views`, {
      action: "remove",
      key,
    });
  }

  // ── Memory schema ─────────────────────────────────────────────────────────

  async listEntityTypes(): Promise<RemoteEntityType[]> {
    type RawEntityTypeRow = RemoteEntityType & {
      metadata_schema?: unknown;
      event_kinds?: unknown;
      backing_sql?: string | null;
    };
    const { body } = await this.request<{
      entity_types?: RawEntityTypeRow[];
      entityTypes?: RawEntityTypeRow[];
    }>("POST", `/api/${this.orgSlug}/manage_entity_schema`, {
      schema_type: "entity_type",
      action: "list",
    });
    // The server returns the type's fields inside a single `metadata_schema`
    // JSON Schema (+ typed backing_* columns). Surface `properties`/`required`
    // and normalize `backing` at top level so the diff compares them against the
    // desired config (which carries them flat).
    return pickArray<RawEntityTypeRow>(body, "entity_types", "entityTypes").map(
      hoistEntityTypeSchema
    );
  }

  /**
   * The `manage_entity_schema` admin tool exposes separate `create` / `update`
   * actions. The plan already knows which one a row needs, so an `update` row
   * goes straight to `update`: probing with `create` first made every apply of
   * an existing type a failed call on the server. A `create` row that meets a
   * duplicate (`[entity_type_exists]` / `[relationship_type_exists]`, 409) was
   * created concurrently after the plan was read, so it is reconciled as an
   * update. Any other error (e.g. a 422 `[invalid_schema]` validation failure)
   * propagates verbatim — retrying it as an update used to mask the real
   * message behind "Entity type not found" (issue #1177).
   */
  private async upsertSchemaResource(
    verb: SchemaWriteVerb,
    schemaType: "entity_type" | "relationship_type",
    payload: Omit<ManageEntitySchemaArgs, "action" | "schema_type">
  ): Promise<UpsertEntityTypeResult> {
    const url = `/api/${this.orgSlug}/manage_entity_schema`;
    const update = async () => {
      await this.request("POST", url, {
        schema_type: schemaType,
        action: "update",
        ...payload,
      });
      return { updated: true };
    };
    if (verb === "update") return update();
    try {
      await this.request("POST", url, {
        schema_type: schemaType,
        action: "create",
        ...payload,
      });
      return { created: true };
    } catch (err) {
      if (err instanceof ApiError && isDuplicateError(err)) return update();
      throw err;
    }
  }

  async upsertEntityType(
    /** The plan's verb for this row: whether the type exists remotely. */
    verb: SchemaWriteVerb,
    // `metadata` is authoring-only — never sent to the server (see
    // DesiredEntityType); extra properties on the passed value are ignored.
    entity: Omit<DesiredEntityType, "metadata">,
    /**
     * The live type's `metadata_schema` extension keys
     * ({@link RemoteEntityType.schemaExtras}), from the remote snapshot this
     * apply already fetched. Hoisted core keys are stripped before merging; a
     * declared resolution policy overrides its live extension, while every
     * undeclared extension survives the rebuild.
     */
    schemaExtras?: Record<string, unknown>,
    /**
     * The live type's hoisted schema core (`properties`/`required`) when the
     * config does not declare them itself. Required so a type that declares
     * ONLY an extension (e.g. `resolutionPolicy`) does not wipe the server's
     * complete metadata_schema by sending `properties: {}` — the config's
     * declared value wins when present, the remote core round-trips otherwise.
     */
    remoteSchemaCore?: {
      properties?: Record<string, unknown>;
      required?: string[];
    },
    /**
     * Facet names the apply diff flagged for CLEARING (prune removal of
     * out-of-band eventKinds, derived→stored backing revert, metric removal).
     * Facets are declared-only otherwise: an update fired for an unrelated
     * field must never wipe live values the config does not own, and the server
     * clears a facet only when its key is present in the payload.
     */
    clearFacets?: ReadonlySet<string>,
    /**
     * When true (prune off), remote-only property keys the config never
     * declared are merged into the write so an unrelated config update cannot
     * silently erase a UI-added property. When false (prune on), declared
     * properties alone are the full schema.
     */
    preserveRemoteOnlyProperties = true
  ): Promise<UpsertEntityTypeResult> {
    // The server stores per-type fields as a single `metadata_schema` JSON
    // Schema (`{ type, properties, required }`) — it does NOT read top-level
    // `properties`/`required`. Fold them into `metadata_schema` so the schema
    // actually persists (otherwise every apply re-reports a `properties`
    // update because the stored schema stays empty).
    const {
      slug,
      required,
      properties,
      eventKinds,
      backing,
      metrics,
      resolutionPolicy,
      collection,
      recordKey,
      rulesSource,
    } = entity;
    const payload: Record<string, unknown> = { slug };
    // Declared display fields only: an omitted one is never sent, so the
    // server keeps whatever it has (e.g. an icon set in the UI).
    for (const field of ENTITY_TYPE_DISPLAY_FIELDS) {
      if (entity[field] !== undefined) payload[field] = entity[field];
    }
    if (
      properties !== undefined ||
      required !== undefined ||
      resolutionPolicy !== undefined ||
      collection !== undefined ||
      recordKey !== undefined ||
      clearFacets?.has("collection") ||
      clearFacets?.has("properties") ||
      clearFacets?.has("required") ||
      clearFacets?.has("resolutionPolicy")
    ) {
      // Strip config-owned keys from the extras bag so config always wins —
      // spread order alone would let a stale `required` survive, because the
      // config's `required` is only spread when non-empty. (When the config
      // declares neither properties nor required we send no metadata_schema at
      // all — the server then leaves the stored one alone, extras included.)
      const extras: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(schemaExtras ?? {})) {
        if (HOISTED_SCHEMA_KEYS.has(key)) continue;
        if (
          key === "x-lobu-collection" &&
          (collection !== undefined || clearFacets?.has("collection"))
        )
          continue;
        if (key === RECORD_KEY_ANNOTATION && recordKey !== undefined) continue;
        // The resolution policy is config-owned when declared, and removed under
        // prune — either way the declared/cleared value wins over out-of-band.
        if (
          (resolutionPolicy !== undefined ||
            clearFacets?.has("resolutionPolicy")) &&
          key === "x-lobu-resolution"
        )
          continue;
        extras[key] = value;
      }
      // Declared properties/required win. When the config omits them:
      //   - diff flagged a prune removal → send an empty core to clear them;
      //   - otherwise → fall back to the live core so a fired update for an
      //     unrelated field never silently clears the server's schema.
      // When the config declares a partial properties object and prune is off,
      // merge remote-only keys so UI-authored properties survive.
      // A clear only applies when the config omits the facet. A plain diff
      // (`lobu rollback` has no baseline) names a CHANGED properties field
      // "properties", which is not a removal: declared properties always win.
      const pruneClearProperties =
        clearFacets?.has("properties") && properties === undefined;
      const pruneClearRequired = clearFacets?.has("required");
      const effectiveProperties = (() => {
        if (pruneClearProperties) return {};
        if (!properties) return remoteSchemaCore?.properties;
        if (!preserveRemoteOnlyProperties) return properties;
        const remoteOnly = Object.fromEntries(
          Object.entries(remoteSchemaCore?.properties ?? {}).filter(
            ([key]) => !(key in properties)
          )
        );
        return { ...remoteOnly, ...properties };
      })();
      const effectiveRequired = required
        ? required
        : pruneClearRequired
          ? undefined
          : remoteSchemaCore?.required;
      payload.metadata_schema = {
        ...extras,
        ...(resolutionPolicy ?? {}),
        ...(collection !== undefined
          ? { "x-lobu-collection": collection }
          : {}),
        ...(recordKey !== undefined
          ? { [RECORD_KEY_ANNOTATION]: recordKey }
          : {}),
        type: "object",
        properties: effectiveProperties ?? {},
        ...(effectiveRequired && effectiveRequired.length > 0
          ? { required: effectiveRequired }
          : {}),
      };
    }
    // Facets are declared-only, with an explicit clear when the diff flagged
    // them (prune removal / derived-revert / metric removal). Sending `null`
    // unconditionally — the old semantics — wiped out-of-band values whenever
    // ANY field changed; the server clears a facet only when its key is present.
    if (eventKinds !== undefined || clearFacets?.has("eventKinds")) {
      payload.event_kinds = eventKinds ?? null;
    }
    if (backing !== undefined || clearFacets?.has("backing")) {
      payload.backing = backing
        ? {
            sql: backing.sql,
            ...(backing.connection ? { connection: backing.connection } : {}),
          }
        : null;
    }
    if (metrics !== undefined || clearFacets?.has("metrics")) {
      payload.metrics_config = metrics ?? null;
    }
    // RAW source only — the server compiles it and owns `rules_compiled`. The
    // CLI shipping a compiled artifact would pin the sandbox's build settings to
    // whatever version of the CLI happened to run the apply.
    if (rulesSource !== undefined || clearFacets?.has("rules")) {
      payload.rules_source = rulesSource?.sourceCode ?? null;
    }
    return this.upsertSchemaResource(verb, "entity_type", payload);
  }

  async listRelationshipTypes(): Promise<RemoteRelationshipType[]> {
    const { body } = await this.request<{
      relationship_types?: RemoteRelationshipType[];
      relationshipTypes?: RemoteRelationshipType[];
    }>("POST", `/api/${this.orgSlug}/manage_entity_schema`, {
      schema_type: "relationship_type",
      action: "list",
    });
    return pickArray(body, "relationship_types", "relationshipTypes");
  }

  /**
   * Fetch a relationship type's rules (the `list` action omits them, so the
   * apply diff can't otherwise see remote rules and would churn a perpetual
   * "rules changed" update). Maps the server's `*_entity_type_slug` columns to
   * `{ source, target }`; `id` is carried for reconcile (remove_rule by id).
   */
  async listRelationshipTypeRules(
    slug: string
  ): Promise<Array<RelationshipRule & { id: number }>> {
    const { body } = await this.request<{
      rules?: Array<{
        id?: number;
        source_entity_type_slug?: string;
        target_entity_type_slug?: string;
      }>;
    }>("POST", `/api/${this.orgSlug}/manage_entity_schema`, {
      schema_type: "relationship_type",
      action: "list_rules",
      slug,
    });
    return (body.rules ?? [])
      .filter(
        (r) =>
          r.id != null && r.source_entity_type_slug && r.target_entity_type_slug
      )
      .map((r) => ({
        id: r.id as number,
        source: r.source_entity_type_slug as string,
        target: r.target_entity_type_slug as string,
      }));
  }

  async upsertRelationshipType(
    /** The plan's verb for this row: whether the type exists remotely. */
    verb: SchemaWriteVerb,
    // `metadata` is authoring-only — never sent (see DesiredRelationshipType).
    rel: Omit<DesiredRelationshipType, "metadata">
  ): Promise<UpsertEntityTypeResult> {
    const { rules, ...payload } = rel;
    const result = await this.upsertSchemaResource(
      verb,
      "relationship_type",
      payload
    );

    // Reconcile rules to exactly the desired set so config is the source of
    // truth (declarative). Without removing extras, dropping a rule from config
    // would never take effect AND would churn a perpetual "rules changed"
    // update on every apply. add_rule is idempotent; remove_rule takes a id.
    const desired = rules ?? [];
    const ruleKey = (r: RelationshipRule) => `${r.source}	${r.target}`;
    const desiredKeys = new Set(desired.map(ruleKey));
    const remote = await this.listRelationshipTypeRules(rel.slug);
    const remoteKeys = new Set(remote.map(ruleKey));

    for (const rule of desired) {
      if (remoteKeys.has(ruleKey(rule))) continue;
      try {
        await this.request(
          "POST",
          `/api/${this.orgSlug}/manage_entity_schema`,
          {
            schema_type: "relationship_type",
            action: "add_rule",
            slug: rel.slug,
            source_entity_type_slug: rule.source,
            target_entity_type_slug: rule.target,
          }
        );
      } catch (err) {
        if (err instanceof ApiError && isDuplicateError(err)) continue;
        throw err;
      }
    }
    for (const rule of remote) {
      if (desiredKeys.has(ruleKey(rule))) continue;
      await this.request("POST", `/api/${this.orgSlug}/manage_entity_schema`, {
        schema_type: "relationship_type",
        action: "remove_rule",
        slug: rel.slug,
        rule_id: rule.id,
      });
    }
    return result;
  }

  /**
   * Delete an entity type (code-managed prune). The server soft-deletes and
   * REFUSES if instances of the type still exist — the data is exempt from
   * prune, so that surfaces as a clear error rather than cascading.
   */
  async deleteEntityType(slug: string): Promise<void> {
    await this.request("POST", `/api/${this.orgSlug}/manage_entity_schema`, {
      schema_type: "entity_type",
      action: "delete",
      slug,
    });
  }

  /** Delete a relationship type (code-managed prune). */
  async deleteRelationshipType(slug: string): Promise<void> {
    await this.request("POST", `/api/${this.orgSlug}/manage_entity_schema`, {
      schema_type: "relationship_type",
      action: "delete",
      slug,
    });
  }

  // ── Automations ─────────────────────────────────────────────────────────────

  /**
   * Fetch a single Automation's full payload, including the reaction script
   * (not in the list response). Used by `lobu init --from-org` to round-trip
   * reaction scripts back to sibling `.ts` files.
   */
  async getAutomationDetail(automationId: string): Promise<{
    reaction_script?: string | null;
    description?: string | null;
  } | null> {
    try {
      const { body } = await this.request<{
        automation?: {
          reaction_script?: string | null;
          description?: string | null;
        };
      }>(
        "GET",
        `/api/${this.orgSlug}/automations?automation_id=${encodeURIComponent(automationId)}`
      );
      return body.automation ?? null;
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return null;
      throw err;
    }
  }

  async listAutomations(): Promise<RemoteAutomation[]> {
    // `include_details=true` pulls the version-bound fields (prompt,
    // outputs, reactions_guidance) too.
    // Apply diffs against these to detect drift on prompt / sources / etc.
    const { body } = await this.request<{ automations?: RemoteAutomation[] }>(
      "GET",
      `/api/${this.orgSlug}/automations?include_details=true`
    );
    return body.automations ?? [];
  }

  /**
   * Create an Automation owned by `agentId`. Duplicate-slug surfaces as a
   * structured error the caller swallows for idempotency.
   */
  async createAutomation(
    payload: FlatActionInput<
      ManageAutomationsArgs,
      | "slug"
      | "name"
      | "description"
      | "prompt"
      | "skills"
      | "reaction_script"
      | "triggers"
      | "sources"
      | "reactions_guidance"
      | "device_worker_id"
      | "min_cooldown_seconds"
      | "tags"
      | "agent_kind"
      | "execution_config"
      | "outputs",
      "slug" | "prompt"
    > & { agentId: ManageAutomationsArgs["managed_agent_id"] }
  ): Promise<{ automation_id?: string }> {
    const { body } = await this.request<{ automation_id?: string }>(
      "POST",
      `/api/${this.orgSlug}/manage_automations`,
      {
        action: "create",
        slug: payload.slug,
        managed_agent_id: payload.agentId,
        ...(payload.name ? { name: payload.name } : {}),
        ...(payload.description ? { description: payload.description } : {}),
        prompt: payload.prompt,
        ...(payload.skills?.length ? { skills: payload.skills } : {}),
        ...(payload.reaction_script !== undefined
          ? { reaction_script: payload.reaction_script }
          : {}),
        ...(payload.triggers !== undefined
          ? { triggers: payload.triggers }
          : {}),
        ...(payload.sources?.length ? { sources: payload.sources } : {}),
        ...(payload.reactions_guidance !== undefined
          ? { reactions_guidance: payload.reactions_guidance }
          : {}),
        ...(payload.device_worker_id !== undefined
          ? { device_worker_id: payload.device_worker_id }
          : {}),
        ...(payload.min_cooldown_seconds !== undefined
          ? { min_cooldown_seconds: payload.min_cooldown_seconds }
          : {}),
        ...(payload.tags?.length ? { tags: payload.tags } : {}),
        ...(payload.agent_kind !== undefined
          ? { agent_kind: payload.agent_kind }
          : {}),
        ...(payload.execution_config !== undefined
          ? { execution_config: payload.execution_config }
          : {}),
        ...(payload.outputs !== undefined ? { outputs: payload.outputs } : {}),
      }
    );
    return {
      ...(body.automation_id ? { automation_id: body.automation_id } : {}),
    };
  }

  /**
   * Update the **scalar** fields on the `automations` row — these don't require
   * a new version. Version-bound fields (prompt / sources / reactions_guidance /
   * outputs) require `createAutomationVersion`
   * instead.
   *
   * `null` clears nullable fields (device_worker_id, agent_kind) per the
   * server contract.
   */
  async updateAutomation(
    payload: FlatActionInput<
      ManageAutomationsArgs,
      | "automation_id"
      | "triggers"
      | "managed_agent_id"
      | "device_worker_id"
      | "min_cooldown_seconds"
      | "tags"
      | "agent_kind"
      | "execution_config",
      "automation_id"
    >
  ): Promise<void> {
    await this.request("POST", `/api/${this.orgSlug}/manage_automations`, {
      action: "update",
      automation_id: payload.automation_id,
      ...(payload.triggers !== undefined ? { triggers: payload.triggers } : {}),
      ...(payload.managed_agent_id !== undefined
        ? { managed_agent_id: payload.managed_agent_id }
        : {}),
      ...(payload.device_worker_id !== undefined
        ? { device_worker_id: payload.device_worker_id }
        : {}),
      ...(payload.min_cooldown_seconds !== undefined
        ? { min_cooldown_seconds: payload.min_cooldown_seconds }
        : {}),
      ...(payload.tags !== undefined ? { tags: payload.tags } : {}),
      ...(payload.agent_kind !== undefined
        ? { agent_kind: payload.agent_kind }
        : {}),
      ...(payload.execution_config !== undefined
        ? { execution_config: payload.execution_config }
        : {}),
    });
  }

  /**
   * Create a new automation_versions row carrying the version-bound fields, then
   * upgrade the automation's `current_version_id` to that new version. Server
   * inherits unset fields from the previous version row.
   * name/description/prompt/sources are version-owned (update rejects them).
   */
  async createAutomationVersion(
    payload: FlatActionInput<
      ManageAutomationsArgs,
      | "automation_id"
      | "name"
      | "description"
      | "prompt"
      | "skills"
      | "sources"
      | "outputs"
      | "reactions_guidance"
      | "change_notes"
      | "triggers",
      "automation_id"
    >
  ): Promise<{ version?: number }> {
    const { body } = await this.request<{ version?: number }>(
      "POST",
      `/api/${this.orgSlug}/manage_automations`,
      {
        action: "create_version",
        automation_id: payload.automation_id,
        set_as_current: true,
        ...(payload.name !== undefined ? { name: payload.name } : {}),
        ...(payload.description !== undefined
          ? { description: payload.description }
          : {}),
        ...(payload.prompt !== undefined ? { prompt: payload.prompt } : {}),
        ...(payload.skills !== undefined ? { skills: payload.skills } : {}),
        ...(payload.sources !== undefined ? { sources: payload.sources } : {}),
        ...(payload.outputs !== undefined ? { outputs: payload.outputs } : {}),
        ...(payload.reactions_guidance !== undefined
          ? { reactions_guidance: payload.reactions_guidance }
          : {}),
        ...(payload.triggers !== undefined
          ? { triggers: payload.triggers }
          : {}),
        ...(payload.change_notes
          ? { change_notes: payload.change_notes }
          : { change_notes: "lobu apply" }),
      }
    );
    return body.version !== undefined ? { version: body.version } : {};
  }

  /**
   * Attach (or clear) a reaction script. Pass an empty string to remove it —
   * matches the admin tool contract.
   */
  async setReactionScript(
    automationId: string,
    reactionScript: string
  ): Promise<void> {
    await this.request("POST", `/api/${this.orgSlug}/manage_automations`, {
      action: "set_reaction_script",
      automation_id: automationId,
      reaction_script: reactionScript,
    });
  }

  /**
   * Delete an Automation by its numeric `automation_id` (code-managed prune). The
   * admin tool takes an array; we delete one slug's Automation at a time so a
   * failure is attributable.
   */
  async deleteAutomation(automationId: string): Promise<void> {
    await this.request("POST", `/api/${this.orgSlug}/manage_automations`, {
      action: "delete",
      automation_ids: [automationId],
    });
  }

  // ── Connector definitions ─────────────────────────────────────────────────

  private async connectionsTool<T>(body: ConnectionsArgs): Promise<T> {
    const { body: parsed } = await this.request<T>(
      "POST",
      `/api/${this.orgSlug}/manage_connections`,
      body
    );
    return parsed;
  }

  private async feedsTool<T>(body: ManageFeedsArgs): Promise<T> {
    const { body: parsed } = await this.request<T>(
      "POST",
      `/api/${this.orgSlug}/manage_feeds`,
      body
    );
    return parsed;
  }

  private async authProfilesTool<T>(body: ManageAuthProfilesArgs): Promise<T> {
    const { body: parsed } = await this.request<T>(
      "POST",
      `/api/${this.orgSlug}/manage_auth_profiles`,
      body
    );
    return parsed;
  }

  private async catalogTool<T>(body: ManageCatalogArgs): Promise<T> {
    const { body: parsed } = await this.request<T>(
      "POST",
      `/api/${this.orgSlug}/manage_catalog`,
      body
    );
    return parsed;
  }

  /** Installed org connectors + (with `includeInstallable`) the bundled catalog. */
  async listConnectors(
    includeInstallable = true
  ): Promise<RemoteConnectorDefinition[]> {
    const body = await this.catalogTool<{
      installed?: {
        connectors?: {
          items?: Array<{
            id: string;
            name: string;
            detail?: Record<string, unknown>;
          }>;
        };
      };
    }>({
      action: "list_installed",
      kinds: ["connectors"],
      include_catalog: includeInstallable,
    });
    const items = body.installed?.connectors?.items ?? [];
    return items.map((item) => mapConnectorDefinitionItem(item));
  }

  /**
   * Idempotent connector install. The CLI can enable a reviewed catalog
   * connector by id or pass connector source; server returns the resolved
   * connectorKey plus updated.
   */
  async installConnector(
    payload: CliInstallConnectorPayload,
    target?: Required<
      Pick<UpdateConnectorSourceInput, "connector_key" | "expected_version">
    >
  ): Promise<InstallConnectorResult> {
    if (target && payload.sourceCode === undefined) {
      throw new ApiError(
        "Updating an installed connector requires its prepared source code."
      );
    }
    const artifact = {
      compiled: payload.compiled ?? false,
      compiled_code: payload.compiledCode,
      source_files: payload.sourceFiles,
      dependencies: payload.dependencies,
    };
    const body = await this.connectionsTool<{
      installed?: boolean;
      connector_key?: string;
      version?: string;
      updated?: boolean;
    }>(
      target
        ? {
            action: "update_connector_source",
            ...target,
            source_code: payload.sourceCode!,
            ...artifact,
          }
        : {
            action: "install_connector",
            ...(payload.connectorId
              ? { connector_id: payload.connectorId }
              : {}),
            ...(payload.sourceCode !== undefined
              ? {
                  source_code: payload.sourceCode,
                  ...artifact,
                }
              : {}),
            ...(payload.sourceUrl ? { source_url: payload.sourceUrl } : {}),
            ...(payload.sourceUri ? { source_uri: payload.sourceUri } : {}),
          }
    );
    return {
      connectorKey: body.connector_key ?? "",
      updated: target
        ? body.version !== target.expected_version
        : (body.updated ?? false),
      ...(body.version ? { version: body.version } : {}),
    };
  }

  async uninstallConnector(connectorKey: string): Promise<void> {
    await this.connectionsTool({
      action: "uninstall_connector",
      connector_key: connectorKey,
    });
  }

  /**
   * Re-activate a retained connector version (org-local pointer flip — the
   * bytes already live in the org's `connector_versions` rows). The engine
   * behind `lobu rollback`'s connector pins.
   */
  async rollbackConnectorVersion(
    connectorKey: string,
    version: string
  ): Promise<void> {
    await this.connectionsTool({
      action: "rollback_connector_version",
      connector_key: connectorKey,
      version,
    });
  }

  // ── Auth profiles ─────────────────────────────────────────────────────────

  async listAuthProfiles(): Promise<RemoteAuthProfile[]> {
    const body = await this.authProfilesTool<{
      auth_profiles?: RemoteAuthProfile[];
    }>({ action: "list_auth_profiles" });
    return body.auth_profiles ?? [];
  }

  async getAuthProfileBySlug(slug: string): Promise<RemoteAuthProfile | null> {
    try {
      const body = await this.authProfilesTool<{
        auth_profile?: RemoteAuthProfile;
      }>({ action: "get_auth_profile", auth_profile_slug: slug });
      return body.auth_profile ?? null;
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return null;
      throw err;
    }
  }

  async createAuthProfile(payload: {
    slug: NonNullable<AuthProfileCreateInput["slug"]>;
    connector: AuthProfileCreateInput["connector_key"];
    kind: AuthProfileCreateInput["profile_kind"];
    name?: AuthProfileCreateInput["display_name"];
    credentials?: AuthProfileCreateInput["credentials"];
  }): Promise<EnsureAuthProfileResult> {
    const body = await this.authProfilesTool<{
      auth_profile?: { status?: string };
      connect_url?: string;
    }>({
      action: "create_auth_profile",
      connector_key: payload.connector,
      profile_kind: payload.kind,
      display_name: payload.name ?? payload.slug,
      slug: payload.slug,
      ...(payload.credentials && Object.keys(payload.credentials).length > 0
        ? { credentials: payload.credentials }
        : {}),
    });
    return {
      created: true,
      updated: false,
      ...(body.auth_profile?.status
        ? { status: body.auth_profile.status }
        : {}),
      ...(body.connect_url ? { connectUrl: body.connect_url } : {}),
    };
  }

  async updateAuthProfile(payload: {
    slug: AuthProfileUpdateInput["auth_profile_slug"];
    name?: AuthProfileUpdateInput["display_name"];
    credentials?: AuthProfileUpdateInput["credentials"];
  }): Promise<EnsureAuthProfileResult> {
    const body = await this.authProfilesTool<{
      auth_profile?: { status?: string };
      connect_url?: string;
    }>({
      action: "update_auth_profile",
      auth_profile_slug: payload.slug,
      ...(payload.name ? { display_name: payload.name } : {}),
      ...(payload.credentials && Object.keys(payload.credentials).length > 0
        ? { credentials: payload.credentials }
        : {}),
    });
    return {
      created: false,
      updated: true,
      ...(body.auth_profile?.status
        ? { status: body.auth_profile.status }
        : {}),
      ...(body.connect_url ? { connectUrl: body.connect_url } : {}),
    };
  }

  /** Re-issue a connect token for an existing interactive-auth profile. */
  async reconnectAuthProfile(slug: string): Promise<string | undefined> {
    const body = await this.authProfilesTool<{ connect_url?: string }>({
      action: "update_auth_profile",
      auth_profile_slug: slug,
      reconnect: true,
    });
    return body.connect_url;
  }

  // ── Connections ───────────────────────────────────────────────────────────

  async listConnections({
    includeManaged = false,
  }: {
    includeManaged?: boolean;
  } = {}): Promise<RemoteConnection[]> {
    const connections: RemoteConnection[] = [];
    for (;;) {
      const body = await this.connectionsTool<{
        connections?: RemoteConnection[];
        total?: number;
      }>({ action: "list", limit: 500, offset: connections.length });
      const page = body.connections ?? [];
      connections.push(...page);
      if (connections.length >= (body.total ?? connections.length)) break;
      if (page.length === 0) {
        throw new ApiError(
          "Could not list all connections: the server returned an empty page with more connections remaining. Retry apply."
        );
      }
    }
    return connections
      .filter(
        // Data connectors (credential_mode NULL) and BYO chat connections
        // (credential_mode 'byo') both round-trip through `connections`. Managed
        // chat installs ('managed') are owned by the OAuth/claim flow, never the
        // declarative config, so they are excluded from the diff. Policy
        // targets can refer to them without managing their configuration.
        (connection) =>
          includeManaged ||
          connection.credential_mode == null ||
          connection.credential_mode === "byo"
      )
      .map((connection) => {
        if (connection.credential_mode !== "byo") return connection;
        // The chat runtime folds its own adapter discriminator, settings, and
        // metadata into `config`. They are storage details, not declarative
        // connector options, so do not expose them to diff/bootstrap callers.
        const config = { ...(connection.config ?? {}) };
        delete config.platform;
        delete config.settings;
        delete config.chatMetadata;
        return {
          ...connection,
          // BYO chat rows use the `agentconn-` storage namespace. Restore the
          // authored slug so desired and remote state match.
          slug: connection.slug.startsWith("agentconn-")
            ? connection.slug.slice("agentconn-".length)
            : connection.slug,
          config,
        };
      });
  }

  /**
   * Apply a BYO chat connection (a chat connector with a credential in `config`)
   * through the secret-aware `apply_chat_connection` path. Keyed by the
   * declared connection `slug` as the stable id (server stores it as
   * `agentconn-<slug>`); no owning agent — chat routing is an Automation created
   * when a channel is linked. The server compares resolved credentials under a
   * PG advisory lock, so an unchanged declaration is a true no-op.
   */
  async applyChatConnection(payload: {
    slug: string;
    connector: string;
    /** Omitted means preserve the server-derived/stored display name. */
    name?: string;
    config: Record<string, unknown>;
  }): Promise<{ id: number; created: boolean; changed: boolean }> {
    const body = await this.connectionsTool<{
      connection?: RemoteConnection;
      created?: boolean;
      changed?: boolean;
      error?: string;
    }>({
      action: "apply_chat_connection",
      stable_id: payload.slug,
      connector_key: payload.connector,
      ...(payload.name ? { display_name: payload.name } : {}),
      config: payload.config,
    });
    if (body.error) throw new ApiError(body.error);
    if (!body.connection) {
      throw new ApiError(
        `apply chat connection "${payload.slug}" returned no connection payload`
      );
    }
    return {
      id: body.connection.id,
      created: body.created === true,
      changed: body.changed === true,
    };
  }

  async createConnection(payload: {
    slug: NonNullable<ConnectionCreateInput["slug"]>;
    connector: ConnectionCreateInput["connector_key"];
    name?: ConnectionCreateInput["display_name"];
    authProfileSlug?: ConnectionCreateInput["auth_profile_slug"];
    appAuthProfileSlug?: ConnectionCreateInput["app_auth_profile_slug"];
    config?: ConnectionCreateInput["config"];
    deviceWorkerId?: ConnectionCreateInput["device_worker_id"];
  }): Promise<RemoteConnection> {
    const body = await this.connectionsTool<{ connection?: RemoteConnection }>({
      action: "create",
      connector_key: payload.connector,
      slug: payload.slug,
      ...(payload.name ? { display_name: payload.name } : {}),
      ...(payload.authProfileSlug
        ? { auth_profile_slug: payload.authProfileSlug }
        : {}),
      ...(payload.appAuthProfileSlug
        ? { app_auth_profile_slug: payload.appAuthProfileSlug }
        : {}),
      ...(payload.config ? { config: payload.config } : {}),
      ...(payload.deviceWorkerId
        ? { device_worker_id: payload.deviceWorkerId }
        : {}),
    });
    if (!body.connection) {
      throw new ApiError(
        `create connection "${payload.slug}" returned no connection payload`
      );
    }
    return body.connection;
  }

  async updateConnection(
    connectionId: number,
    payload: UpdateConnectionPayload
  ): Promise<RemoteConnection> {
    const body = await this.connectionsTool<{ connection?: RemoteConnection }>({
      action: "update",
      connection_id: connectionId,
      ...(payload.name !== undefined ? { display_name: payload.name } : {}),
      ...(payload.authProfileSlug !== undefined
        ? { auth_profile_slug: payload.authProfileSlug }
        : {}),
      ...(payload.appAuthProfileSlug !== undefined
        ? { app_auth_profile_slug: payload.appAuthProfileSlug }
        : {}),
      // `lobu apply` is declarative — replace, don't merge, so removed
      // manifest keys disappear remotely (server defaults to merge).
      ...(payload.config !== undefined
        ? { config: payload.config, replace_config: true }
        : {}),
      ...(payload.deviceWorkerId !== undefined
        ? { device_worker_id: payload.deviceWorkerId }
        : {}),
    });
    if (!body.connection) {
      throw new ApiError(
        `update connection #${connectionId} returned no connection payload`
      );
    }
    return body.connection;
  }

  // ── Feeds (managed per-connection) ────────────────────────────────────────

  async listFeeds(connectionId: number): Promise<RemoteFeed[]> {
    const feeds: RemoteFeed[] = [];
    // Identity checks must see every page, including duplicates beyond the first.
    for (;;) {
      const body = await this.feedsTool<{
        feeds?: RemoteFeed[];
        has_more?: boolean;
      }>({
        action: "list_feeds",
        connection_id: connectionId,
        limit: 500,
        offset: feeds.length,
      });
      const page = body.feeds ?? [];
      feeds.push(...page);
      if (!body.has_more) return feeds;
      if (page.length === 0) {
        throw new ApiError(
          `Could not list all feeds for connection ${connectionId}: the server returned an empty page with more feeds remaining. Retry apply.`
        );
      }
    }
  }

  async createFeed(payload: {
    connectionId: FeedCreateInput["connection_id"];
    feedKey: FeedCreateInput["feed_key"];
    name?: FeedCreateInput["display_name"];
    /** Cron string, or null for manual-only. */
    schedule?: FeedCreateInput["schedule"];
    config?: FeedCreateInput["config"];
  }): Promise<RemoteFeed> {
    const body = await this.feedsTool<{ feed?: RemoteFeed }>({
      action: "create_feed",
      connection_id: payload.connectionId,
      feed_key: payload.feedKey,
      ...(payload.name ? { display_name: payload.name } : {}),
      // Always send schedule when provided (including null) so the server does
      // not have to invent a default.
      ...(payload.schedule !== undefined ? { schedule: payload.schedule } : {}),
      ...(payload.config ? { config: payload.config } : {}),
    });
    if (!body.feed) {
      throw new ApiError(
        `create feed "${payload.feedKey}" returned no feed payload`
      );
    }
    return body.feed;
  }

  async updateFeed(
    feedId: number,
    payload: UpdateFeedPayload
  ): Promise<RemoteFeed> {
    const body = await this.feedsTool<{ feed?: RemoteFeed }>({
      action: "update_feed",
      feed_id: feedId,
      ...(payload.name !== undefined ? { display_name: payload.name } : {}),
      ...(payload.schedule !== undefined ? { schedule: payload.schedule } : {}),
      ...(payload.config !== undefined
        ? { config: payload.config, replace_config: true }
        : {}),
    });
    if (!body.feed) {
      throw new ApiError(`update feed #${feedId} returned no feed payload`);
    }
    return body.feed;
  }
}

function mapConnectorDefinitionItem(item: {
  id: string;
  name: string;
  detail?: Record<string, unknown>;
}): RemoteConnectorDefinition {
  const detail = item.detail ?? {};
  const installed = detail.installed !== false;
  return {
    key: item.id,
    ...(typeof detail.connector_definition_id === "number"
      ? { id: detail.connector_definition_id }
      : {}),
    name: item.name,
    version: typeof detail.version === "string" ? detail.version : undefined,
    options_schema:
      detail.options_schema && typeof detail.options_schema === "object"
        ? (detail.options_schema as Record<string, unknown>)
        : null,
    feeds_schema:
      detail.feeds_schema && typeof detail.feeds_schema === "object"
        ? (detail.feeds_schema as Record<string, unknown>)
        : null,
    auth_schema:
      detail.auth_schema && typeof detail.auth_schema === "object"
        ? (detail.auth_schema as Record<string, unknown>)
        : null,
    installed,
    installable: Boolean(detail.installable ?? !installed),
    catalog_origin:
      detail.catalog_origin === "catalog" || detail.catalog_origin === "org"
        ? detail.catalog_origin
        : installed
          ? "org"
          : "catalog",
    source_uri:
      typeof detail.source_uri === "string" ? detail.source_uri : null,
    mcp_config:
      detail.mcp_config &&
      typeof detail.mcp_config === "object" &&
      !Array.isArray(detail.mcp_config)
        ? (detail.mcp_config as Record<string, unknown>)
        : null,
  };
}

/**
 * Recognise duplicate-name errors from the admin tools by status alone. Every
 * duplicate path `apply` upserts through (`manage_entity_schema` create /
 * add_rule) answers 409, and nothing else those calls return does.
 *
 * Anything else is NOT a duplicate. In particular a 422 schema-validation
 * error (`[invalid_schema]`, e.g. ">4 x-table-column fields") must surface
 * verbatim: the old any-4xx fallback retried with `action: update` and buried
 * the real message under a misleading "Entity type not found" (issue #1177).
 */
export function isDuplicateError(err: ApiError): boolean {
  return err.status === 409;
}

// ── Top-level resolver ─────────────────────────────────────────────────────

interface ResolvedClient {
  client: ApplyClient;
  apiBaseUrl: string;
  orgSlug: string;
}

export async function resolveApplyClient(opts: {
  url?: string;
  org?: string;
  applyId?: string;
  /** Set by `lobu rollback` — exempts the run from the promotions pause. */
  rollbackOf?: string;
  fetchImpl?: typeof fetch;
}): Promise<ResolvedClient> {
  const { token, apiBaseUrl, orgSlug } = await resolveApiClient({
    org: opts.org,
    apiUrl: opts.url,
    fetchImpl: opts.fetchImpl,
  });
  const client = new ApplyClient(
    {
      apiBaseUrl,
      orgSlug,
      token,
      applyId: opts.applyId,
      rollbackOf: opts.rollbackOf,
    },
    opts.fetchImpl
  );
  return { client, apiBaseUrl, orgSlug };
}

/** A policy write's query with `dry_run=1` added when it is a dry run. */
function withDryRun(query: string, dryRun: boolean | undefined): string {
  if (!dryRun) return query;
  return `${query}${query ? "&" : "?"}dry_run=1`;
}
