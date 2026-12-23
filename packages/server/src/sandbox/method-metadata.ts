/**
 * ClientSDK method metadata, keyed by dotted path. Drives the `search_sdk` MCP
 * tool, the read-only SDK filter (`access`), and the BANNED_PATHS guard.
 */

export type MethodAccess = "read" | "write" | "external" | "admin";

/**
 * A side effect and an authorization tier are different facts.
 *
 * `external` is a side-effect marker (this method calls out to an external
 * system), not a tier. It keeps a method write-VISIBLE so an owner/admin can
 * trigger the progressive mcp:admin OAuth challenge by calling it — but the
 * tier REPORTED to callers must match what the delegated `manage_*` action
 * actually enforces, or an admin-enforced method advertises "operate
 * (mcp:write)" and sends an mcp:write caller to retry into a hard admin-scope
 * denial.
 *
 * So `external` must pair with the tier `getRequiredAccessLevel` returns for
 * its underlying action, and a plain tier must not carry a contradictory
 * override. access-model-cross-check.test.ts pins each value against the live
 * tier map; visibility is unchanged either way.
 */
export type MethodAccessMetadata =
	| { access: "external"; enforcedTier: Exclude<MethodAccess, "external"> }
	| { access: Exclude<MethodAccess, "external">; enforcedTier?: never };

/** The same required tier drives discovery and dry-run previews. */
export function requiredSdkAccess(metadata: MethodAccessMetadata): Exclude<MethodAccess, "external"> {
	if (metadata.access !== "external") return metadata.access;
	if (!metadata.enforcedTier) throw new Error("External SDK method has no enforced tier");
	return metadata.enforcedTier;
}

export type MethodMetadata = MethodAccessMetadata & {
	summary: string;
	/** Exact callable signature when the method shape is easy to misinfer. */
	signature?: string;
	throws?: readonly string[];
	/** Single-line copy-pasteable snippet. */
	example?: string;
	/** Multi-line example surfaced by `search_sdk` for hot-path methods. */
	usageExample?: string;
	/** Cost hint: 'cheap' | 'normal' | 'expensive'. Normal if omitted. */
	cost?: "cheap" | "normal" | "expensive";
};

/** Runtime helpers passed through `ctx`, not dispatchable ClientSDK methods. */
export const RUNTIME_HELPER_METADATA: Record<string, MethodMetadata> = {
	"ctx.fail": {
		summary:
			"End the script with a non-retryable VALIDATION failure, even if caught. Use for permanent configuration or input errors; ordinary throws retain their current retry rules. The message uses the existing bounded error text limit. Completed side effects remain committed and reported.",
		signature: "ctx.fail(message: string): never",
		access: "read",
		example: 'if (!ctx.entities?.length) ctx.fail("Attach an entity before running");',
	},
	"ctx.sleep": {
		summary:
			"Pause a sandbox script for 0–30000ms for a short, bounded retry delay. The wait ends at cancellation or the script deadline, which is terminal even if caught. For long device work, return a background operation run_id and read operations.getRun in a later invocation instead of polling here.",
		access: "read",
		example: "await ctx.sleep(1000);",
	},
};

/** Shared by createType/updateType: the schema is also the record page form. */
const METADATA_SCHEMA_FORM_GUIDANCE =
	"`metadata_schema` also renders the record page's Data form, so write it for people: give every array `items` and every object `properties` (bare `type: 'array'`/`'object'` renders as a raw JSON textarea; an array of objects with `items.properties` renders as an editable table), put the label in `title` and help text in `description`, mark derived fields `readOnly: true`, and declare every field an Automation writes.";

