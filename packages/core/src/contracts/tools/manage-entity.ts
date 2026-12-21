import { type Static, Type } from "@sinclair/typebox";
import { ApprovalAttributionSchema } from "../interaction-envelope";
import type { ActionInput } from "./action-input";
import { AttributeFiltersSchema } from "./collection-selection";
import { paginationFields } from "./pagination";

function SortOrderField(description: string) {
  return Type.Optional(
    Type.Union([Type.Literal("asc"), Type.Literal("desc")], { description })
  );
}

// ============================================
// Typebox Schema (union of per-action variants)
// ============================================
//
// The wire schema flattens this union into ONE MCP object and merges duplicate
// properties first-occurrence-wins, so a property carried by more than one
// variant must read true for every one of them.

const EntityType = Type.String({
  description: "Entity type as defined in your workspace",
});

// Type names are local; a discovered numeric ID identifies one immutable type.
const EntityReferenceType = Type.Union(
  [EntityType, Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })],
  {
    description:
      "[get/list_links and relationship endpoints] A local type slug or discovered numeric type ID. Other actions require a slug. Foreign IDs address public records. Ordinary relationships also accept private targets with account OAuth and both workspace grants.",
  }
);

const EntityId = Type.Union(
  [
    Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    Type.String({ minLength: 1, maxLength: 1024 }),
  ],
  {
    description:
      "A stored integer ID, or a source key. String IDs require the accompanying entity_type; keys are case-sensitive and never coerced to integers.",
  }
);

// Attributes an entity carries. `create` and `update` share the set; `list`
// filters on `parent_id` and schema-declared metadata using `filters`.
const EntityFields = {
  name: Type.String({
    description: "[create/update] Entity name",
    minLength: 1,
  }),
  content: Type.String({
    description:
      "[create/update] Free-text content body. Used by memory entities and any entity that carries rich text.",
  }),
  slug: Type.String({
    description:
      "[create/update] URL-friendly slug (auto-generated from name if not provided)",
    pattern: "^[a-z0-9]+(-[a-z0-9]+)*$",
  }),
  parent_id: Type.Number({
    description:
      "[create/update] Parent entity ID (for hierarchical entities).",
  }),
};

// Custom metadata (validated against entity type's JSON schema)
const Metadata = Type.Record(Type.String(), Type.Unknown(), {
  description:
    "[create/update/link/update_link] Custom metadata object. For entities: validated against the entity type's JSON schema. For links: relationship metadata. On update, fields a human owns are NOT overwritten — they are queued for the human's approval and reported in the result's `blocked_fields`/`approval_queued`; tell the user you PROPOSED those changes rather than claiming you set them. Unowned fields in the same call apply directly (`applied_fields`).",
});

// Carried by exactly the variants whose handler reads it: the principal seam
// (`create`, `update`, `list`, `delete`), the read gate that consults
// it (`list_links`), and reaction tracking (`link`). `get` and
// `discover_duplicates` resolve their read gate without one, and
// `unlink`/`update_link` never consult it —
// declaring it there would advertise an inert field.
const AutomationSource = Type.Object(
  {
    automation_id: Type.Number({
      description: "Automation that triggered this mutation",
    }),
    run_id: Type.Number({
      description: "Automation run that triggered this mutation",
    }),
  },
  {
    description:
      "Attribution source when mutation is triggered by an Automation reaction",
  }
);

const DryRun = Type.Boolean({
  description:
    "[delete, identity link/unlink] Preflight only. For delete: report what it would remove/detach. For identity link/unlink: preview apply, human review, rejected-candidate suppression, or refusal using current policy and write rules. Mutates nothing and never queues an approval.",
});

const IncludeDeleted = Type.Boolean({
  description:
    "[get] Return the entity even if it is soft-deleted (deleted_at set). [list_links] Include soft-deleted relationships.",
});

// ---- Relationship (link) fields ----
// `link` needs the endpoint triple; `unlink`/`update_link` address an edge by
// `relationship_id` OR by the triple (the handler resolves whichever is given).
const EdgeEndpoints = {
  from_entity_id: EntityId,
  to_entity_id: EntityId,
  from_entity_type: Type.Optional(EntityReferenceType),
  to_entity_type: Type.Optional(EntityReferenceType),
  relationship_type_slug: Type.String({
    description: "[link/unlink/update_link/list_links] Relationship type slug",
    minLength: 1,
  }),
};

const RelationshipId = Type.Number({
  description:
    "[update_link/unlink] Relationship ID. Optional when from_entity_id + to_entity_id + relationship_type_slug identify the edge.",
});

const Confidence = Type.Number({
  description:
    "[link/update_link] Confidence score 0-1. Defaults to 1.0 for ui/api source.",
  minimum: 0,
  maximum: 1,
});

const RelationshipSource = Type.Union(
  [
    Type.Literal("ui"),
    Type.Literal("llm"),
    Type.Literal("feed"),
    Type.Literal("api"),
  ],
  {
    description:
      "[link/update_link] Source of the relationship. [list_links] Only relationships from this source.",
  }
);

export const CreateEntityAction = Type.Object({
  action: Type.Literal("create", {
    description: "Create an entity of a given type.",
  }),
  entity_type: EntityType,
  name: EntityFields.name,
  content: Type.Optional(EntityFields.content),
  slug: Type.Optional(EntityFields.slug),
  parent_id: Type.Optional(EntityFields.parent_id),
  metadata: Type.Optional(Metadata),
  automation_source: Type.Optional(AutomationSource),
});

/** Upper bound on `update`'s `expected` precondition keys. */
const MAX_EXPECTED_FIELDS = 50;

export const UpdateEntityAction = Type.Object({
  action: Type.Literal("update", {
    description:
      "Patch entity fields (human-owned fields queued for approval).",
  }),
  entity_id: EntityId,
  entity_type: Type.Optional(EntityType),
  name: Type.Optional(EntityFields.name),
  content: Type.Optional(EntityFields.content),
  slug: Type.Optional(EntityFields.slug),
  parent_id: Type.Optional(EntityFields.parent_id),
  metadata: Type.Optional(Metadata),
  // Human-correction annotation
  field_note: Type.Optional(
    Type.String({
      description:
        "[update] Optional note explaining a human correction. Stored on the per-field ownership marker for every metadata field this update sets, so an Automation (and the UI) can see why the value was set.",
    })
  ),
  // Approve/affirm: claim ownership of a field's current value without changing it
  affirm_fields: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "[update] Metadata field names whose CURRENT value the human approves as-is. No value change, but each is marked human-owned so an Automation can't later overwrite it without an approval. The 'approve' half of the recap feedback loop.",
    })
  ),
  // Asserted manual edit: a first-party backend records a person's own change
  manual_edit: Type.Optional(
    Type.Boolean({
      description:
        "[update] Assert that the signed-in person made this change themselves, so it is recorded as their manual edit: the fields it sets (and affirm_fields) become theirs, and Automations then queue an approval instead of updating them. A wrong assertion takes the field away from Automations. Honoured for a person's own web-session edit, or for a token minted with the entities:manual_edit scope by a person in the web app, with no agent, MCP session or Automation behind the call; otherwise the update fails with 403 MANUAL_EDIT_NOT_ALLOWED and nothing is written. Defaults to false.",
    })
  ),
  // Optimistic concurrency: the values the caller read before writing
  expected: Type.Optional(
    Type.Record(Type.String(), Type.Unknown(), {
      maxProperties: MAX_EXPECTED_FIELDS,
      description: `[update] Metadata field name -> the value the caller last read. Checked against the live row under the update's row lock: if any field differs, nothing is written (no field changes, ownership markers, events or approvals) and the update fails with 409 PRECONDITION_FAILED listing the field names in mismatched_fields. Values compare structurally (object key order is ignored); null matches a field that was never set. Metadata fields only (not name, content, slug or parent_id); at most ${MAX_EXPECTED_FIELDS} keys.`,
    })
  ),
  automation_source: Type.Optional(AutomationSource),
});