export const METHOD_METADATA: Record<string, MethodMetadata> = {
	// organizations
	"organizations.list": {
		summary:
			"List organizations the authenticated user belongs to, plus public orgs they can read. `authorized` is true where this connection can act (its current workspace, or one client.org(slug) accepts); is_member alone does not mean that. An OAuth connection needs the user to reconnect with consent for a member workspace listed with authorized false; a connection bound to one workspace reaches others only through their own /mcp/{slug}. Managed-OAuth lenders are listed to everyone and carry structured managed_auth metadata with connector keys, the connect method, and consent/login requirements; a lender is not a workspace to join or select.",
		access: "read",
		example: "const orgs = await client.organizations.list(); const usable = orgs.filter((org) => org.authorized);",
	},
	"organizations.current": {
		summary: "Return the selected workspace, or null on an account client before client.org(target).",
		access: "read",
		example: "const org = await client.organizations.current();",
	},

	// devices
	"devices.list": {
		summary:
			"List the caller's own registered devices, most-recently-seen first. Each carries the `id` that `automations.device_worker_id` and `connections.device_worker_id` take when pinning work to a machine, plus `agent_kinds` (which agent CLIs it advertised — null means it never advertised, so the Automation lane leaves it unrestricted), `capabilities`, `online`, and the workspace it is attached to. Owner-scoped: devices are user-owned, so this never lists a colleague's machines.",
		access: "read",
		example: "const devices = await client.devices.list();",
	},

	// entities
	"entities.discoverDuplicates": {
		summary:
			"Read complete duplicate components across all live entities and identity claims of one entity type. Page whole components with next_cursor; components over 26 candidates are explicitly withheld. Pages contain at most 199 proposed decisions. Current-state sweep: concurrent changes behind the cursor are reconsidered next sweep. Writes nothing. Each decision links two current group roots using the configured identity relationship; entities.link rechecks evidence and policy.",
		access: "read",
		signature:
			"entities.discoverDuplicates(input: { entity_type: string; limit?: number; cursor?: string }): Promise<{ action: 'discover_duplicates'; candidates_scanned: number; components: Array<{ component_id: number; candidate_count: number; candidate_entity_ids: number[]; oversized: boolean; deferred_candidates: number; decisions: Array<{ from_entity_id: number; to_entity_id: number; relationship_type_slug: string }> }>; next_cursor: string | null }>",
		example:
			"const page = await client.entities.discoverDuplicates({ entity_type: '<entity-type>', limit: 50 });",
	},
	"entities.list": {
		summary:
			"List entities in the current organization with optional filters. For shared tasks, a work plate, or what-next / what next, discover entitySchema.listTypes first and query the workspace's opted-in task type; no task schema is built in. Returns `{ action, entities, metadata }` where `entities` is the page and `metadata` carries `total_count`, `has_more`, `limit`, `offset`. `sort_by` takes a built-in key (name, created_at, domain, total_content, active_connections, automations_count, children_count) or `metadata.<field>` for a scalar property declared on `entity_type`.",
		access: "read",
		signature:
			"entities.list(input?: { entity_type?: string; parent_id?: number | null; search?: string; filters?: Array<{ field: string; op: 'eq' | 'neq'; value: string | number | boolean | null } | { field: string; op: 'lt' | 'lte' | 'gt' | 'gte'; value: string | number }>; segment?: string; limit?: number; offset?: number; sort_by?: string; sort_order?: 'asc' | 'desc' }): Promise<unknown>",
		example:
			"const { entities } = await client.entities.list({ entity_type: 'company' });",
		usageExample: `// All companies in the workspace, newest first.
export default async (_ctx, client) => {
  const { entities, metadata } = await client.entities.list({
    entity_type: 'company',
    sort_by: 'created_at',
    sort_order: 'desc',
  });
  return { count: metadata.total_count, page: entities };
};`,
	},
	"entities.get": {
		summary: "Fetch a stored entity or typed source key. entity_type accepts a local slug or a discovered numeric type ID; the latter identifies its owner without switching execution workspaces. Foreign type IDs are read only through the public visitor projection, never with local owner/source credentials.",
		access: "read",
		signature:
			"entities.get(input: { entity_id: number | string; entity_type?: string | number; include_deleted?: boolean }): Promise<unknown>",
		throws: ["EntityNotFound"],
		example: "const entity = await client.entities.get({ entity_id: 42 });",
		usageExample: `export default async (_ctx, client) => {
  const { entity } = await client.entities.get({ entity_id: 42 });
  return { id: entity.id, name: entity.name, entity_type: entity.entity_type };
};`,
	},
	"entities.create": {
		summary:
			"Create an entity of a given type. The entity TYPE must exist first — if the type is new to this workspace, call `entitySchema.createType` before this (an unknown type fails with \"Unknown entity type '<slug>'\", surfaced as a ValidationError). Check `entitySchema.listTypes()` for existing types.",
		access: "write",
		throws: ["ValidationError"],
		example:
			"await client.entities.create({ entity_type: 'company', name: 'Acme', metadata: {} });",
		usageExample: `// Two-hop: ensure the entity type exists, THEN create the entity.
// A first-of-its-kind type must be created before any entity of it.
export default async (_ctx, client) => {
  const { entity_types } = await client.entitySchema.listTypes();
  if (!entity_types.some((t) => t.slug === 'company')) {
    try {
      await client.entitySchema.createType({
        slug: 'company',
        name: 'Company',
        metadata_schema: { type: 'object', properties: { team_size: { type: 'number' } } },
      });
    } catch (e) {
      // A concurrent caller may have created it first — the coded 409 is safe.
      if (!/entity_type_exists/.test(String(e && e.message))) throw e;
    }
  }
  return client.entities.create({
    entity_type: 'company',
    name: 'Acme',
    metadata: { team_size: 50 },
  });
};`,
	},
	"entities.update": {
		summary:
			"Update an existing entity. Pass `expected` (metadata field -> the value you read) to make the write conditional: if any field changed since, nothing is written and the call fails with 409 PRECONDITION_FAILED, whose `details.mismatched_fields` names the stale fields.",
		access: "write",
		example:
			"await client.entities.update({ entity_id: 42, expected: { stage: 'open' }, metadata: { stage: 'won' } });",
	},
	"entities.delete": {
		summary:
			"Delete an entity. force_delete_tree hard-deletes the whole descendant tree (event history is kept, only detached); dry_run previews what would be removed/detached without mutating.",
		access: "admin",
		signature:
			"entities.delete(input: { entity_id: number; force_delete_tree?: boolean; dry_run?: boolean }): Promise<unknown>",
		example:
			"await client.entities.delete({ entity_id: 42, force_delete_tree: true, dry_run: true });",
	},
	"entities.link": {
		summary:
			"Create a relationship between two entities. Account OAuth can target a granted private workspace with a stored ID or a numeric type ID plus a stable source key. Only the authoring workspace lists the link, and both records must remain readable. Identity-purpose relationships associate retained records; applied, queued approval, suppressed, and preview results are distinct. Needs the two entity IDs AND a relationship TYPE that already exists — if the relationship type is new, call `entitySchema.createRelType` first; list existing ones with `entitySchema.listRelTypes()`. (`entitySchema.addRule` does NOT create a type; it restricts the allowed source/target entity-type pairs on a type that already exists.)",
		access: "write",
		signature:
			"entities.link(input: { from_entity_id: number | string; from_entity_type?: string | number; to_entity_id: number | string; to_entity_type?: string | number; relationship_type_slug: string; source?: 'ui' | 'llm' | 'feed' | 'api'; confidence?: number; metadata?: object; dry_run?: boolean }): Promise<unknown>",
		example:
			"await client.entities.link({ from_entity_id: 42, to_entity_id: 43, relationship_type_slug: 'customer_of' });",
		usageExample: `// Two-hop: the relationship TYPE must exist before linking. Ensure it
// (entitySchema.listRelTypes → createRelType), then resolve the two entity
// ids (entities.list / .get) and link. If a concurrent caller already created
// the type, createRelType returns a coded 409 ([relationship_type_exists]) —
// safe to ignore, the type is present either way.
export default async (_ctx, client) => {
  const { relationship_types } = await client.entitySchema.listRelTypes();
  if (!relationship_types.some((t) => t.slug === 'works_at')) {
    try {
      await client.entitySchema.createRelType({ slug: 'works_at', name: 'Works at' });
    } catch (e) {
      if (!/relationship_type_exists/.test(String(e && e.message))) throw e;
    }
  }
  const { entities: companies } = await client.entities.list({ entity_type: 'company', search: 'Acme' });
  const { entities: people } = await client.entities.list({ entity_type: 'person', search: 'Jane' });
  return client.entities.link({
    from_entity_id: people[0].id,
    to_entity_id: companies[0].id,
    relationship_type_slug: 'works_at',
  });
};`,
	},
	"entities.unlink": {
		summary: "Soft-delete an entity relationship.",
		access: "write",
	},
	"entities.updateLink": {
		summary: "Update an existing relationship. metadata replaces the entire visible object (legacy); set shallow-merges named fields and requires expected with the same 1-50 keys. set cannot combine with metadata, confidence or source. Null in expected matches an absent field; stale values fail 409 PRECONDITION_FAILED without writes.",
		access: "write",
	},
	"entities.listLinks": {
		summary: "List relationships for a stored entity or source-backed record. entity_type accepts a local slug or discovered numeric type ID. Authored links stay scoped to this workspace. For a stored anchor, include_matches adds up to 10 same-record suggestions from other granted workspaces, separate from links and counts. Record reads accept cursor: null then next_cursor.",
		access: "read",
		signature:
			"entities.listLinks(input: { entity_id?: number | string; entity_type?: string | number; include_matches?: boolean; record?: { type: string; key: string }; cursor?: string | null; direction?: 'outbound' | 'inbound' | 'both'; relationship_type_slug?: string; source?: 'ui' | 'llm' | 'feed' | 'api'; confidence_min?: number; include_deleted?: boolean; limit?: number; offset?: number }): Promise<unknown>",
	},

	// entitySchema
	"entitySchema.manage": {
		summary: "Raw manage_entity_schema action wrapper. Prefer named methods.",
		access: "admin",
	},
	"entitySchema.listTypes": {
		summary:
			"List entity types. Defaults to accessible (current org plus public schemas); pass list_scope: 'organization' for only the bound org.",
		access: "read",
		signature:
			"entitySchema.listTypes(input?: { list_scope?: 'accessible' | 'organization' }): Promise<unknown>",
	},
	"entitySchema.getType": {
		summary:
			"Get an entity type by slug. A missing type resolves rather than throwing: check the nullable `entity_type` field to determine whether the type exists — do not truth-test the wrapper, which is always present.",
		access: "read",
		signature:
			"entitySchema.getType(slug: string): Promise<unknown> // or entitySchema.getType({ slug })",
		example:
			"const { entity_type } = await client.entitySchema.getType('company'); // null when absent",
	},
	"entitySchema.createType": {
		summary: `Create an entity type through the workspace write policy. The result is applied, pending_approval, or denied. The metadata shape goes in \`metadata_schema\` (a JSON Schema), NOT top-level \`properties\`. ${METADATA_SCHEMA_FORM_GUIDANCE}`,
		access: "admin",
		example:
			"await client.entitySchema.createType({ slug: 'widget', name: 'Widget', metadata_schema: { type: 'object', properties: { color: { type: 'string', title: 'Color' } } } });",
		usageExample: `export default async (_ctx, client) => {
  return client.entitySchema.createType({
    slug: 'listing',
    name: 'Listing',
    metadata_schema: {
      type: 'object',
      properties: {
        price_try: { type: 'number', title: 'Price (TL)', description: 'Asking price at the last sync' },
        address: {
          type: 'object',
          title: 'Address',
          properties: {
            city: { type: 'string', title: 'City' },
            district: { type: 'string', title: 'District' },
          },
        },
        photos: {
          type: 'array',
          title: 'Photos',
          items: {
            type: 'object',
            properties: {
              url: { type: 'string', format: 'uri', title: 'URL' },
              verdict: { type: 'string', title: 'Verdict', enum: ['ok', 'flagged'] },
            },
          },
        },
        score: { type: 'number', title: 'Score', description: 'Set by the review Automation', readOnly: true },
      },
    },
  });
};`,
	},
	"entitySchema.updateType": {
		summary: `Update an entity type. An event_kinds object replaces the entire registry; call getType and read-merge-write to preserve existing kinds. Use null to clear or omit to leave unchanged. ${METADATA_SCHEMA_FORM_GUIDANCE}`,
		access: "admin",
	},
	"entitySchema.deleteType": {
		summary: "Delete an entity type.",
		access: "admin",
		example: "await client.entitySchema.deleteType({ slug: 'widget' });",
	},
	"entitySchema.auditType": {
		summary: "List historical changes to an entity type.",
		access: "read",
		signature:
			"entitySchema.auditType(slug: string): Promise<unknown> // or entitySchema.auditType({ slug })",
		example: "const audit = await client.entitySchema.auditType('company');",
	},
	"entitySchema.listRelTypes": {
		summary:
			"List relationship types. Defaults to accessible (current org plus public schemas); pass list_scope: 'organization' for only the bound org.",
		access: "read",
		signature:
			"entitySchema.listRelTypes(input?: { list_scope?: 'accessible' | 'organization' }): Promise<unknown>",
	},
	"entitySchema.getRelType": {
		summary:
			"Get a relationship type by slug. A missing type resolves rather than throwing: check the nullable `relationship_type` field to determine whether the type exists — do not truth-test the wrapper, which is always present.",
		access: "read",
		signature:
			"entitySchema.getRelType(slug: string): Promise<unknown> // or entitySchema.getRelType({ slug })",
		example:
			"const { relationship_type } = await client.entitySchema.getRelType('works-at'); // null when absent",
	},
	"entitySchema.createRelType": {
		summary: "Create a relationship type.",
		access: "admin",
	},
	"entitySchema.updateRelType": {
		summary: "Update a relationship type.",
		access: "admin",
	},
	"entitySchema.deleteRelType": {
		summary: "Delete a relationship type.",
		access: "admin",
		example: "await client.entitySchema.deleteRelType({ slug: 'works-at' });",
	},
	"entitySchema.addRule": {
		summary:
			"Add an allowed source/target entity-type rule to a relationship type.",
		access: "admin",
	},
	"entitySchema.removeRule": {
		summary: "Remove a rule from a relationship type.",
		access: "admin",
	},
	"entitySchema.listRules": {
		summary: "List rules attached to a relationship type.",
		access: "read",
		example:
			"const rules = await client.entitySchema.listRules({ slug: 'works-at' });",
	},

	// knowledge
	"knowledge.search": {
		summary: "Semantic + structured search over stored knowledge events.",
		access: "read",
		example:
			"const hits = await client.knowledge.search({ query: 'revenue update', limit: 10 });",
		usageExample: `// Pull recent revenue updates across all Automation windows.
export default async (_ctx, client) => {
  return client.knowledge.search({ query: 'revenue update', limit: 10 });
};`,
	},
	"knowledge.save": {
		summary:
			"Persist a knowledge event, optionally associated with entities. To render structured data with the event kind's jsonTemplate, set payload_type: 'empty' and pass payload_data (or metadata); a text or markdown body bypasses that template. A React view attached to the kind (views.set) renders the event with any payload_type, so keep a readable markdown body there as the fallback.",
		access: "write",
		example:
			"await client.knowledge.save({ entity_ids: [42], content: 'CEO confirmed Q4 revenue ...', semantic_type: 'fact' });",
		usageExample: `// Append a new fact. Pass \`supersedes_event_id\` to replace prior facts.
export default async (_ctx, client) => {
  return client.knowledge.save({ entity_ids: [42], content: 'CEO confirmed Q4 revenue $1.2M.', semantic_type: 'fact' });
};`,
	},
	"knowledge.read": {
		summary:
			"Read knowledge events by id (`content_ids`, an array — there is no singular `content_id` arg), or Automation-window context. Pass automation_id with run_id to bind the read to that queued run's persisted version, window, and trigger inputs.",
		access: "read",
		signature:
			"knowledge.read(input: { content_ids?: number[]; automation_id?: number; run_id?: number; semantic_type?: string | string[]; entity_id?: number; entity_types?: string[]; query?: string; since?: string; until?: string; limit?: number; ... }): Promise<unknown>",
		example: "await client.knowledge.read({ content_ids: [2321593] });",
	},
	"knowledge.delete": {
		summary:
			"Soft-delete one or more knowledge events your org owns by writing a tombstone superseding event. The original is hidden from default search/query/read paths via the `current_event_records` view; the full row stays on disk and is recoverable via `include_superseded`. Only events with `events.organization_id = caller` are touched — cross-org events visible via entity/connection bridges are reported in `not_found_ids`, and events already superseded come back as `already_superseded_ids`. Returns `{ deleted_ids, tombstone_ids, not_found_ids, already_superseded_ids }`. Pair with `knowledge.save({ supersedes_event_id, content: ... })` when you want to *replace* an event rather than just hide it.",
		access: "write",
		example: "await client.knowledge.delete(2321593);",
		usageExample: `// Hide a smoke-test write that should not have landed.
export default async (_ctx, client) => {
  const result = await client.knowledge.delete({
    content_ids: [2321593, 2321594],
    reason: 'smoke test cleanup',
  });
  return result;
};`,
	},

	// agents — admin tier for discovery; agent_config write-policy further
	// gates list/get (read) and create/update/delete for agent principals.
	"agents.manage": {
		summary: "Raw manage_agents action wrapper. Prefer named methods.",
		access: "admin",
	},
	"agents.list": {
		summary:
			"List agents the principal may read (agent_config read; default all). Org-read gated via requireOrgReadAccess.",
		access: "read",
		example: "const { agents } = await client.agents.list();",
	},
	"agents.get": {
		summary:
			"Fetch one agent, its persisted settings (including skills), and model routing when agent_config read allows that target. Org-read gated via requireOrgReadAccess.",
		access: "read",
		signature:
			"agents.get(agent_id: string) // returns { action, agent, model, settings, revision }; or agents.get({ agent_id })",
		example: "const { agent } = await client.agents.get('builder');",
	},
	"agents.create": {
		summary:
			"Create an agent. An agent principal is held for approval only when a policy rule asks. Requires admin tier + agent_config create.",
		access: "admin",
		example:
			"await client.agents.create({ agent_id: 'researcher', name: 'Researcher' });",
	},
	"agents.update": {
		summary:
			"Patch agent fields and settings. An agent principal is held for approval only when a policy rule asks. Omitted settings are unchanged; supplied settings objects/arrays replace that setting. Pass expected_revision from agents.get to reject stale writes with 409 before applying or queuing approval. Write identity via identity_md; updatedAt is read-only. Use settings.models for the full ordered model list, or default_model to change its first entry while preserving fallbacks (empty string clears the list). Do not send both. Skills are not agent settings: read them with client.skills. Requires admin tier + agent_config update.",
		access: "admin",
		example: "await client.agents.update({ agent_id: 'researcher', default_model: 'anthropic/claude-sonnet-4-5' });",
	},
	"agents.delete": {
		summary:
			"Delete an agent. Agent principals are blocked unless a policy rule allows it. Requires admin tier + agent_config delete.",
		access: "admin",
		signature:
			"agents.delete(agent_id: string): Promise<unknown> // or agents.delete({ agent_id })",
		example: "await client.agents.delete('researcher');",
	},

	// conversations — an agent's durable threads (history + pinned sandbox realm).
	// list/get read the materialized `conversations` entity; send drives a turn.
	"conversations.manage": {
		summary: "Raw manage_conversations action wrapper. Prefer named methods.",
		access: "write",
	},
	"conversations.setTitle": {
		summary:
			"Set display-only text for the current MCP host conversation. Source, icon, location, and navigation remain server-owned.",
		access: "write",
		signature:
			"conversations.setTitle({ title: string }): Promise<{ title: string }>",
		example:
			"await client.conversations.setTitle({ title: 'Q3 launch research' });",
	},
	"conversations.list": {
		summary:
			"List an agent's conversations, newest-first (own threads for a member; all for admin).",
		access: "read",
		example:
			"const { conversations } = await client.conversations.list({ agent_id: 'researcher' });",
	},
	"conversations.get": {
		summary:
			"Fetch one conversation by id. Omit platform to resolve a unique active match for the agent across platforms; ambiguous ids return not found.",
		access: "read",
		example:
			"const { conversation } = await client.conversations.get({ agent_id: 'researcher', conversation_id: 'researcher_u1_org1_daily' });",
	},
	"conversations.send": {
		summary:
			"Send a message to an agent conversation and (by default) await the reply. Runs the turn in the conversation's pinned sandbox realm. Pass wait:false to enqueue and return immediately.",
		access: "write",
		cost: "expensive",
		usageExample: `// Send a message and get the agent's reply back.
export default async (ctx, client) => {
  const res = await client.conversations.send({
    agent_id: 'researcher',
    thread: 'daily',
    text: 'Summarize today’s new signups.',
  });
  if (res.status === 'complete') return res.reply;
  if (res.status === 'error') throw new Error(res.error);
  // status 'timeout' — the turn is still running (it is NOT lost). Raise
  // timeout_ms for a longer wait; the reply is not retrievable through get
  // (get returns only conversation metadata).
  return { pending: res.conversation_id };
};`,
	},

	// schedules
	"schedules.manage": {
		summary: "Raw manage_schedules action wrapper. Prefer named methods.",
		access: "admin",
	},
	"schedules.list": {
		summary:
			"List scheduled jobs with optional filters. Results are scoped to the caller's organization. Requires admin (schedule rows carry agent prompts and delivery context).",
		access: "admin",
		example:
			"const { schedules } = await client.schedules.list({ agent_id: 'builder' });",
	},
	"schedules.create": {
		summary:
			"Create a one-shot or recurring schedule (send_notification or wake_agent). Requires admin. REQUIRES description, run_at (ISO timestamp of the first/only firing), and payload — the payload's `type` discriminant selects the handler and its required fields.",
		access: "admin",
		signature:
			"schedules.create(input: { description: string; run_at: string /* ISO */; cron?: string; timezone?: string /* IANA, for cron */; until_at?: string; idempotency_key?: string; payload: { type: 'send_notification'; title: string; body?: string; recipients?: 'admins' | 'all' | string[]; resource_url?: string } | { type: 'wake_agent'; agent_id: string; prompt: string; thread_id?: string; reason?: string; model?: string } }): Promise<unknown>",
		example: `await client.schedules.create({
  description: 'Follow up in 1h',
  run_at: '2026-07-05T12:00:00Z',
  payload: { type: 'wake_agent', agent_id: 'builder', prompt: 'Check inbox' },
});`,
		usageExample: `// One-shot notification (recurring: add cron + optional timezone/until_at).
export default async (_ctx, client) => {
  return client.schedules.create({
    description: 'Standup reminder',
    run_at: '2026-07-16T09:00:00Z',
    cron: '0 9 * * MON-FRI',
    timezone: 'Europe/London',
    payload: { type: 'send_notification', title: 'Standup in 15m', recipients: 'all' },
  });
};`,
	},
	"schedules.update": {
		summary:
			"Patch a schedule (next run, cron, wake_agent prompt). The schedule is addressed by `id` (not `schedule_id`). Requires admin.",
		access: "admin",
		signature:
			"schedules.update(input: { id: string; description?: string; run_at?: string; cron?: string | null; prompt?: string; model?: string }): Promise<unknown>",
		example:
			"await client.schedules.update({ id: 'schedule-id', run_at: '2026-07-22T09:00:00Z' });",
	},
	"schedules.pause": {
		summary:
			"Pause or resume a schedule, addressed by `id` (not `schedule_id`). Requires admin.",
		access: "admin",
		signature:
			"schedules.pause(input: { id: string; paused?: boolean }): Promise<unknown>",
		example: "await client.schedules.pause({ id: 'schedule-id' });",
	},
	"schedules.cancel": {
		summary:
			"Permanently delete a schedule, addressed by `id` (not `schedule_id`). Requires admin.",
		access: "admin",
		signature: "schedules.cancel(input: { id: string }): Promise<unknown>",
		example: "await client.schedules.cancel({ id: 'schedule-id' });",
	},

	// notifications
  "notifications.listInboxes": {
    summary: "Discover an organization's published send-only notification inboxes. Requires an authenticated sending workspace; grants no recipient-workspace access. Returns only published keys, descriptions and data schemas.",
    access: "read",
    signature: "notifications.listInboxes(input: { organization: string }): Promise<{ inboxes: { key: string; description: string; input_schema: object }[] }>",
    example: "await client.notifications.listInboxes({ organization: 'support-team' });",
  },
  "notifications.submit": {
    summary: "Submit an approved report, such as a Lobu issue report (bug, inconsistency, feature request or docs gap), to a published org-owned inbox from your current workspace. No sender connector, secret or recipient membership is required. Title is 1–200 characters, body at most 1000, schema-validated data at most 16 KiB, idempotency_key 1–300. Receipt confirms durable acceptance, not triage or resolution. Sending is rate-limited to 30 per minute per sending/receiving workspace. Never share secrets or unrelated private data. Obtain exact content consent or explicit unattended submission authorization first.",
    access: "write",
    signature: "notifications.submit(input: { organization: string; inbox: string; title: string; body?: string; data?: object; idempotency_key: string }): Promise<{ status: 'received'; receipt: string }>",
    example: "await client.notifications.submit({ organization: 'support-team', inbox: 'support.report', title: 'Approved report', body: 'Reviewed description', idempotency_key: 'report-unique-key' });",
  },
	"notifications.list": {
		summary:
			"List the caller's inbox notifications (same store as REST GET /notifications). The unread_only filter selects unread notifications without marking them read. Returns { notifications, nextCursor } with keyset pagination by event id.",
		access: "read",
		signature:
			"notifications.list(input?: { cursor?: number | null; limit?: number; unread_only?: boolean }): Promise<{ notifications: object[]; nextCursor: number | null }>",
		example:
			"const { notifications, nextCursor } = await client.notifications.list({ unread_only: true, limit: 20 });",
		usageExample: `// Read unread inbox items without changing their state.
export default async (_ctx, client) => {
  const { notifications, nextCursor } = await client.notifications.list({
    unread_only: true,
    limit: 20,
  });
  return { notifications, nextCursor };
};`,
	},
	"notifications.markRead": {
		summary:
			"Mark one of the caller's notifications as read (same store as REST PATCH /notifications/:id/read). Accepts a positional id or `{ notification_id }`. Returns `{ success: true }` or throws when missing/already read. Use via run_sdk because it changes inbox state.",
		access: "write",
		signature:
			"notifications.markRead(notification_id: number): Promise<{ success: true }> // or notifications.markRead({ notification_id })",
		example: "await client.notifications.markRead({ notification_id: 42 });",
	},
	"notifications.send": {
		summary:
			"Send a notification to org users. With a flat object `input_schema`, it becomes a human question on the existing approval/rejection rail: in-app surfaces render answer controls, chat delivery links to Lobu when input is needed, and the returned `run_id` can be read with `operations.getRun` until its output contains `{ answer: ... }`. Supported answer schemas contain primitive fields, scalar enum choices, string or scalar-enum arrays, and optional nullable wrappers; nested objects, references, combinators other than those nullable wrappers, constants, and string/number/array constraints are rejected. An unsupported `input_schema` fails the call with HTTP 422. Optional `expires_at` (ISO 8601, only with `input_schema`, at least 5 minutes from now and within the workspace approval TTL, else HTTP 422) sets the question's deadline: once it passes, approve/reject are refused and `operations.getRun` reads `approval_status: 'expired'` within about a minute; the result echoes `expires_at` (null without one), and an idempotent repeat keeps the original deadline. Optional `on_expire` (only with `expires_at`; a single plain-text line of 1-40 characters after trimming, else HTTP 422) says what you will do at the deadline, e.g. \"Sends as written\": the inbox then reads \"Sends as written in 3h\" instead of \"Expires in 3h\". Lobu does not act on it; the result echoes it (null without one) and an idempotent repeat keeps the original. Withdraw a question before its deadline with `operations.cancel(run_id)`. Without `input_schema`, it sends an FYI. With `semantic_type`, the notification renders as a content event through the event-kind pipeline: `data` feeds the kind's `jsonTemplate` in the Memory/Events view, the inbox keeps the markdown `body`, and the kind is validated against `$member.event_kinds` (422 on an unregistered kind or invalid non-empty data). `recipients` selects whose in-app inbox receives it and never chooses a chat destination: a chat post happens only through an explicit `connection_id` or the Automation's configured `delivery_target`, and without either the notification stays in the inbox. Use `browser_url` with `browser_handoff_run_id` to link a page-activated operation. Pass `automation_source` while holding that run's window lease from `automations.claimNextWindow` to attribute the notification to the Automation and route it to the Automation's `delivery_target`; without the lease it is ignored.",
		access: "write",
		signature:
			"notifications.send(input: { title: string; body?: string; card?: CardElement; recipients?: 'admins' | 'all' | string[]; resource_url?: string; browser_url?: string; browser_handoff_run_id?: number; idempotency_key?: string; connection_id?: string; data?: object; semantic_type?: string; input_schema?: object; expires_at?: string; on_expire?: string; automation_source?: { automation_id: number; run_id: number } }): Promise<{ notified_count: number; event_id: number | null; url: string | null; run_id?: number; expires_at: string | null; on_expire: string | null }>",
		example:
			"await client.notifications.send({ title: 'Choose a launch window', input_schema: { type: 'object', properties: { window: { enum: ['Monday', 'Friday'] } }, required: ['window'] } });",
		usageExample: `// Ask a human and return the durable handle the caller can poll.
export default async (_ctx, client) => {
  const pending = await client.notifications.send({
    title: 'Choose a launch window',
    body: 'Both candidates passed the release checks.',
    input_schema: {
      type: 'object',
      properties: { window: { title: 'Launch window', enum: ['Monday', 'Friday'] } },
      required: ['window'],
    },
  });
  return pending; // When run_id is present, read it later with operations.getRun.
};`,
	},

	// Automations
	"automations.manage": {
		summary:
			"Raw manage_automations action wrapper. Prefer named methods such as automations.trigger or automations.createVersion.",
		access: "external",
		enforcedTier: "admin",
		example:
			"await client.automations.manage({ action: 'trigger', automation_id: '42' });",
	},
	"automations.list": {
		summary:
			"List Automations, optionally filtered by entity. For recurring tasks, a work plate, or what-next / what next, inspect configured responsibilities here; use automations.listDue for executable due work. Returns `{ automations: [...] }`.",
		access: "read",
		example:
			"const { automations } = await client.automations.list({ entity_id: 42 });",
		usageExample: `export default async (_ctx, client) => {
  const { automations } = await client.automations.list({ entity_id: 42 });
  return automations;
};`,
	},
	"automations.listDue": {
		summary:
			"List external Automation work visible to the caller. State 'due' identifies unclaimed work counted in attention. State 'claimed_by_you' identifies an existing lease with a run_id. Reading never claims work, creates a run or renews a lease. Claiming requires separate authorization and workspace write access.",
		access: "read",
		signature:
			"automations.listDue(input?: { limit?: number }): Promise<{ due: Array<{ automation_id: number; name: string; state: 'due' | 'claimed_by_you'; run_id?: number; due_at: string; next_action: { method: 'automations.claimNextWindow'; input: { automation_id: string; run_id?: number } } }> }>",
		example:
			"const { due } = await client.automations.listDue();\nreturn due.filter(item => item.state === 'due');",
	},
	"automations.get": {
		summary:
			"Fetch an Automation by id with a page of its completed windows, newest first (`page`, `page_size`). The previous window is `windows[i + 1]`. Window outputs share a 1 MiB budget per response: a window whose output does not fit returns `extracted_data: null` with `extracted_data_omitted: { bytes }`; read its full output with `operations.getRun(run_id)`. Each window's `reactions[]` is its reaction log; a `script_execution` entry's `tool_result.result` is the reaction script's return value (over 16 KiB, or past the page's 1 MiB result budget, it is `result_omitted: { bytes }` instead).",
		access: "read",
		throws: ["AutomationNotFound"],
		signature:
			"automations.get(input: { automation_id: string; page?: number; page_size?: number; content_since?: string; content_until?: string; template_version_id?: number }): Promise<{ automation; windows; pagination: { page; page_size; total }; ... }>",
		example:
			"const automation = await client.automations.get({ automation_id: '42' });",
	},
	"automations.create": {
		summary:
			"Create an Automation. Successful creates return the canonical `{ action: 'create', automation_id, version, status }` receipt; policy-gated creates return a pending approval receipt with `run_id`. Requires slug. Window/manual Automations also need prompt, skills, or a reaction module. managed_agent_id supplies identity and permissions; device_worker_id places execution on a registered device, with optional agent_kind selecting its local CLI. A macOS device pin requires managed_agent_id, with or without agent_kind, because the device mints each run's session from that agent. Analysis without either assignment uses authorized external clients for manual/scheduled windows; clients own their wakeups. Code-only modules need managed_agent_id. Declare named outputs as `{ entity, key, name? }` or `{ event }`, or omit outputs for a run-result/reaction-only Automation. Event output rows are standard drafts with required content and optional title, metadata, author, source_url, occurred_at, parent_event_id, payload_type, idempotency_key, and entity_ids. entity_ids on a row replace the bound entities of the Automation for that row (omit to keep them); each id must be an entity in the same workspace the run may write, or the completion fails. Outputs require window execution. Each sources[] entry requires `name` and `query`: an @feed reference for a configured feed, or read-only SELECT/WITH SQL. Event SQL projects an `id` column; `context: true` permits aggregate context without event IDs. Window-capable live feeds use their existing reader and report per-source pagination. entity_id is optional for an org-scoped Automation.",
		access: "admin",
		throws: ["EntityNotFound"],
		signature:
			"automations.create(input: { slug: string; managed_agent_id?: string | null; prompt?: string; device_worker_id?: string | null; agent_kind?: 'claude-code' | 'codex' | 'opencode' | 'pi' | 'agy' | null; ... }): Promise<{ action: 'create'; automation_id: string; version: number; status: string; ... } | { action: 'create'; status: 'pending_approval'; run_id: number; ... }>",
		example:
			"const created = await client.automations.create({ slug: 'pricing', managed_agent_id: 'agt_123', device_worker_id: 'device-worker-uuid', agent_kind: 'opencode', prompt: 'Extract pricing records and notable changes.', outputs: { prices: { entity: 'price', key: ['sku'] }, alerts: { event: 'observation' } }, sources: [{ name: 'content', query: 'SELECT id, content FROM events ORDER BY occurred_at DESC' }] }); const automationId = 'automation_id' in created ? created.automation_id : undefined; // undefined when the create was policy-gated into an approval",
		usageExample: `// Stand up an Automation that extracts pricing entities from recent events.
// The output contract is derived from the \`price\` entity type metadata_schema;
// sources[].query is a read-only SELECT projecting \`id\` (a URL here would be rejected).
export default async (_ctx, client) => {
  return client.automations.create({
    slug: 'pricing',
    managed_agent_id: 'agt_123',
    prompt: 'Extract current pricing records from the window content.',
    outputs: { prices: { entity: 'price', key: ['sku'] } },
    sources: [
      { name: 'content', query: 'SELECT id, content FROM events ORDER BY occurred_at DESC' },
    ],
  });
};`,
	},
	"automations.update": {
		summary:
			"Update runtime config only: triggers, managed_agent_id, execution_config, device_worker_id, agent_kind, delivery_target, min_cooldown_seconds, tags. Every update validates the resulting Automation: a macOS device pin requires managed_agent_id, with or without agent_kind. delivery_target is a strict bound chat destination `{ connection_id, channel_id }`; null clears it. Any other field is refused: version-owned fields (name, description, prompt, skills, sources, outputs, reactions guidance) are immutable here — use createVersion. Status is not patchable here (an Automation is retired via delete → archived).",
		access: "admin",
	},
	"automations.createVersion": {
		summary:
			"Create a new Automation version. Version-owned fields include name, description, prompt, skills, sources, outputs, and reactions guidance. Outputs use the same entity/event contract as create and require window execution. Triggers may move with the version; other runtime config is refused — use update.",
		access: "admin",
	},
	"automations.trigger": {
		summary:
			"Create or reuse an immediate Automation run. The typed result identifies the durable execution owner. Pending runs use their persisted managed_agent, device_worker, or external_client lane. An existing external lease returns owner caller with a resume_claim action when this caller owns it, or owner another_caller with handled_elsewhere. A pending external_client run uses next_action.read (knowledge.read with automation_id + run_id) then automations.completeWindow. created is false when an active run was reused.",
		access: "external",
		enforcedTier: "write",
		signature:
			"automations.trigger(input: { automation_id: string }): Promise<AutomationTriggerResult>",
		example:
			"const run = await client.automations.trigger({ automation_id: '42' });",
		usageExample: `export default async (_ctx, client) => {
  const run = await client.automations.trigger({ automation_id: '42' });
  if (run.execution.lane !== 'external_client') return run;
  if (run.execution.next_action.kind === 'handled_elsewhere') return run;
  if (run.execution.next_action.kind === 'resume_claim') {
    return client.automations.claimNextWindow(run.execution.next_action.input);
  }

  const context = await client.knowledge.read(run.execution.next_action.read.input);
  // Analyze context, then submit the result with the returned run_id and window_token:
  return client.automations.completeWindow({
    automation_id: run.automation_id,
    run_id: run.run_id,
    window_token: context.window_token,
    extracted_data: { /* match context.extraction_schema */ },
  });
};`,
	},
	"automations.delete": {
		summary:
			"Archive one or more Automations (soft delete): sets status='archived' and stops scheduling. The row and its versions are retained; there is no hard delete.",
		access: "admin",
		example: "await client.automations.delete({ automation_ids: ['42'] });",
	},
	"automations.setReactionScript": {
		summary:
			"Attach a raw TS reaction script (fires on window completion). The source goes in `reaction_script`; empty string removes it.",
		access: "admin",
		signature:
			"automations.setReactionScript(input: { automation_id: string; reaction_script: string }): Promise<unknown>",
		example:
			"await client.automations.setReactionScript({ automation_id: '42', reaction_script: 'export default async (ctx, client) => { /* … */ };' });",
		throws: ["CompileError"],
	},
	"automations.completeWindow": {
		summary:
			"Submit LLM-extracted data for an Automation window and advance the Automation arrival mark. Requires a signed window_token. Required for every claimed window you processed, including one that held nothing actionable: the mark moves only inside this call. If you could not do the work, do not complete it: that marks it handled and it is skipped. Stop instead; the lease expires and the same content is due again. An expired claim counts as a failure, and repeated failures pause the Automation for a person to review.",
		access: "write",
		signature:
			"automations.completeWindow(input: { automation_id: string; run_id: number; window_token?: string; window_tokens?: string[]; extracted_data: Record<string, unknown>; client_id?: string; model?: string; run_metadata?: Record<string, unknown>; template_version_id?: number }): Promise<{ action: 'complete_window'; automation_id: string; run_id: number; window_start: string; window_end: string; content_linked: number }>",
		example:
			"const claim = await client.automations.claimNextWindow({ automation_id: '42' });\nif (claim.status === 'claimed') {\n  await client.automations.completeWindow({ automation_id: '42', run_id: claim.run_id, window_token: claim.context.window_token, extracted_data: { signals: [] } });\n}",
	},
	"automations.claimNextWindow": {
		summary:
			"Atomically claim an external Automation's unclaimed arrival window and return bounded source context plus a fenced window_token. This write requires authorization to process the Automation. Only the first page includes context.instructions with the prompt and skills pinned to the run's version. A new claim requires no native agent/device assignment or an installed legacy external override; assigned native runs use trigger. Existing caller-owned external leases can still renew. The window is [arrival mark, now - settle) over events.created_at, not a calendar period. The result's status is 'claimed' (a lease with context) or 'completed' (skipped_unchanged: the due window had nothing new and was already booked as a no-op; no completeWindow needed). Finish every window you processed with completeWindow, even an empty or non-actionable one. Never complete one you could not process; let its lease expire. Continue event pages with run_id and context.page.next_cursor. Continue each live source with run_id, source_name and sources_page[name].next_cursor as source_cursor. Keep every window_token for completeWindow; code may aggregate rows before returning results to the model. Each live source reports its own window_axis.",
		access: "write",
		signature:
			"automations.claimNextWindow(input: { automation_id: string; lease_seconds?: number; limit?: number; run_id?: number; before_occurred_at?: string; before_id?: number; source_name?: string; source_cursor?: string }): Promise<AutomationClaimNextWindowResult>",
		example:
			"const claim = await client.automations.claimNextWindow({ automation_id: '42' });\nif (claim.status === 'completed') return; // nothing new: already booked as a no-op",
	},
	"automations.getVersions": {
		summary: "List template versions for an Automation.",
		access: "read",
		signature:
			"automations.getVersions(automation_id: string): Promise<unknown> // or automations.getVersions({ automation_id })",
		example: "const versions = await client.automations.getVersions('42');",
	},
	"automations.getVersionDetails": {
		summary: "Fetch a specific Automation template version.",
		access: "read",
	},
	"automations.getComponentReference": {
		summary: "Return Automation UI/component reference documentation.",
		access: "read",
	},
	"automations.submitFeedback": {
		summary:
			"Correct named fields in a completed Automation run's output. This is review of a finished result, not a handoff: to pass working notes between agents, use knowledge.save and replace the note with supersedes_event_id.",
		access: "admin",
	},
	"automations.getFeedback": {
		summary:
			"Read field-level feedback for an Automation, optionally scoped to a window.",
		access: "read",
	},
	"automations.createFromVersion": {
		summary:
			"Create Automations for multiple entities from an existing Automation version.",
		access: "admin",
	},

	// connections
	"connections.manage": {
		summary: "Raw manage_connections action wrapper. Prefer named methods.",
		access: "external",
		enforcedTier: "admin",
	},
	"connections.list": {
		summary: "List configured connection metadata. Administrators can see other users' private connections here; this does not grant access to their data or credentials. Use operations.listAvailable to discover executable targets. Reuse an existing connection and ask its owner to reconnect when authorization is needed.",
		access: "read",
		signature:
			"connections.list(input?: { connector_key?: string; status?: string; setup_attempt_id?: string; limit?: number; offset?: number }): Promise<unknown>",
	},
	"catalog.listCatalog": {
		summary:
			"List global catalog entries. `kinds` values are plural: 'connectors', 'skills', 'automations' (defaults to all).",
		access: "read",
		signature:
			"catalog.listCatalog(input?: { kinds?: Array<'connectors' | 'skills' | 'automations'> }): Promise<unknown> // not paginated",
		example: "await client.catalog.listCatalog({ kinds: ['connectors'] });",
	},
	"catalog.listInstalled": {
		summary:
			"List installed resources. `kinds` values are plural: org kinds 'connectors'/'automations', agent kinds 'skills'/'providers' (agent kinds need `agent_id`; 'skills' lists the workspace library skills that apply to that agent, see client.skills). Pass `include_catalog: true` to merge global catalog entries with installed/installable flags. Each connector entry carries identity + capability flags. For an INSTALLED connector's full auth/feeds/actions/options schema, query it directly with `query_sql` → `SELECT auth_schema, feeds_schema, actions_schema, options_schema FROM connector_definitions WHERE key = '<connector>' AND status = 'active'` instead of pulling every connector's schemas through this list; for an AVAILABLE (not-yet-installed) connector, its schema is on the `list_catalog` entry's `detail`.",
		access: "read",
		signature:
			"catalog.listInstalled(input?: { kinds?: string[]; agent_id?: string; include_catalog?: boolean }): Promise<unknown>",
		example:
			"await client.catalog.listInstalled({ kinds: ['connectors'], include_catalog: true });",
	},
	"connections.get": {
		summary: "Get a connection by id.",
		access: "read",
		signature:
			"connections.get(connection_id: number): Promise<unknown> // or connections.get({ connection_id })",
		example: "await client.connections.get(42);",
	},
	"connections.create": {
		summary:
			"Create from an existing auth profile. Setup gaps return a structured setup_required continuation with next_action and an optional resume_call/completion_check.",
		access: "write",
	},
	"connections.connect": {
		summary:
			"Recommended connector setup entry point. Handles every auth family; the result's `status` tells you what to do next. status 'active' (auth-none, e.g. rss or hackernews) or 'pending_auth' (OAuth waiting on the user) BOTH carry a `connection_id`. status 'setup_required' is a continuation — `connection_id` is OPTIONAL there (may be absent); follow `next_action` / `resume_call` / `completion_check`. Pass requested_scopes for optional OAuth permissions and app_auth_profile_slug for an authorized app selection. Perform available setup through the SDK before asking the user to act. Use only returned setup_url/connect_url/install_url links; never invent Lobu routes. Explain the remaining human step, follow resume_call only when required, and verify completion_check. After auth is complete, create a feed only if needed and either schedule or trigger it; connect() alone syncs nothing.",
		access: "write",
		example:
			"const c = await client.connections.connect({ connector_key: 'rss' }); // c.connection_id",
		usageExample: `// Three-hop: connect() creates the connection, feeds.create() defines the
// sync target, and feeds.trigger() collects now. The feed can instead carry a
// schedule. Use the returned connection_id with a connector-declared feed_key
// (search_sdk '<connector>' lists the feed keys, e.g. rss → 'articles').
export default async (_ctx, client) => {
  const c = await client.connections.connect({ connector_key: 'rss' });
  // Auth-none connectors are active immediately; auth-gated ones return a
  // connect_url / pending_auth for the user to finish first.
  // The feed's config keys come from the connector's feeds_schema — inspect it
  // via client.catalog.listInstalled({ kinds: ['connectors'] }) (each entry's
  // detail.feeds_schema[feed_key]) if you're unsure what to pass. For rss's
  // 'articles' feed that's { feed_urls: [...] }.
  const { feed } = await client.feeds.create({
    connection_id: c.connection_id,
    feed_key: 'articles',
    config: { feed_urls: ['https://example.com/feed.xml'] },
  });
  return client.feeds.trigger({ feed_id: feed.id });
};`,
	},
	"connections.setupOptions": {
    summary: "Discover verified managed OAuth, hosted cloud chat, and local setup before requesting app credentials. Read-only; returned options are not connected accounts. cloud_status unavailable means discovery failed, not that no offer exists. Open the returned URL for human consent and follow its local bootstrap instructions. On account-scoped MCP first select an authorized workspace with client.org, unless the session has a single granted workspace.",
    access: "read",
    signature: "connections.setupOptions(input: { connector_key: string }): Promise<ConnectionSetupOptions>",
    example: "await client.connections.setupOptions({ connector_key: 'google.gmail' });",
  },
	"connections.connectManaged": {
		summary:
			"Run against the cloud runtime with a live managed OAuth offer from organizations.list. On account-scoped /mcp, first select an authorized home workspace with const home = await client.org(homeSlug), then call home.connections.connectManaged (a session with a single granted workspace may call client.connections.connectManaged directly). The lender org belongs in managed_by_org; the caller does not join it and it does not need to be selectable by this MCP authorization. Validates the live offer and returns a consent URL plus the grant's `slug`. The cloud keeps only the caller-owned consent grant with zero feeds. Call again with the same arguments to check progress (status 'active' means ready), then declare the local connection with `managedBy: { org: <managed_by_org>, connectionSlug: <slug> }` and run `lobu apply` so data access runs locally.",
		access: "write",
		signature:
			"connections.connectManaged(input: { managed_by_org: string; connector_key: string; display_name?: string; slug?: string; config?: object }): Promise<unknown>",
		example:
			"await client.connections.connectManaged({ managed_by_org: '<organizations.list offer>', connector_key: 'google.gmail' });",
	},
	"connections.update": {
		summary:
			"Update a connection's config, auth profile, status, slug, or device binding. The label field is `display_name` (not `name`). `config` merges into the stored config by default; pass `replace_config: true` alongside it to store exactly the object you send. `device_worker_id` reassigns which device runs this connection; null moves it back to the server (serverless), which the connector must not require a capability for. `visibility` ('org' | 'private') shares the connection with the workspace or makes it creator-only; only the connection's creator may change it, and personal-credential connections cannot be shared.",
		access: "write",
		signature:
			"connections.update(input: { connection_id: number; display_name?: string; slug?: string; status?: string; agent_id?: string | null; auth_profile_slug?: string | null; app_auth_profile_slug?: string | null; config?: object; entity_ids?: number[]; device_worker_id?: string | null; replace_config?: boolean; visibility?: 'org' | 'private' }): Promise<unknown>",
		example:
			"await client.connections.update({ connection_id: 42, display_name: 'Team calendar' });",
	},
	"connections.delete": {
		summary: "Delete a connection.",
		access: "admin",
		signature:
			"connections.delete(connection_id: number): Promise<unknown> // or connections.delete({ connection_id })",
		example: "await client.connections.delete(42);",
	},
	"connections.reauthenticate": {
		summary:
			"Recover an existing connection using its bound OAuth app. Pass requested_scopes for additional permissions; existing grants remain usable until successful consent. Unfinished OAuth setup without an account profile returns action:'connect', status:'pending_auth', connect_url, connect_token, and expires_at. Return the exact connect_url to the user with the requested permissions, then refresh operations.listAvailable. Interactive pairing returns auth_run_id.",
		access: "write",
		signature:
			"connections.reauthenticate(connection_id: number, options?: { requested_scopes?: string[] }): Promise<unknown> // or connections.reauthenticate({ connection_id }, options)",
		example: "await client.connections.reauthenticate(42);",
	},
	"connections.test": {
		summary:
			"Check a connection's authentication and readiness: OAuth token validity/expiry, env/app-auth presence, or device/connector availability without reading source content. Successful verification restores readiness but does not resume paused feeds.",
		access: "external",
		enforcedTier: "admin",
		signature:
			"connections.test(connection_id: number): Promise<unknown> // or connections.test({ connection_id })",
		example: "await client.connections.test(42);",
	},
	"connections.installConnector": {
		summary:
			"Enable a reviewed catalog connector with connector_id, or install a connector definition from exactly one explicit source (source_url | source_uri | source_code | mcp_url). Organization-local: if the key is already installed for this org the active definition is updated in place (prior versions stay retained for rollbackConnectorVersion); the global catalog is never modified. To change an existing connector's source, prefer validateConnectorSource then updateConnectorSource.",
		access: "admin",
		signature:
			"connections.installConnector(input: { connector_id?: string; source_url?: string; source_uri?: string; source_code?: string; compiled_code?: string; source_files?: { entrypoint: string; files: Record<string, string> }; dependencies?: Record<string, string>; compiled?: boolean; mcp_url?: string; auth_values?: Record<string, string> }): Promise<unknown>",
		example:
			"await client.connections.installConnector({ connector_id: 'google.gmail' });",
	},
	"connections.uninstallConnector": {
		summary: "Uninstall a connector definition.",
		access: "admin",
		signature:
			"connections.uninstallConnector(connector_key: string): Promise<unknown> // or connections.uninstallConnector({ connector_key })",
		example: "await client.connections.uninstallConnector('rss');",
	},
	"connections.getConnectorSource": {
		summary:
			"Read the installed source for a connector in this organization (organization-local): the active (or a specific retained) version's source_code/source_path, source_files and exact dependencies (source_complete indicates retained author files), its code hash, and the retained version history usable with rollbackConnectorVersion.",
		access: "admin",
		signature:
			"connections.getConnectorSource(input: { connector_key: string; version?: string }): Promise<unknown>",
		example:
			"const src = await client.connections.getConnectorSource({ connector_key: 'google.gmail' });",
	},
	"connections.validateConnectorSource": {
		summary:
			"Compile connector source and return extracted metadata or compiler diagnostics WITHOUT persisting anything — the safe preflight before updateConnectorSource. Returns { valid: false, diagnostics } on compile/metadata failure; on success reports the extracted key/name/version, whether that key is installed in this org, and whether the version collides with a retained version.",
		access: "admin",
		signature:
			"connections.validateConnectorSource(input: { source_code: string; compiled_code?: string; source_files?: { entrypoint: string; files: Record<string, string> }; dependencies?: Record<string, string>; compiled?: boolean }): Promise<unknown>",
		example:
			"const check = await client.connections.validateConnectorSource({ source_code });",
	},
	"connections.updateConnectorSource": {
		summary:
			"Replace an installed connector's source (organization-local; never the global catalog). The source's definition.key must equal connector_key and definition.version must be bumped when the code changes — the prior version stays retained for rollbackConnectorVersion. Existing connections, feeds, and credentials stay attached. Pass expected_version for an optimistic concurrency check.",
		access: "admin",
		signature:
			"connections.updateConnectorSource(input: { connector_key: string; source_code: string; compiled_code?: string; source_files?: { entrypoint: string; files: Record<string, string> }; dependencies?: Record<string, string>; compiled?: boolean; expected_version?: string }): Promise<unknown>",
		example:
			"await client.connections.updateConnectorSource({ connector_key: 'google.gmail', source_code, expected_version: '1.4.2' });",
	},
	"connections.rollbackConnectorVersion": {
		summary:
			"Re-activate a previously installed version of a connector in one operation (organization-local). The retained code is re-validated before the definition flips; existing connections and feeds stay attached. List retained versions with getConnectorSource.",
		access: "admin",
		signature:
			"connections.rollbackConnectorVersion(input: { connector_key: string; version: string }): Promise<unknown>",
		example:
			"await client.connections.rollbackConnectorVersion({ connector_key: 'google.gmail', version: '1.4.2' });",
	},
	"connections.toggleConnectorLogin": {
		summary: "Enable/disable the login-with-connector flow.",
		access: "admin",
	},
	"connections.updateConnectorAuth": {
		summary: "Update org-wide auth config for a connector.",
		access: "admin",
	},
	"connections.updateConnectorDefaultConfig": {
		summary: "Update a connector definition's default connection config.",
		access: "admin",
	},

	// operations
	"operations.manage": {
		summary: "Raw manage_operations action wrapper. Prefer named methods.",
		access: "external",
		enforcedTier: "write",
	},
	"operations.listActivity": {
		summary: "Read the workspace history feed: notifications and recent runs. For tasks, a work plate, or what-next / what next, read recent evidence here alongside entities.list and automations.list. For external Automation work due to you, use automations.listDue; for unread messages, notifications.list({ unread_only: true }). kinds: [\"source_changes\"] discovers captured-source subscriptions to read with knowledge.read. Reading does not claim, renew, or acknowledge anything. agent_id is a display filter, not identity.",
		access: "read",
	},
	"operations.listAvailable": {
		summary:
			"Search declared connector capabilities, including disconnected connectors. Pass connection_id to list the operations declared by that connection's connector with that connection's per-target readiness (errors if the connection is not visible); connector_key/query/kind filter the wider catalog. Returns readiness plus every visible execution target; backend configuration is never exposed. Each target's `limits` lists the usage limits that apply to it: `on_exceed` is 'deny' (calls are refused when full) or 'log', and a 'deny' limit says whether it is `exhausted` and when it resets (`reset_at`).",
		access: "read",
	},
	"operations.execute": {
		summary:
			"Execute a connector action. OBJECT signature: execute({ connection_id: number, operation_key: string, input?: object, idempotency_key?: string, background?: boolean, automation_source?: { automation_id: number, run_id: number } }). connector_key is not accepted. operation_key is an opaque manifest identifier: copy it exactly from operations.listAvailable and never derive it from the display name. A durable idempotency_key replays the original run instead of repeating the external request: always pass one for a non-idempotent action (a send, post or payment), and after a timeout or lost response retry with the SAME key and input, or read operations.getRun(run_id). A new key repeats the action; use one only when next_action says the run never started. For device work, background: true returns run_id promptly and survives SDK deadlines; read operations.getRun(run_id) later or explicitly operations.cancel(run_id). Approval and queue expiry still apply. A run held by a workspace check returns status 'pending_check' with run_id, a rule note, and expires_at. Direct MCP clients must show the user what will happen along with the rule note and wait for their explicit confirmation before calling operations.confirm. Managed agents and Automations evaluate the rule note themselves and confirm with a one-sentence reason if the action satisfies it. Cancel with operations.cancel if the rule is not met or the user declines; confirm or cancel before expires_at. A foreground run that fails or times out throws, and the error's details hold the failed result (run_id, error_message, failure_fingerprint, next_action, and any output the action reported), so catch it and read error.details.output instead of parsing the message. Follow next_action: after a timeout it says whether the action may already have taken effect, so read it before running the action again. When a person must act, details.fix identifies who can help and may include a link to give them. The uncaught run_sdk error also exposes fix. failure_fingerprint is the failure's issue grouping key to cite in an issue report; left uncaught, the run_sdk result's error.details carries the same value. A call a usage limit refuses throws with code RATE_LIMITED and details.retry_at (reason 'quota_exhausted'); it never ran, so retry after retry_at with a new idempotency_key, because the same key replays the refusal.",
		access: "external",
		enforcedTier: "write",
		cost: "expensive",
		example:
			"await client.operations.execute({ connection_id: 42, operation_key: 'create_issue', input: { title: 'Follow up' } });",
	},
	"operations.listRuns": {
		summary:
			"List past operational runs. Filters: run_types, connector_key, operation_key, connection_id(s), feed_ids, automation_ids, status, created_after/created_before. Chat-message transport runs (streaming deltas) are excluded by default — pass run_types: ['chat_message'] for the low-level trace view.",
		access: "read",
		example:
			"await client.operations.listRuns({ connector_key: 'github', status: 'failed', created_after: '2026-07-01T00:00:00Z' });",
	},
	"operations.getRun": {
		summary: "Get a single run by id. A run a usage limit refused reads status 'cancelled' with reason 'quota_exhausted', error_code 'RATE_LIMITED' and `retry_at`: execute again after `retry_at` with a new idempotency_key, because the same key replays the refusal.",
		access: "read",
		signature:
			"operations.getRun(run_id: number): Promise<unknown> // or operations.getRun({ run_id })",
		example: "const run = await client.operations.getRun(123);",
	},
	"operations.cancel": {
		summary: "Cancel your connector operation or withdraw your pending approval proposal, or any of them as a workspace administrator. Stops future claims/results and signals a running worker on its next heartbeat. A withdrawn proposal or check settles as withdrawn, never as a human rejection. Existing external effects are not undone.",
		access: "write",
		signature: "operations.cancel(run_id: number): Promise<unknown>",
	},
	"operations.confirm": {
		summary:
			"Confirm an operation run held by a workspace check (execute returned status 'pending_check'). Direct MCP clients must first show the user what will happen along with the rule note and receive their explicit confirmation. Managed agents and Automations evaluate the rule note themselves and confirm if the action satisfies it; otherwise cancel and adjust the request. Pass one sentence recording why the action meets the rule; it is recorded with the run. Only the requester can confirm, only before expires_at, and only with the held input: to change the input, cancel and execute again. The policy is re-read first: if it now requires human approval, the run is withdrawn (reason 'policy_changed') and execute must be called again. Returns the same result as execute.",
		access: "write",
		signature: "operations.confirm(input: { run_id: number; statement: string }): Promise<unknown>",
		example:
			"await client.operations.confirm({ run_id: 123, statement: 'The recipient is the customer the user named, and no figures are included.' });",
	},
	"operations.approve": {
		summary: "Approve a pending run that required human approval.",
		access: "write",
	},
	"operations.reject": {
		summary: "Reject a pending run.",
		access: "write",
	},

	// feeds
	"feeds.manage": {
		summary: "Raw manage_feeds action wrapper. Prefer named methods.",
		access: "external",
		enforcedTier: "admin",
	},
	"feeds.list": {
		summary:
			"List data-sync feeds. `status` filters by lifecycle (active|paused); `health` filters active feeds on non-paused connections by runtime health ('failing' = last sync failed or consecutive failures, 'healthy' = otherwise) — use it to find active-but-failing feeds the status filter cannot surface. Paused feeds and feeds on paused connections are excluded. Result carries `total` and `has_more`.",
		access: "read",
		signature:
			"feeds.list(input?: { connection_id?: number; status?: 'active' | 'paused'; health?: 'healthy' | 'failing'; feed_ids?: number[]; entity_id?: number; limit?: number; offset?: number }): Promise<unknown>",
	},
	"feeds.get": {
		summary:
			"Get feed metadata and recent sync runs without querying its source. Search local knowledge with knowledge.search; query source-backed feeds explicitly with feeds.readMany.",
		access: "read",
		signature:
			"feeds.get(input: { feed_id: number }): Promise<unknown>",
		example: "const feed = await client.feeds.get({ feed_id: 42 });",
	},
	"feeds.readMany": {
		summary:
			"Explicitly query several source-backed feeds in parallel. Each read has its own query, sort, limit, and opaque cursor; sources are deadline-bounded and fail independently. Sequence feeds sharing one recovery-enabled browser account: competing reads fail without taking ownership. A BROWSER_INTERRUPTED result may include an expiring recovery_id. After authorized browser recovery or human completion, pass it once with the identical original read request for a fresh expected-account read on the retained tab. A recovery_id does not override policy or an agent's stop instructions.",
		access: "read",
		signature:
			"feeds.readMany(input: { reads: Array<{ feed_id: number; query?: string; sort?: { column: string; order: 'asc' | 'desc' }; limit?: number; cursor?: string; recovery_id?: string }>; timeout_ms?: number }): Promise<unknown>",
		example:
			"const feeds = await client.feeds.readMany({ reads: [{ feed_id: 42, query: 'urgent', limit: 25 }, { feed_id: 43 }] });",
	},
	"feeds.create": {
		summary:
			"Create a configured feed for a connection. Its connector-declared operations decide whether it can sync, read from the source, or do both. A syncable feed has no cron unless `schedule` is set; call feeds.trigger to sync immediately. Needs the `connection_id` from connections.connect and a connector-declared `feed_key` (search_sdk '<connector>' lists the keys, e.g. rss → 'articles'). Pass connector-specific settings in `config`.",
		access: "admin",
		signature:
			"feeds.create(input: { connection_id: number; feed_key: string; display_name?: string; entity_ids?: number[]; config?: object; schedule?: string | null; timezone?: string }): Promise<unknown>",
		example:
			"await client.feeds.create({ connection_id: 42, feed_key: 'articles', config: { feed_urls: ['https://example.com/feed.xml'] } });",
	},
	"feeds.update": {
		summary: "Update a feed.",
		access: "admin",
		signature:
			"feeds.update(input: { feed_id: number; display_name?: string; status?: 'active' | 'paused'; entity_ids?: number[]; config?: object; replace_config?: boolean; schedule?: string | null; timezone?: string | null }): Promise<unknown>",
	},
	"feeds.delete": {
		summary: "Delete a feed.",
		access: "admin",
		example: "await client.feeds.delete({ feed_id: 42 });",
	},
	"feeds.trigger": {
		summary:
			"Trigger an immediate sync for a feed (external side-effect). Pass dry_run: true to execute the connector for real but persist nothing — no events, entities or attachments, and the feed's checkpoint and sync state do not move; the run executes asynchronously, and once it completes a capped preview of what would have been ingested is on its dry_run_preview, readable via feeds.get. Use it to test a feed's config or credentials without writing to the workspace. Two limits: it cannot undo side effects the connector causes UPSTREAM (marking a message read, etc.), and it occupies the feed's single active-sync slot while it runs.",
		access: "external",
		enforcedTier: "admin",
		signature:
			"feeds.trigger(input: { feed_id: number; dry_run?: boolean }): Promise<unknown>",
		example:
			"await client.feeds.trigger({ feed_id: 42 });\n// Validate without writing anything; read the preview via feeds.get once the run completes:\nawait client.feeds.trigger({ feed_id: 42, dry_run: true });",
	},
	"feeds.recollect": {
		summary:
			"Re-collect a feed from scratch: clear its sync cursor so the next sync starts over. Collected events are kept (re-collected items dedupe on origin_id); status, schedule and failure state are unchanged, and the source acknowledgment (source_ack) is preserved. Refused while the feed has an active sync run. Does not start a sync; call feeds.trigger afterwards or wait for the schedule.",
		access: "admin",
		signature: "feeds.recollect(input: { feed_id: number }): Promise<unknown>",
		example:
			"await client.feeds.recollect({ feed_id: 42 });\nawait client.feeds.trigger({ feed_id: 42 });",
	},

	// inferenceProviders
	"inferenceProviders.list": {
		summary:
			"List this workspace's inference providers and health metadata, without credentials.",
		access: "read",
		signature:
			"inferenceProviders.list(): Promise<{ providers: InferenceProviderListItem[] }>",
	},
	"inferenceProviders.create": {
		summary:
			"Create an org-shared API-key inference provider. No model is seeded: pass `capabilities.text.model` (an id from the provider's live model list) to make it runnable; the first runnable provider becomes the org default. OAuth sign-in stays on the interactive settings page.",
		access: "admin",
		signature:
			"inferenceProviders.create(input: { slug: string; kind: string; apiKey: string; displayName?: string; capabilities?: InferenceCapabilities }): Promise<{ provider: InferenceProviderSummary & { isDefault: boolean } }>",
	},
	"inferenceProviders.update": {
		summary:
			"Rename a provider. Omitted or blank displayName preserves its name; slug and kind are immutable.",
		access: "admin",
		signature:
			"inferenceProviders.update(input: { slug: string; displayName?: string }): Promise<{ provider: InferenceProviderSummary }>",
	},
	"inferenceProviders.setDefault": {
		summary:
			"Select the org default. Requires a configured text model and an org-shared API key; personal OAuth providers cannot become the org default.",
		access: "admin",
		signature:
			"inferenceProviders.setDefault(input: { slug: string }): Promise<{ success: true; slug: string; isDefault: true }>",
	},
	"inferenceProviders.setCapability": {
		summary:
			"Replace one text, image, stt or tts capability block; other modalities are preserved. Blocks accept base_url, model and models_endpoint. An empty block clears that modality's configuration.",
		access: "admin",
		signature:
			"inferenceProviders.setCapability(input: { slug: string; modality: 'text' | 'image' | 'stt' | 'tts'; block: InferenceCapabilityBlock }): Promise<{ provider: InferenceProviderSummary }>",
	},
	"inferenceProviders.rotateKey": {
		summary:
			"Rotate a provider's API key in the existing vault. Never returns or audits the key value; OAuth credentials require interactive sign-in.",
		access: "admin",
		signature:
			"inferenceProviders.rotateKey(input: { slug: string; value: string }): Promise<{ success: true }>",
	},
	"inferenceProviders.delete": {
		summary:
			"Soft-delete an inference provider and promote the oldest surviving runnable provider if it was the default. Does not revoke a personal OAuth grant from a headless call.",
		access: "admin",
		signature:
			"inferenceProviders.delete(input: { slug: string }): Promise<{ success: true }>",
	},

	// authProfiles
	"authProfiles.manage": {
		summary: "Raw manage_auth_profiles action wrapper. Prefer named methods.",
		access: "external",
		enforcedTier: "admin",
	},
	"authProfiles.list": {
		summary: "List reusable auth profiles.",
		access: "read",
		signature:
			"authProfiles.list(input?: { connector_key?: string; provider?: string; profile_kind?: 'env' | 'oauth_app' | 'oauth_account' | 'browser_session' }): Promise<unknown> // not paginated",
	},
	"authProfiles.get": {
		summary:
			"Get an auth profile by slug. Returns the sanitized serialization only — never raw credentials or auth_data.",
		access: "read",
		signature:
			"authProfiles.get(auth_profile_slug: string): Promise<unknown> // or authProfiles.get({ auth_profile_slug })",
		example: "await client.authProfiles.get('google-calendar-account');",
	},
	"authProfiles.test": {
		summary: "Test auth-profile credentials.",
		access: "external",
		enforcedTier: "admin",
		signature:
			"authProfiles.test(auth_profile_slug: string): Promise<unknown> // or authProfiles.test({ auth_profile_slug })",
		example: "await client.authProfiles.test('google-calendar-account');",
	},
	"authProfiles.create": {
		summary: "Create an auth profile. For an OAuth account, use app_auth_profile_slug to choose the app and requested_scopes for optional permissions. Give the user only the exact returned connect_url for human consent; keep client secrets in the browser app-configuration form.",
		access: "write",
	},
	"authProfiles.update": {
		summary:
			"Update an auth profile. Set reconnect=true on an OAuth-account profile to issue a fresh connect_url. Use app_auth_profile_slug for an unbound account; an existing grant retains its bound app.",
		access: "write",
		signature:
			"authProfiles.update(input: { auth_profile_slug: string; app_auth_profile_slug?: string; display_name?: string; slug?: string; credentials?: Record<string, string>; auth_data?: Record<string, unknown>; requested_scopes?: string[]; status?: string; reconnect?: boolean }): Promise<unknown>",
		example:
			"await client.authProfiles.update({ auth_profile_slug: 'google-calendar-account', reconnect: true });",
	},
	"authProfiles.delete": {
		summary: "Delete an auth profile.",
		access: "admin",
		signature:
			"authProfiles.delete(auth_profile_slug: string, options?: { force?: boolean }): Promise<unknown> // or authProfiles.delete({ auth_profile_slug })",
		example: "await client.authProfiles.delete('google-calendar-account');",
	},

	// classifiers
	"classifiers.manage": {
		summary: "Raw manage_classifiers action wrapper. Prefer named methods.",
		access: "admin",
	},
	"classifiers.list": {
		summary: "List classifier templates.",
		access: "read",
		signature:
			"classifiers.list(input?: { entity_id?: number; status?: string }): Promise<unknown> // not paginated",
	},
	"classifiers.create": {
		summary:
			"Create a classifier (a label schema). Requires `slug`, `name`, `attribute_key`, and `attribute_values`. `attribute_values` is an OBJECT keyed by value slug — each entry needs a `description` and may carry `examples` (string array), not a flat list. Labels are then written with `classifiers.classify`.",
		access: "admin",
		signature:
			"classifiers.create(input: { slug: string; name: string; attribute_key: string; attribute_values: Record<string, { description: string; examples?: string[] }>; entity_id?: number; description?: string; created_by?: string }): Promise<unknown>",
		example:
			"await client.classifiers.create({ slug: 'sentiment', name: 'Sentiment', attribute_key: 'sentiment', attribute_values: { positive: { description: 'Positive tone', examples: ['Great work!'] } } });",
	},
	"classifiers.delete": {
		summary: "Delete a classifier.",
		access: "admin",
		example: "await client.classifiers.delete({ classifier_id: 42 });",
	},
	"classifiers.classify": {
		summary:
			"Write labels on one or many content records (single or batch); the only way labels are written. An Automation labels events by reading them and calling this. When omitted, `source` defaults to 'user' for a person and 'llm' for an Automation or agent; Automations and agents cannot write 'user' labels. Only 'user' labels are manual, and they win at read time. `confidence` is 0..1; omitted or null leaves an 'llm' label unscored and defaults a 'user' label to 1. `value: null` removes your label. The classifier is addressed by `classifier_slug` (a string — NOT the numeric `classifier_id` other CRUD methods use).",
		access: "admin",
		signature:
			"classifiers.classify(input: { classifier_slug: string; content_id?: number; value?: string | null; confidence?: number | null; reasoning?: string; classifications?: Array<{ content_id: number; value: string | null; confidence?: number | null; reasoning?: string }>; source?: 'llm' | 'user' }): Promise<unknown>",
		example:
			"await client.classifiers.classify({ classifier_slug: 'sentiment', classifications: [{ content_id: 101, value: 'positive', confidence: 0.9 }] });",
	},

	// skills
	"skills.manage": {
		summary: "Raw manage_skills action wrapper. Prefer named methods.",
		access: "admin",
	},
	"skills.list": {
		summary:
			"List the workspace skill library, ordered by (sort_order, name). Archived skills only with include_archived.",
		access: "read",
		signature:
			"skills.list(input?: { include_archived?: boolean; cursor?: string; limit?: number }): Promise<{ items: WorkspaceSkill[]; next_cursor: string | null }>",
		example: "await client.skills.list({ limit: 20 });",
	},
	"skills.get": {
		summary: "Get one skill by id, or an unarchived skill by name. Pass exactly one.",
		access: "read",
		signature: "skills.get(input: { id?: string; name?: string }): Promise<{ skill: WorkspaceSkill }>",
		example: "await client.skills.get({ name: 'release-notes' });",
	},
	"skills.put": {
		summary:
			"Create a skill (omit id, expected_revision 0) or replace one (its id and current revision; a stale revision is a 409). The whole skill is replaced: omitted applies_to means everyone, enabled true, sort_order 0. Names are fixed once created. An agent principal is held for approval when a skill_config rule asks. Requires admin tier + skill_config create/update.",
		access: "admin",
		signature:
			"skills.put(input: { skill: { name: string; description: string; content: string; provenance?: string; applies_to?: SkillSubject[]; enabled?: boolean; sort_order?: number }; id?: string; expected_revision: number }): Promise<{ skill: WorkspaceSkill } | { status: 'pending_approval'; run_id: number; event_id: number; message: string; proposal: object }>",
		example:
			"await client.skills.put({ skill: { name: 'release-notes', description: 'Draft release notes', content: '# Release notes\\n...', applies_to: [{ principal_kind: 'agent', principal_id: 'writer' }] }, expected_revision: 0 });",
	},
	"skills.archive": {
		summary:
			"Archive a skill at its current revision (a stale revision is a 409). Requires admin tier + skill_config delete.",
		access: "admin",
		signature:
			"skills.archive(input: { id: string; expected_revision: number }): Promise<{ skill: WorkspaceSkill } | { status: 'pending_approval'; run_id: number }>",
		example: "await client.skills.archive({ id: skill.id, expected_revision: skill.revision });",
	},
	"skills.installFromCatalog": {
		summary:
			"Add a catalog skill (catalog.listCatalog kinds ['skills']) to the library with provenance = its catalog id. applies_to defaults to everyone. Requires admin tier + skill_config create.",
		access: "admin",
		signature:
			"skills.installFromCatalog(input: { catalog_id: string; applies_to?: SkillSubject[] }): Promise<{ skill: WorkspaceSkill } | { status: 'pending_approval'; run_id: number }>",
		example: "await client.skills.installFromCatalog({ catalog_id: 'bundled/lobu' });",
	},

	"views.manage": {
		summary: "Raw manage_views action wrapper. Prefer named methods.",
		access: "admin",
	},
	"views.get": {
		summary:
			"Get one view's metadata + source by key. Params: { key }. Metadata only in list; get adds source_code.",
		access: "read",
		signature:
			"views.get(input: { key: string }): Promise<unknown>",
		example:
			"await client.views.get({ key: 'pipeline' });",
	},
	"views.set": {
		summary:
			"Store a view, the authored surface for interactive pages and dashboards: a React module (@lobu/views) upserted by the key it declares. Inspect available native entity/event pages, views.list/get and project components first; honor user designs and existing overrides, and reuse what fits. Reuse UI from the top down: configure the largest suitable surface or component first (segment, filters, search, preset and layout), then compose its exported parts and shared controls only for concrete unmet requirements, then smaller primitives. Write custom UI only for the remaining gap and explain why the larger options do not fit. Verify current exports and host compatibility; native renderer components are not automatically React imports. Surface missing exports rather than inventing an API or copying the native implementation. Discover reusable UI with search_sdk('@lobu/views/components') or a component name. Import from @lobu/views/components: EntityCollection({entityType, preset?, selection?, layout?, allowedLayouts?, controls?, onOpenRecord?}) for a type's native collection as on its /<type> page (saved filters, search, filter chips, segment, table/board, record peek; read-only, visiting-user reads, invalid selection or unknown/viewer preset renders an error, plain table on hosts without native components); EntityListPage(title, table? or children) for complete lists over rows you read; DataTable(columns, rows, keyOf) for SQL/TypeScript rows; EntityRecordPage(entity, owner, schema?) for records; EntityTableView, RecordSpecSheet, SchemaValue and EntityAvatar for smaller pieces. SchemaGraph() draws the visiting user’s live workspace schema read-only on the native graph canvas. SchemaGraph({schema}) draws a supplied SchemaSpec; add base: 'workspace' for proposal vs live, or base: another spec for snapshot vs snapshot. SchemaSpec is { entityTypes: [{slug, name?, description?, metadata_schema?, event_kinds?}], relationshipTypes: [{slug, name?, metadata_schema?, rules: [{source_entity_type_slug, target_entity_type_slug}]}] }. Specs are full snapshots, not patches. Added/removed/changed types are marked with metadata-field, event-kind and rule details; existing entity types open native pages, proposals stay in place. It never edits or applies schema. Leaf names match entitySchema inputs: compose entity_types/relationship_types list results with listRules by relationship_type_id; apply later using createType/createRelType (name required) and addRule separately. AutomationReference, AgentReference and ConnectorReference resolve saved identity with mode: live, mounted workspace and saved ID/key. AutomationDefinition({value}), AgentDefinition({value}) and ConnectorDefinition({value}) render complete supplied definition objects read-only, including nested settings, using native product bodies. They perform no fetching, code execution, saving or approval. For changes, compose existing Tabs with Current / Proposed panels (default Proposed), using the same Definition component for each; JsonDiff(before, after) is optional technical detail. Label authored snapshots as previews; keep writes on existing guarded actions/native reviews. No proposal endpoint is needed to render a change. Page and definition bodies are controlled; references use visiting-user permission checks. Structured reads use useQuery(tool(\"manage_entity\", {action: \"list\", entity_type, ...})); do not embed SDK TypeScript strings in a view. useHost().openRecord({entity_id, entity_type?}, {mode: 'peek'}) opens native record details, with a page fallback on other hosts; theme follows live host context. Mutations use declared useAction intents, never run_sdk. The runtime kit also provides Card, DataTable, FilterBar, SearchField, SelectField, BarChart, LineChart, PieChart, Sparkline, Link, LoadingState (skeleton lines), Skeleton (a pulsing block sized like the content it stands for), EmptyState, ErrorState, TruncatedNotice and formatCompact. These are defaults: compose, wrap or replace them with custom React components for specialized UX. Read Custom Views in /api/skill/lobu on the selected runtime for the full contract. Use views when exploration helps: linked charts, filters, drilldowns and Canvas/SVG; bundle extra npm libraries through the CLI, with no runtime CDN or fetch. Compiles source_code server-side unless compiled_code is supplied. Params: { source_code, compiled_code?, source_files?, dependencies?, last_writer? }. Supply source_files and dependencies together (use {} for local-only files); source_code is still required and must equal source_files.files[source_files.entrypoint]. The module is the only declaration: it must `export const view = defineView({ key, name?, description?, attach, params?, actions? })` written out as a literal (no variables, spreads or ${} templates; the server reads it without running the module) and default-export the component. attach lists the pages the view appears on, one per entry: { record: '<type>', id? } is a card on each record page of the type (or one pinned record) that opens fullscreen in the peek, { collection: '<type>', when? } a tab on the type's list page, { workspace: true } a top-level workspace page at /<key> (its key must not equal an entity type slug), and { event: '<kind>', type? } one event's page at /events/<id>/-/views/<key> and its peek (read it with read_knowledge({ content_ids: [scope.event] }) and select that exact ID from the returned lineage). Workspace attachment alone does not render events. Event attachments match semantic_type, not metadata schema names; use a dedicated registered kind rather than generic summary. One view may list several pages and branch on useScope(); event scope must stay on scope.event, never fall back to the latest event or a date param. The view reads useHost().displayMode ('inline' card or 'fullscreen') to choose a summary or the full rendering; params are typed URL params ({ type, default?, filter? }; a param with filter: { label, options? } is offered in the host's filter bar above the view and shows its value as a chip), read with `const [params, setParams] = useParams()`. actions map names to the event kind each emits. Preserve readable fallback content and verify each attached page/peek, narrow sizing, interactions, errors and truncation; compilation alone is not UI proof. Every set is browser-validated against the installed runtime before storage; invalid rendering returns 422, unavailable validation returns 503, and a concurrent save returns 409, preserving the saved view. Identical validated content (source, declaration, compiled bundle, retained files and dependencies) avoids a write (written:false) but still requires the validator.",
		access: "admin",
		signature:
			"views.set(input: { source_code: string; compiled_code?: string; source_files?: { entrypoint: string; files: Record<string, string> }; dependencies?: Record<string, string> }): Promise<unknown>",
		example:
			"await client.views.set({ source_code: `import { defineView, tool, useQuery } from '@lobu/views';\nimport { EntityListPage, DataTable } from '@lobu/views/components';\nexport const view = defineView({ key: 'pipeline', name: 'Pipeline', attach: [{ collection: 'deal' }] });\nexport default function Pipeline() {\n  const deals = useQuery(tool('manage_entity', { action: 'list', entity_type: 'deal', limit: 100 }));\n  return <EntityListPage title=\"Pipeline\" loading={deals.loading} error={deals.error} onRetry={deals.refetch}><DataTable columns={[{ key: 'name', header: 'Name' }]} rows={deals.data?.entities ?? []} keyOf={r => r.id ?? r.slug} loading={deals.loading} error={deals.error} onRetry={deals.refetch} />{deals.data?.metadata.has_more && <p>More records are available; add pagination.</p>}</EntityListPage>;\n}` });",
	},
	"views.list": {
		summary:
			"List every view's metadata (never bundles or sources). Takes no params.",
		access: "read",
		signature:
			"views.list(): Promise<unknown>",
		example:
			"await client.views.list({});",
	},
	"views.remove": {
		summary:
			"Delete a view by key. Params: { key }.",
		access: "admin",
		signature:
			"views.remove(input: { key: string }): Promise<unknown>",
		example:
			"await client.views.remove({ key: 'pipeline' });",
	},

	"views.getNavigation": {
		summary:
			"Read workspace navigation and default landing pages. Returns { revision, config?, sections, memberHomeHref?, publicHomeHref? }. Members get memberHomeHref when their workspace entry view resolves. publicHomeHref is the signed-out destination for a public workspace. Sections contain only links this caller can open. Owners and admins with admin access also get the stored config (null for automatic navigation). Preserve that config when editing and pass revision to setNavigation.",
		access: "read",
		signature: "views.getNavigation(): Promise<unknown>",
		example: "const nav = await client.views.getNavigation();",
	},
	"views.setNavigation": {
		summary:
			"Replace workspace navigation atomically with { expected_revision, config }. Set config.memberHomeViewKey to a workspace view key to open it by default for members. Omit it for standard Home. publicHomeViewKey independently selects a public workspace's signed-out landing page. Both require a view attached to the workspace. Neither changes access. Preserve existing settings and sections. A null config resets to automatic navigation (all workspace views). An empty sections array hides custom entries. The document is { schemaVersion: 1, memberHomeViewKey?, publicHomeViewKey?, sections: [{ id, label?, placement?, items: [{ id, label?, icon?, target?, children? }] }] }. A target is { kind: 'view', key, scope?, params? } | { kind: 'collection', entityType } | { kind: 'record', entityId } | { kind: 'link', href } (workspace-relative path or https URL). An item without a target is a labeled group. With both, the label opens the target and children expand separately. Use unique ids, up to 32 levels, 100 sections, 5000 items and 1 MiB. Every target must resolve on save (400). On a stale revision (409), read again and reapply.",
		access: "admin",
		signature:
			"views.setNavigation(input: { expected_revision: number; config: NavigationConfig | null }): Promise<unknown>",
		example:
			"const { revision, config } = await client.views.getNavigation();\nconst nav = config ?? { schemaVersion: 1, sections: [{ id: 'work', items: [{ id: 'pipeline', target: { kind: 'view', key: 'pipeline' } }] }] };\nawait client.views.setNavigation({ expected_revision: revision, config: { ...nav, memberHomeViewKey: 'pipeline' } });",
	},

	// metrics — governed measures (prefer over client.query / query_sql)
	"metrics.list": {
		summary:
			"Discover governed declared and SQL-derived business metrics such as spend or net worth, with available measures, dimensions, and segments. Keyword-search with `q`, then call `metrics.query`.",
		access: "read",
		signature:
			"metrics.list(input?: { entity_type?: string; q?: string }): Promise<unknown> // not paginated",
		example:
			"const { entity_types } = await client.metrics.list({ q: 'net worth' });",
		usageExample: `// Discover governed measures before running one.
export default async (_ctx, client) => {
  const { entity_types } = await client.metrics.list({ entity_type: 'company' });
  return { types: entity_types.map((t) => t.entity_type) };
};`,
	},
	"metrics.query": {
		summary:
			"Run a governed declared or SQL-derived measure such as spend or net worth. Pass entity_type + measure; optional by, segment, entity_id. Prefer this over client.query when a measure exists.",
		access: "read",
		example:
			"await client.metrics.query({ entity_type: 'company', measure: 'spend', by: ['month'] });",
		usageExample: `export default async (_ctx, client) => {
  const { rows, row_count } = await client.metrics.query({
    entity_type: 'company',
    measure: 'spend',
    by: ['month'],
  });
  return { row_count, sample: rows[0] };
};`,
	},
	"metrics.series": {
		summary:
			"Run read-only time-bucketed SQL for sparklines. Returns { columns, rows, data_quality } tabular output; data_quality flags NULL/unparseable/out-of-range bucket timestamps against a bounded range (default 2000-01-01 … now+1d; override with start/end). Pass exclude_invalid_timestamps to drop flagged rows or strict to fail on them. Member-safe column allowlist; 5s timeout, 2000-row cap.",
		access: "read",
		example:
			"await client.metrics.series({ sql: \"SELECT date_trunc(\\'day\\', created_at) AS bucket, COUNT(*)::int AS n FROM events GROUP BY 1 ORDER BY 1\", exclude_invalid_timestamps: true });",
	},

	// top-level
	query: {
		signature: "query(sql: string, options?: { window_token?: string; connection?: string }): Promise<unknown[]>",
		summary:
			"Run a read-only SQL query scoped to the org. Discover queryable tables and column types with information_schema.tables and information_schema.columns. Pass options.window_token from the latest run-bound Automation page to use the same stored event versions and arrival bounds as its sources. Entities and classifications remain current, and the token does not grant additional access. Pass options.connection (a connection slug) instead to run the SQL live and read-only against that connection's source, with the same visibility checks as `query_sql`; a result larger than one source page fails rather than returning a prefix, and it cannot be combined with window_token. For pagination use the `query_sql` MCP tool; query source-backed feeds explicitly with feeds.readMany. Prefer `client.metrics.query` for declared measures.",
		access: "read",
		example:
			"const rows = await client.query(\"SELECT id, name FROM entities WHERE entity_type = 'company' LIMIT 10\");",
		usageExample: `// Simple internal SQL read — use query_sql for pagination/pushdown.
export default async (_ctx, client) => {
  return client.query("SELECT id, name FROM entities WHERE entity_type = 'company' LIMIT 10");
};`,
	},
	org: {
		summary:
			"Select a granted workspace and return its SDK (OAuth on bare /mcp only). Required before workspace methods on an account client, unless its live grant holds a single workspace, where workspace methods run there on the root client. Enforces current membership and the consent grant; scoped endpoints and PATs retain their bound client.",
		access: "read",
		example:
			"const otherSdk = await client.org('acme'); const rows = await otherSdk.entities.list();",
		usageExample: `// Select an explicit workspace (OAuth on bare /mcp).
export default async (_ctx, client) => {
  const acme = await client.org('acme');
  return acme.entities.list({ entity_type: 'company' });
};`,
	},
	log: {
		summary:
			"Emit a structured log line (captured in the invocation audit row).",
		access: "read",
		cost: "cheap",
	},
};

/** Paths that must never appear as SDK methods. Enforced by the coverage test. */
export const BANNED_PATHS = [
	"execute",
	"client.execute",
	"sdk.execute",
] as const;