export const ListEntitiesAction = Type.Object({
  action: Type.Literal("list", {
    description: "Paginated entity list with filters.",
  }),
  entity_type: Type.Optional(EntityType),
  filters: Type.Optional(AttributeFiltersSchema),
  parent_id: Type.Optional(
    Type.Union([Type.Number(), Type.Null()], {
      description:
        "[list] Parent filter: omit for all entities, null for roots, or an ID for that parent's children.",
    })
  ),
  search: Type.Optional(Type.String({ description: "[list] Search by name" })),
  segment: Type.Optional(
    Type.String({
      description:
        "[list] Name of an on:'entity' segment declared on entity_type (metrics_config.segments). Narrows the list to entities matching its predicate. Requires entity_type.",
    })
  ),
  ...paginationFields(100),
  sort_by: Type.Optional(
    Type.String({
      description:
        "[list] Sort key: name, created_at, domain, total_content, active_connections, automations_count, children_count, or metadata.<field> for a scalar property declared in entity_type's metadata_schema (requires entity_type; missing or unparseable values sort last). Other keys are rejected.",
    })
  ),
  sort_order: SortOrderField("[list] Sort order (asc or desc)"),
  automation_source: Type.Optional(AutomationSource),
});

export const GetEntityAction = Type.Object({
  action: Type.Literal("get", { description: "Fetch one entity." }),
  entity_id: EntityId,
  entity_type: Type.Optional(EntityReferenceType),
  include_deleted: Type.Optional(IncludeDeleted),
});

export const DeleteEntityAction = Type.Object({
  action: Type.Literal("delete", {
    description: "Delete an entity (force_delete_tree for cascading).",
  }),
  entity_id: EntityId,
  entity_type: Type.Optional(EntityType),
  force_delete_tree: Type.Optional(
    Type.Boolean({
      description:
        "[delete] Hard delete entity and all descendants. Event history is never deleted (append-only) — event rows referencing the tree are detached instead.",
    })
  ),
  dry_run: Type.Optional(DryRun),
  automation_source: Type.Optional(AutomationSource),
});

const IdentityPreview = Type.Object({
  outcome: Type.Union([
    Type.Literal("apply"),
    Type.Literal("review"),
    Type.Literal("suppressed"),
    Type.Literal("refused"),
  ]),
  reason: Type.String(),
});

function IdentityDecisionResults<A extends "link" | "unlink">(action: A) {
  return [
    Type.Object(
      {
        action: Type.Literal(action),
        dry_run: Type.Literal(true),
        preview: IdentityPreview,
      },
      { additionalProperties: false }
    ),
    Type.Object(
      {
        action: Type.Literal(action),
        approval_queued: Type.Literal(true),
        approval_run_id: Type.Integer({ minimum: 1 }),
        approval_url: Type.Optional(Type.String()),
      },
      { additionalProperties: false }
    ),
    Type.Object(
      {
        action: Type.Literal(action),
        approval_suppressed: Type.Literal(true),
        message: Type.String(),
      },
      { additionalProperties: false }
    ),
  ];
}

export const LinkEntitiesAction = Type.Object({
  dry_run: Type.Optional(DryRun),
  action: Type.Literal("link", {
    description: "Create a relationship edge between two entities.",
  }),
  from_entity_id: EdgeEndpoints.from_entity_id,
  to_entity_id: EdgeEndpoints.to_entity_id,
  from_entity_type: EdgeEndpoints.from_entity_type,
  to_entity_type: EdgeEndpoints.to_entity_type,
  relationship_type_slug: EdgeEndpoints.relationship_type_slug,
  confidence: Type.Optional(Confidence),
  source: Type.Optional(RelationshipSource),
  metadata: Type.Optional(Metadata),
  automation_source: Type.Optional(AutomationSource),
});

export const UnlinkEntitiesAction = Type.Object({
  dry_run: Type.Optional(DryRun),
  automation_source: Type.Optional(AutomationSource),
  action: Type.Literal("unlink", {
    description: "Soft-delete a relationship.",
  }),
  relationship_id: Type.Optional(RelationshipId),
  from_entity_id: Type.Optional(EdgeEndpoints.from_entity_id),
  to_entity_id: Type.Optional(EdgeEndpoints.to_entity_id),
  from_entity_type: EdgeEndpoints.from_entity_type,
  to_entity_type: EdgeEndpoints.to_entity_type,
  relationship_type_slug: Type.Optional(EdgeEndpoints.relationship_type_slug),
});

export const UpdateLinkAction = Type.Object({
  action: Type.Literal("update_link", {
    description: "Patch relationship metadata/confidence/source.",
  }),
  relationship_id: Type.Optional(RelationshipId),
  from_entity_id: Type.Optional(EdgeEndpoints.from_entity_id),
  to_entity_id: Type.Optional(EdgeEndpoints.to_entity_id),
  from_entity_type: EdgeEndpoints.from_entity_type,
  to_entity_type: EdgeEndpoints.to_entity_type,
  relationship_type_slug: Type.Optional(EdgeEndpoints.relationship_type_slug),
  confidence: Type.Optional(Confidence),
  source: Type.Optional(RelationshipSource),
  metadata: Type.Optional(Metadata),
  set: Type.Optional(
    Type.Record(Type.String(), Type.Unknown(), {
      minProperties: 1,
      maxProperties: MAX_EXPECTED_FIELDS,
      description:
        "Shallow-merge these relationship metadata fields; null removes a field. Requires matching expected keys; incompatible with metadata, confidence and source. Legacy metadata replaces the whole visible object.",
    })
  ),
  expected: Type.Optional(
    Type.Record(Type.String(), Type.Unknown(), {
      minProperties: 1,
      maxProperties: MAX_EXPECTED_FIELDS,
      description:
        "Required with set: the exact same keys and their last-read values. Null matches an absent field. A mismatch returns 409 PRECONDITION_FAILED and writes nothing.",
    })
  ),
});

export const ListLinksAction = Type.Object({
  action: Type.Literal("list_links", {
    description: "List relationships for an entity with filters + counts.",
  }),
  entity_id: Type.Optional(EntityId),
  entity_type: Type.Optional(EntityReferenceType),
  include_matches: Type.Optional(
    Type.Boolean({
      description:
        "[list_links] For a stored anchor, suggest up to 10 records in other granted workspaces using shared x-lobu-resolution rules. Disabled by default. Matches are separate from saved links and counts.",
    })
  ),
  record: Type.Optional(
    Type.Object(
      {
        type: Type.String({ minLength: 1 }),
        key: Type.String({ minLength: 1 }),
      },
      {
        description:
          "[list_links] A record of a source-backed entity type, instead of entity_id. Its relationships are read live from the event kinds that declare them; stores nothing.",
      }
    )
  ),
  direction: Type.Optional(
    Type.Union(
      [Type.Literal("outbound"), Type.Literal("inbound"), Type.Literal("both")],
      { description: "[list_links] Direction filter. Default both." }
    )
  ),
  relationship_type_slug: Type.Optional(EdgeEndpoints.relationship_type_slug),
  confidence_min: Type.Optional(
    Type.Number({
      description: "[list_links] Minimum confidence threshold",
      minimum: 0,
      maximum: 1,
    })
  ),
  source: Type.Optional(RelationshipSource),
  include_deleted: Type.Optional(IncludeDeleted),
  ...paginationFields(100),
  cursor: Type.Optional(
    Type.Union([Type.String({ minLength: 1, maxLength: 65536 }), Type.Null()], {
      description:
        "[list_links, source records] Omit or pass null for the first bounded page, then pass next_cursor until it is null. Stop automatic pagination on record_failures without a code; the cursor retains those failed sources for an explicit retry. A failure with code 'withheld' is a source deliberately keeping the record private (error is its reason): its links are not missing, it is never retried, and pagination continues. Pages may be short or empty while next_cursor exists. Merge repeated links across pages by (relationship_type, direction, entity_type, key), keeping the newest occurred_at. Numeric entity_id calls retain limit/offset pagination; source pages bound limit to 100. Authored relationships are permission checked at both endpoints. counts_by_type describes the visible page (counts_scope: page), not a global total. Source pages reject source, confidence_min and include_deleted filters, which cannot be applied to live links. Source reads share a 20 second page deadline. Unavailable endpoints are withheld with key-free relationship_failures; readable links remain available. Updating an edge still requires readable endpoints. Unlink by relationship_id remains available during outages.",
    })
  ),
  automation_source: Type.Optional(AutomationSource),
});

export const DiscoverDuplicatesAction = Type.Object({
  action: Type.Literal("discover_duplicates", {
    description:
      "Read whole duplicate components across all live entities of one type. Current-state sweep: changes behind the cursor are reconsidered next sweep. Writes nothing.",
  }),
  entity_type: EntityType,
  limit: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: 100,
      default: 50,
      description:
        "[discover_duplicates] Maximum whole components per page; also bounded to 199 proposed decisions.",
    })
  ),
  cursor: Type.Optional(
    Type.String({
      maxLength: 2048,
      description:
        "[discover_duplicates] Opaque continuation from the preceding page, scoped to this workspace and entity type.",
    })
  ),
});

export const ManageEntitySchema = Type.Union([
  // MCP flattens duplicate fields first-occurrence-wins: advertise the read
  // selector superset while each mutation still validates its slug-only input.
  GetEntityAction,
  CreateEntityAction,
  UpdateEntityAction,
  ListEntitiesAction,
  DeleteEntityAction,
  LinkEntitiesAction,
  UnlinkEntitiesAction,
  UpdateLinkAction,
  ListLinksAction,
  DiscoverDuplicatesAction,
]);

export type ManageEntityArgs = Static<typeof ManageEntitySchema>;

export type EntityCreateInput = ActionInput<ManageEntityArgs, "create">;
export type EntityUpdateInput = ActionInput<ManageEntityArgs, "update">;
export type EntityListInput = ActionInput<ManageEntityArgs, "list">;
export type EntityGetInput = ActionInput<ManageEntityArgs, "get">;
export type EntityDeleteInput = ActionInput<ManageEntityArgs, "delete">;
export type EntityLinkInput = ActionInput<ManageEntityArgs, "link">;
export type EntityUnlinkInput = ActionInput<ManageEntityArgs, "unlink">;
export type EntityUpdateLinkInput = ActionInput<
  ManageEntityArgs,
  "update_link"
>;
export type EntityListLinksInput = ActionInput<ManageEntityArgs, "list_links">;
export type EntityDiscoverDuplicatesInput = ActionInput<
  ManageEntityArgs,
  "discover_duplicates"
>;

// ============================================
// Result Types
// ============================================

// Relationship row shape (used by link actions)
export const RelationshipRowSchema = Type.Object({
  id: Type.Integer(),
  organization_id: Type.String(),
  from_entity_id: EntityId,
  to_entity_id: EntityId,
  relationship_type_id: Type.Integer(),
  relationship_type_slug: Type.String(),
  relationship_type_name: Type.String(),
  is_symmetric: Type.Boolean(),
  // Server-derived: this edge cannot be created or removed through this
  // surface — `unlink`/`update_link`/`link` all refuse it via
  // assertNotAclManagedEdge, because ACL edges are what the access gates read.
  // A client without this renders an unlink control that is guaranteed to 403.
  //
  // A derived flag rather than the raw `purpose`: the edge guard tests
  // purpose OR slug, so an unclassified `member_of` (declared by a config
  // before its first ACL sync) reads `purpose: null` and is still refused.
  // Only the server can evaluate that pair, so it ships the answer.
  //
  // Required, not optional: an absent flag reads as writable, which is the
  // dead affordance this exists to remove. Every producer projects it from
  // the one shared RELATIONSHIP_SELECT, so no path needs to omit it.
  acl_managed: Type.Boolean(),
  from_entity_type_id: Type.Optional(Type.Integer({ minimum: 1 })),
  to_entity_type_id: Type.Optional(Type.Integer({ minimum: 1 })),
  // Canonical links for foreign endpoints; same-workspace peeks are unchanged.
  from_entity_url: Type.Optional(Type.String()),
  to_entity_url: Type.Optional(Type.String()),
  from_entity_name: Type.Optional(Type.String()),
  from_entity_slug: Type.Optional(Type.String()),
  from_entity_type: Type.Optional(Type.String()),
  to_entity_name: Type.Optional(Type.String()),
  to_entity_slug: Type.Optional(Type.String()),
  to_entity_type: Type.Optional(Type.String()),
  metadata: Type.Optional(
    Type.Union([Type.Record(Type.String(), Type.Unknown()), Type.Null()])
  ),
  confidence: Type.Number(),
  source: Type.String(),
  created_by: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  updated_by: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  created_at: Type.String(),
  updated_at: Type.String(),
  deleted_at: Type.Optional(Type.Union([Type.String(), Type.Null()])),
});
export type RelationshipRow = Static<typeof RelationshipRowSchema>;

export const RelationshipCountByTypeSchema = Type.Object({
  relationship_type_slug: Type.String(),
  relationship_type_name: Type.String(),
  count: Type.Integer(),
});
export type RelationshipCountByType = Static<
  typeof RelationshipCountByTypeSchema
>;

const RelationshipMatches = Type.Optional(
  Type.Array(
    Type.Object({
      workspace: Type.String(),
      entity_id: Type.Integer(),
      fields: Type.Array(Type.String()),
      decision: Type.Union([Type.Literal("same"), Type.Literal("review")]),
    }),
    { maxItems: 10 }
  )
);

/** Server-derived grouping. Persist record IDs; the representative can change. */
export const EntityIdentitySchema = Type.Object({
  root_id: Type.Integer({ minimum: 1 }),
  member_ids: Type.Array(Type.Integer({ minimum: 1 }), {
    minItems: 1,
    maxItems: 26,
    uniqueItems: true,
  }),
});

export type EntityIdentity = Static<typeof EntityIdentitySchema>;

/**
 * Shared entity shape across the create/update/get/list variants (the superset
 * of fields; each variant marks its extras optional). `metadata` and the
 * classifier/parent fields are loose on purpose — entities carry arbitrary
 * user/workspace metadata.
 */
export const ManageEntityItemSchema = Type.Object({
  id: Type.Union([EntityId, Type.Null()]),
  identity: Type.Optional(EntityIdentitySchema),
  entity_type_id: Type.Optional(Type.Integer({ minimum: 1 })),
  entity_type: Type.String(),
  name: Type.String(),
  slug: Type.String(),
  parent_id: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
  parent_name: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  parent_slug: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  parent_entity_type: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  metadata: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  // `created_at` arrives from the row as a `Date`; the structuredContent
  // validation layer coerces it to an ISO string before the check (Value.Convert
  // on Type.String() converts Date → ISO), so the schema declares the honest
  // on-the-wire shape — a string. (The former `Type.Unknown()` union arm made
  // this field accept ANY value, silently voiding its type.)
  created_at: Type.Optional(Type.String()),
  total_content: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
  active_connections: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
  automations_count: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
  children_count: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
  space_name: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  view_url: Type.Optional(Type.String()),
});

/**
 * Result of `manage_entity` — discriminated union keyed on `action`.
 * TypeBox-first: `Static<>` derives the TS type from the same schema exposed as
 * the tool's `outputSchema`.
 */
const RelationshipReadFailureSchema = Type.Object({
  relationship_id: Type.Integer(),
  code: Type.String(),
});
export type RelationshipReadFailure = Static<
  typeof RelationshipReadFailureSchema
>;

/** A feed of a source-backed record's live read that returned no rows. */
export const SourceReadFailureSchema = Type.Object({
  feed_id: Type.Integer(),
  error: Type.String(),
  code: Type.Optional(
    Type.Literal("withheld", {
      description:
        "The source deliberately withholds this record and `error` is its reason. Its items are private, not missing; it is never retained for retry.",
    })
  ),
});
export type SourceReadFailure = Static<typeof SourceReadFailureSchema>;

export const ManageEntityResultSchema = Type.Union([
  Type.Object({
    action: Type.Literal("create"),
    entity: Type.Optional(ManageEntityItemSchema),
    warnings: Type.Optional(Type.Array(Type.String())),
    next_steps: Type.Optional(Type.Array(Type.String())),
    approval_queued: Type.Optional(Type.Boolean()),
    approval_url: Type.Optional(Type.String()),
    approval_run_id: Type.Optional(Type.Integer()),
    approval_action: Type.Optional(Type.Literal("create")),
    approval_proposal: Type.Optional(
      Type.Record(Type.String(), Type.Unknown())
    ),
    approval_current: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    approval_attribution: Type.Optional(ApprovalAttributionSchema),
  }),
  Type.Object({
    action: Type.Literal("update"),
    entity: ManageEntityItemSchema,
    /** Fields the ownership-aware merge wrote (unowned for an automation-source edit). */
    applied_fields: Type.Optional(Type.Array(Type.String())),
    /** Human-owned fields the edit was blocked from writing — queued for approval. */
    blocked_fields: Type.Optional(Type.Array(Type.String())),
    /** True when a blocked-field approval was queued this call. */
    approval_queued: Type.Optional(Type.Boolean()),
    /** Permalink to the approval card, when one was queued. */
    approval_url: Type.Optional(Type.String()),
    /** Pending approval run id — the worker bridges this into a live chat
     *  approval card (parity with manage_agents' `pending_approval`). */
    approval_run_id: Type.Optional(Type.Integer()),
    /** Blocked field_path -> proposed value, for the live card diff. */
    approval_fields: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    /** Blocked field_path -> current human-owned value, for the diff. */
    approval_current: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    /** Who proposed the blocked change: 'agent' | 'automation'. */
    approval_attribution: Type.Optional(ApprovalAttributionSchema),
    /** True when a `manual_edit` assertion was honoured: the edit was recorded as the person's own. */
    manual_edit_applied: Type.Optional(Type.Boolean()),
  }),
  Type.Object({
    action: Type.Literal("list"),
    entities: Type.Array(ManageEntityItemSchema),
    // Server-side resolution of every `x-link-entity-type` column referenced
    // by the page. Keyed by `${entityType}:${lookupField}`, then by the
    // lookup value from the row's metadata. Previously each entity-list page
    // fanned out one `manage_entity.list` per linked column (4× ~2.5 s on
    // the Company page); the FE now reads from this map instead.
    linked_entities: Type.Optional(
      Type.Record(
        Type.String(),
        Type.Record(
          Type.String(),
          Type.Object({
            slug: Type.String(),
            entity_type: Type.String(),
            name: Type.String(),
          })
        )
      )
    ),
    metadata: Type.Object({
      page_size: Type.Integer(),
      has_more: Type.Boolean(),
      filtered_by_type: Type.Optional(Type.String()),
      total_count: Type.Optional(Type.Integer()),
      limit: Type.Optional(Type.Integer()),
      offset: Type.Optional(Type.Integer()),
      sort_by: Type.Optional(Type.String()),
      sort_order: Type.Optional(
        Type.Union([Type.Literal("asc"), Type.Literal("desc")])
      ),
    }),
  }),
  Type.Object({
    action: Type.Literal("get"),
    entity: ManageEntityItemSchema,
  }),
  Type.Object({
    action: Type.Literal("delete"),
    success: Type.Boolean(),
    message: Type.String(),
    deleted_count: Type.Integer(),
    dry_run: Type.Optional(Type.Boolean()),
    // Force-delete dependency report: what the delete removed/detached (or,
    // with dry_run, would). Events are never deleted — only detached.
    tree: Type.Optional(
      Type.Object({
        entities: Type.Integer(),
        relationships: Type.Integer(),
        automations_deleted: Type.Integer(),
        automations_detached: Type.Integer(),
        feeds_deleted: Type.Integer(),
        feeds_detached: Type.Integer(),
        events_detached: Type.Integer(),
      })
    ),
    approval_queued: Type.Optional(Type.Boolean()),
    approval_url: Type.Optional(Type.String()),
    approval_run_id: Type.Optional(Type.Integer()),
    approval_action: Type.Optional(Type.Literal("delete")),
    approval_proposal: Type.Optional(
      Type.Record(Type.String(), Type.Unknown())
    ),
    approval_current: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    approval_attribution: Type.Optional(ApprovalAttributionSchema),
  }),
  ...IdentityDecisionResults("link"),
  Type.Object(
    { action: Type.Literal("link"), relationship: RelationshipRowSchema },
    { additionalProperties: false }
  ),
  Type.Object({
    action: Type.Literal("update_link"),
    relationship: RelationshipRowSchema,
  }),
  ...IdentityDecisionResults("unlink"),
  Type.Object(
    {
      action: Type.Literal("unlink"),
      success: Type.Literal(true),
      message: Type.String(),
    },
    { additionalProperties: false }
  ),
  Type.Object({
    action: Type.Literal("list_links"),
    relationships: Type.Optional(Type.Array(RelationshipRowSchema)),
    matches: RelationshipMatches,
    relationship_failures: Type.Optional(
      Type.Array(RelationshipReadFailureSchema)
    ),
    counts_by_type: Type.Optional(Type.Array(RelationshipCountByTypeSchema)),
    metadata: Type.Optional(
      Type.Object({
        limit: Type.Integer(),
        offset: Type.Integer(),
        has_more: Type.Boolean(),
        counts_scope: Type.Literal("page"),
      })
    ),
    record_links: Type.Array(
      Type.Object({
        relationship_type: Type.String(),
        direction: Type.Union([
          Type.Literal("outgoing"),
          Type.Literal("incoming"),
        ]),
        entity_type: Type.String(),
        key: Type.String(),
        name: Type.String(),
        occurred_at: Type.String(),
        source_url: Type.Union([Type.String(), Type.Null()]),
      })
    ),
    record_failures: Type.Array(SourceReadFailureSchema),
    next_cursor: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  }),
  Type.Object({
    action: Type.Literal("list_links"),
    relationships: Type.Array(RelationshipRowSchema),
    matches: RelationshipMatches,
    relationship_failures: Type.Optional(
      Type.Array(RelationshipReadFailureSchema)
    ),
    counts_by_type: Type.Array(RelationshipCountByTypeSchema),
    metadata: Type.Object({
      total: Type.Optional(Type.Integer()),
      counts_scope: Type.Optional(Type.Literal("page")),
      limit: Type.Integer(),
      offset: Type.Integer(),
      has_more: Type.Boolean(),
    }),
  }),
  Type.Object({
    action: Type.Literal("discover_duplicates"),
    candidates_scanned: Type.Integer(),
    components: Type.Array(
      Type.Object({
        component_id: Type.Integer(),
        candidate_count: Type.Integer(),
        candidate_entity_ids: Type.Array(Type.Integer(), {
          description:
            "All component IDs for eligible components; empty for oversized components, which must not be partially submitted.",
        }),
        oversized: Type.Boolean(),
        deferred_candidates: Type.Integer(),
        decisions: Type.Array(
          Type.Object({
            from_entity_id: Type.Integer(),
            to_entity_id: Type.Integer(),
            relationship_type_slug: Type.String(),
          })
        ),
      })
    ),
    next_cursor: Type.Union([Type.String(), Type.Null()]),
  }),
]);
export type ManageEntityResult = Static<typeof ManageEntityResultSchema>;

export type EntityDiscoverDuplicatesResult = Extract<
  ManageEntityResult,
  { action: "discover_duplicates" }
>;

export type EntityCreateResult = Extract<
  ManageEntityResult,
  { action: "create" }
>;

export type EntityUpdateResult = Extract<
  ManageEntityResult,
  { action: "update" }
>;

export type EntityGetResult = Extract<ManageEntityResult, { action: "get" }>;

export type EntityListResult = Extract<ManageEntityResult, { action: "list" }>;

export type EntityDeleteResult = Extract<
  ManageEntityResult,
  { action: "delete" }
>;

export type EntityLinkResult = Extract<ManageEntityResult, { action: "link" }>;

export type EntityUnlinkResult = Extract<
  ManageEntityResult,
  { action: "unlink" }
>;

export type EntityUpdateLinkResult = Extract<
  ManageEntityResult,
  { action: "update_link" }
>;

export type EntityListLinksResult = Extract<
  ManageEntityResult,
  { action: "list_links" }
>;
