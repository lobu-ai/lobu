/**
 * Tool: save_memory
 *
 * Save content to the workspace, optionally associated with entities.
 * semantic_type defaults to the built-in 'note' kind when omitted and is
 * validated against $member.event_kinds for the org.
 * Entity metadata is validated against the entity type's schema.
 * Embeddings are left null for background worker backfill.
 */

import { Buffer } from 'node:buffer';
import { normalizeAuthUserId, normalizeEmail } from '@lobu/connector-sdk/identity-normalize';
import {
  MAX_ENTITY_NAMES,
  type SaveContentArgs,
  SaveContentSchema,
  type UnlinkedEntityName,
  UnlinkedEntityNameSchema,
} from '@lobu/core/contracts/tools/save-memory';
import { isReservedMetadataKey } from '@lobu/core/reserved';
import { type Static, Type } from '@sinclair/typebox';
import { leasedAutomationId, resolveAutomationAttribution, trustedSessionAutomation } from '../automations/automation-source';
import { hasRequiredMcpScope } from '../auth/tool-access';
import { resolveOwnerMemoryResource, resolvePersonalMemoryResource } from '../authz/personal-memory';
import { inheritEventAccess, loadAutomationRunAccess, requireReadableEvent } from '../authz/event-inheritance';
import { eventReadScopeFromToolContext } from '../authz/event-read-scope';
import { resolveChannelEntityId } from '../authz/channel-entity';
import { type DbClient, getDb, parsePgNumberArray, pgBigintArray } from '../db/client';
import type { Env } from '../index';
import { INTERACTIVE_EVENT_CARD_REFRESH_TASK } from '../scheduled/task-definitions';
import { enqueueTasksInTransaction } from '../scheduled/task-scheduler';
import { ToolUserError } from '../utils/errors';
import { validateSaveContentSemanticType } from '../utils/event-kind-validation';
import { getConfiguredEmbeddingModel, indexingStatusSql } from '../utils/embeddings';
import { ArtifactStore, eventArtifactBinding } from '../gateway/files/artifact-store';
import { getLobuCoreServices } from '../lobu/gateway';
import { resolvePublicGatewayUrl } from '../utils/public-origin';
import { refreshEventArtifactDownloadUrls } from './get_content/render';
import {
  deleteMaterializedArtifacts,
  materializeInlineAttachments,
} from '../utils/inline-attachments';
import { insertEvent, type InsertedEvent } from '../utils/insert-event';
import logger from '../utils/logger';
import {
  assertCanAuthorGuidance,
  assertCanRemoveGuidance,
  GUIDANCE_SEMANTIC_TYPE,
} from '../utils/org-guidance';
import { ensureMemberEntityType } from '../utils/member-entity-type';
import {
  requireLinkableEntityIds,
  resolveEntityNameReferences,
} from '../utils/entity-name-references';
import { isUniqueViolation } from '../utils/pg-errors';
import { trackAutomationReaction } from '../utils/automation-reactions';
import { isSystemContext, scopeRemedy, workspaceScopeDenialMessage } from './access-control';
import { withAccessRemedy } from './access-fix';
import { MEMBER_ENTITY_TYPE_SLUG } from './constants';
import { governAction } from './admin/govern-action';
import type { ToolContext } from './registry';
import { withTurnIdempotencyKey } from './turn-write-idempotency';
import { withValidatedArgs } from './validate-args';
import { buildEventViewUrl } from './view-urls';
import { eventClientId } from '../auth/event-client-id';

// Leave headroom below the 512 KiB MCP App snapshot ceiling for the receipt,
// tool name, and snapshot envelope. Larger events remain exactly readable by
// the returned id instead of being copied into every caller's response.
const SAVE_MEMORY_INLINE_PAYLOAD_MAX_BYTES = 480 * 1024;

/**
 * Result fields that carry the saved event's render payload, as opposed to the
 * compact receipt. The text fallback strips exactly these (see
 * `formatToolResult`), so both sides must move together when one is added.
 */
export const SAVE_MEMORY_RENDER_PAYLOAD_KEYS = [
  'payload_type',
  'payload_text',
  'payload_data',
  'payload_template',
  'attachments',
  'source_url',
] as const;

async function findIdempotentEvent(
  sql: DbClient,
  organizationId: string,
  idempotencyKey: string
): Promise<
  | (Awaited<ReturnType<typeof insertEvent>> & {
      metadata: Record<string, unknown>;
      supersedes_event_id: number | null;
    })
  | undefined
> {
  const rows = await sql`
    SELECT id, entity_ids, origin_id, title, semantic_type, created_at, metadata, supersedes_event_id
    FROM events
    WHERE organization_id = ${organizationId}
      AND metadata ? '_lobu_idempotency_key'
      AND metadata->>'_lobu_idempotency_key' = ${idempotencyKey}
    LIMIT 1
  `;
  if (rows.length === 0) return undefined;
  const row = rows[0];
  return {
    id: Number(row.id),
    entity_ids: parsePgNumberArray(row.entity_ids),
    origin_id: String(row.origin_id ?? ''),
    title: row.title == null ? null : String(row.title),
    semantic_type: String(row.semantic_type),
    created_at: String(row.created_at),
    change: 'unchanged',
    supersedes_event_id: row.supersedes_event_id == null ? null : Number(row.supersedes_event_id),
    metadata: (row.metadata ?? {}) as Record<string, unknown>,
  };
}

// ============================================
// Result Type
// ============================================

export const SaveContentResultSchema = Type.Object({
  id: Type.Integer(),
  entity_ids: Type.Array(Type.Integer()),
  title: Type.Union([Type.String(), Type.Null()]),
  semantic_type: Type.String(),
  payload_type: Type.Optional(
    Type.Union([
      Type.Literal('text'),
      Type.Literal('markdown'),
      Type.Literal('json_template'),
      Type.Literal('media'),
      Type.Literal('empty'),
    ])
  ),
  payload_text: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  payload_data: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  payload_template: Type.Optional(
    Type.Union([Type.Record(Type.String(), Type.Unknown()), Type.Null()])
  ),
  attachments: Type.Optional(Type.Array(Type.Unknown())),
  source_url: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  created_at: Type.String(),
  supersedes_event_id: Type.Optional(Type.Integer()),
  view_url: Type.Optional(Type.String()),
  // When the row was committed. An exact read by id works from this instant,
  // whatever the state of the semantic index below.
  durable_at: Type.String(),
  // Probed at save time: 'completed' when a current-model embedding already
  // exists, 'pending' while the async backfill still has to produce one (semantic
  // search may miss the content until then), 'not_applicable' when there is no
  // text to embed or the row is run bookkeeping.
  indexing_status: Type.Union([
    Type.Literal('pending'),
    Type.Literal('completed'),
    Type.Literal('not_applicable'),
  ]),
  /** Convenience mirror of `indexing_status === 'completed'`. */
  searchable: Type.Boolean(),
  /** True only for the call that appended the event; false on an idempotent replay. */
  created: Type.Boolean(),
  /** Metadata on the durable event (the original metadata on an idempotent replay). */
  metadata: Type.Record(Type.String(), Type.Unknown()),
  exact_read: Type.Object({
    method: Type.Literal('client.knowledge.read'),
    content_ids: Type.Tuple([Type.Integer()]),
  }),
  unlinked: Type.Array(UnlinkedEntityNameSchema, {
      description:
        'Names from entity_ids that were not linked: no readable record has that exact name, or several do.',
    }
  ),
});

type SaveContentResult = Static<typeof SaveContentResultSchema>;

/** Server-owned receipt of the names a save could not link. */
const UNLINKED_ENTITY_NAMES_KEY = '_lobu_unlinked_entity_names';

function uniqueEntityNames(references: NonNullable<SaveContentArgs['entity_ids']>): string[] {
  const names = new Map<string, string>();
  for (const ref of references) {
    if (typeof ref === 'number') continue;
    const name = ref.name.trim();
    if (!name) throw new ToolUserError('entity_ids names must not be blank', 400);
    if (!names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
  }
  return [...names.values()];
}

function unlinkedFromMetadata(metadata: Record<string, unknown>): UnlinkedEntityName[] {
  const value = metadata[UNLINKED_ENTITY_NAMES_KEY];
  return Array.isArray(value) ? (value as UnlinkedEntityName[]) : [];
}

// ============================================
// Handler
// ============================================

export const saveContent = withValidatedArgs('save_memory', SaveContentSchema, saveContentImpl);

/**
 * The member whose web question this save is the automatic copy of, or null.
 *
 * The memory plugin captures each question as an `observation` whose payload
 * names the turn's own agent and conversation. That copy is private to the
 * person who asked. A note someone asks the agent to save carries no such
 * payload and stays workspace knowledge.
 */
function capturedWebQuestionAuthor(args: SaveContentArgs, semanticType: string, ctx: ToolContext): string | null {
  const author = ctx.sourceContext?.webMemberUserId;
  const turn = ctx.agentTurn;
  if (!author || !turn || semanticType !== 'observation') return null;
  const payload = args.payload_data;
  return payload?.agent_id === turn.agentId && payload.conversation_id === turn.conversationId ? author : null;
}

async function saveContentImpl(
  input: SaveContentArgs,
  _env: Env,
  ctx: ToolContext
): Promise<SaveContentResult> {
  // A turn that repeats this save for the same input message (a re-run, a
  // redelivered message) replays the first memory instead of storing a second.
  const args = await withTurnIdempotencyKey(ctx.agentTurn, 'save_memory', input);
  // SDK delegates (`client.knowledge.save`) skip `checkToolAccess`, so apply
  // the same member+scope gate here. System contexts (userId=null + auth=true)
  // bypass — automation reactions don't carry a user identity.
  if (!isSystemContext(ctx)) {
    if (!ctx.memberRole) {
      throw new ToolUserError('save_memory requires workspace membership with write access.', 403);
    }
    if (!hasRequiredMcpScope('write', ctx.scopes)) {
      throw withAccessRemedy(
        new ToolUserError(await workspaceScopeDenialMessage(ctx, 'save_memory', 'write'), 403),
        scopeRemedy(ctx, 'write')
      );
    }
  }

  // A memory rule allows or refuses a save; it never holds one.
  await governAction('save_memory', args.supersedes_event_id == null ? 'create' : 'supersede', args, ctx);

  const sql = getDb();

  // 0. Ensure $member entity type exists for this org
  await ensureMemberEntityType(ctx.organizationId);

  const references = args.entity_ids ?? [];
  const explicitEntityIds = references.filter((ref): ref is number => typeof ref === 'number');
  const entityNames = uniqueEntityNames(references);
  if (entityNames.length > MAX_ENTITY_NAMES) {
    throw new ToolUserError(`entity_ids accepts at most ${MAX_ENTITY_NAMES} names`, 400);
  }
  // The advertised contract leaves semantic_type optional, so an untyped save
  // is a note: a built-in $member kind that validates in every workspace.
  const semanticType = args.semantic_type || 'note';

  // `guidance` is the built-in org-wide context kind: current guidance events
  // are injected into EVERY agent's system prompt (workspace instructions),
  // which makes authorship a prompt-injection surface. Fail closed: only org
  // owners/admins may author it — system contexts (automation reactions,
  // memberRole=null) and plain members are rejected. This is the single choke
  // point for both the MCP tool and the SDK delegate (`client.knowledge.save`).
  const isOrgGuidance = semanticType === GUIDANCE_SEMANTIC_TYPE;
  if (isOrgGuidance && ctx.sourceContext?.chatAccess) {
    throw new ToolUserError('Workspace guidance must be authored outside a chat conversation.', 422, 'VALIDATION');
  }
  assertCanAuthorGuidance(semanticType, ctx.memberRole);

  const payloadType = args.payload_type ?? 'text';

  // Guidance renders from `payload_text` only (loadOrgGuidanceBlock), so a
  // media/empty guidance event would save yet render as nothing.
  // Constrain authorship to non-whitespace text/markdown rather than silently
  // storing an un-renderable row.
  if (isOrgGuidance) {
    if (payloadType !== 'text' && payloadType !== 'markdown') {
      throw new ToolUserError(
        `semantic_type '${GUIDANCE_SEMANTIC_TYPE}' requires payload_type 'text' or 'markdown'.`,
        422
      );
    }
    if (!args.content || !args.content.trim()) {
      throw new ToolUserError(
        `semantic_type '${GUIDANCE_SEMANTIC_TYPE}' requires non-empty content.`,
        422
      );
    }
  }

  // Validate content requirement based on payload_type
  if ((payloadType === 'text' || payloadType === 'markdown') && !args.content) {
    throw new ToolUserError(`content is required for payload_type '${payloadType}'`);
  }

  // 1. Check explicit entity ids; resolve names to ids. An explicit id the
  //    caller cannot link fails the save; a name that does not resolve to
  //    exactly one record is reported in `unlinked` instead.
  await requireLinkableEntityIds(sql, explicitEntityIds, ctx);
  // A retry of a stored save keeps the links that save resolved: records renamed
  // or added since must not change, or fail, the original outcome.
  const storedSave =
    args.idempotency_key && entityNames.length > 0
      ? await findIdempotentEvent(sql, ctx.organizationId, args.idempotency_key)
      : undefined;
  const eventRead = await eventReadScopeFromToolContext(sql, ctx);
  // A receipt is the caller's own earlier save, so its record read blocks do
  // not apply: a retry must return that save, not claim it never happened.
  const receiptRead = { ...eventRead, restrictions: [] };
  if (storedSave) await requireReadableEvent(sql, receiptRead, storedSave.id);
  const nameResolution = storedSave
    ? { entityIds: storedSave.entity_ids ?? [], unlinked: unlinkedFromMetadata(storedSave.metadata) }
    : await resolveEntityNameReferences(sql, entityNames, ctx);
  const entityIds = [...new Set([...explicitEntityIds, ...nameResolution.entityIds])];

  // 2. Validate semantic_type against $member.event_kinds + entity type event_kinds.
  //    `guidance` is a built-in org-wide kind registered in the $member
  //    event_kinds registry (ensureMemberEntityType), so it validates through
  //    this same path as every other kind — no code-level bypass. Its admin-only
  //    authorship/removal gates (org-guidance.ts) are orthogonal and applied
  //    above/below. See issue #1913.
  const kindValidation = await validateSaveContentSemanticType(
    semanticType,
    args.metadata,
    ctx.organizationId,
    entityIds.length > 0 ? entityIds : undefined
  );
  if (!kindValidation.valid) {
    throw new ToolUserError(kindValidation.errors.join('\n'), 422);
  }

  // 3. Validate event metadata against entity type's event kind schema (if entity-associated)
  //    Note: entity type metadata_schema is for entity creation/update, not for events.
  //    Event metadata is already validated against event_kinds metadataSchema in step 2.

  // 4. Resolve $member entity for this user via entity_identities and append to entity_ids.
  //    Identity lookup order:
  //      1) auth_user_id namespace (already linked in a prior call)
  //      2) email namespace (user has a member entity claimed by some connector); claim auth_user_id
  const finalEntityIds = [...entityIds];
  // A web turn's tools act as the agent owner, so its captured question names
  // the member who asked it instead.
  const webQuestionAuthor = capturedWebQuestionAuthor(args, semanticType, ctx);
  const authorUserId = webQuestionAuthor ?? ctx.userId;
  if (authorUserId) {
    const authId = normalizeAuthUserId(authorUserId);
    let memberRows: Array<{ id: number | string }> = [];

    if (authId) {
      memberRows = await sql`
        SELECT e.id
        FROM entity_identities ei
        JOIN entities e ON e.id = ei.entity_id
        JOIN entity_types et ON et.id = e.entity_type_id
        WHERE ei.organization_id = ${ctx.organizationId}
          AND ei.namespace = 'auth_user_id'
          AND ei.identifier = ${authId}
          AND ei.scope_key IS NULL
          AND ei.deleted_at IS NULL
          AND et.slug = ${MEMBER_ENTITY_TYPE_SLUG}
          AND e.deleted_at IS NULL
        LIMIT 1
      `;
    }

    if (memberRows.length === 0 && authId) {
      const userRows = await sql`SELECT email FROM "user" WHERE id = ${authorUserId} LIMIT 1`;
      const userEmail =
        userRows.length > 0 ? normalizeEmail(userRows[0].email as string | null) : null;
      if (userEmail) {
        memberRows = await sql`
          SELECT e.id
          FROM entity_identities ei
          JOIN entities e ON e.id = ei.entity_id
          JOIN entity_types et ON et.id = e.entity_type_id
          WHERE ei.organization_id = ${ctx.organizationId}
            AND ei.namespace = 'email'
            AND ei.identifier = ${userEmail}
            AND ei.scope_key IS NULL
            AND ei.deleted_at IS NULL
            AND et.slug = ${MEMBER_ENTITY_TYPE_SLUG}
            AND e.deleted_at IS NULL
          LIMIT 1
        `;
      }
    }

    // Heal the member's auth_user_id claim to the gate's trusted source. The
    // channel-visibility gate only resolves a user to their $member via an
    // entity_identities row with source_connector='auth:signup' (the anti-hijack
    // guard); this call is a verified signed-in user resolved to their own
    // member, so it IS that trusted tier. save_content historically wrote the
    // claim with source 'save_content', which — because the live-unique index
    // is on (org, namespace, identifier, COALESCE(scope_key, '')) and
    // this claim is org-scoped (NULL) — permanently blocks the correct insert
    // and poisons the member for the authz gate. Only that legacy source
    // is eligible for promotion: upgrading an arbitrary conflicting source
    // would defeat the gate's anti-hijack boundary.
    if (memberRows.length > 0 && authId) {
      const memberId = Number(memberRows[0].id);
      await sql`
        INSERT INTO entity_identities (
          organization_id, entity_id, namespace, identifier, source_connector, scope_key
        ) VALUES (
          ${ctx.organizationId}, ${memberId}, 'auth_user_id', ${authId}, 'auth:signup', NULL
        )
        ON CONFLICT (organization_id, namespace, identifier, COALESCE(scope_key, '')) WHERE deleted_at IS NULL
        DO UPDATE SET
          source_connector = 'auth:signup',
          entity_id = EXCLUDED.entity_id
        WHERE entity_identities.source_connector = 'save_content'
          AND entity_identities.entity_id = EXCLUDED.entity_id
      `;
    }

    if (memberRows.length > 0) {
      const memberId = Number(memberRows[0].id);
      if (!finalEntityIds.includes(memberId)) {
        finalEntityIds.push(memberId);
      }
    }
  }

  // 4b. Stamp the source CHANNEL entity when this save originates from a chat
  //     session (worker-originated, carries team + channel in sourceContext).
  //     This makes distilled channel knowhow inherit the channel's per-member
  //     visibility gate (resource-visibility) instead of being org-visible —
  //     so a member of #eng recalls what the agent learned there, but #exec
  //     knowhow never leaks into #eng recall. Best-effort: a channel with no
  //     graphed entity (never synced) resolves to null and the save proceeds
  //     with the existing org/$member scoping.
  const channelEntityId = await resolveChannelEntityId(
    ctx.organizationId,
    ctx.sourceContext?.platform,
    ctx.sourceContext?.teamId,
    ctx.sourceContext?.channelId,
    sql
  );
  if (channelEntityId !== null && !finalEntityIds.includes(channelEntityId)) {
    finalEntityIds.push(channelEntityId);
  }

  if (webQuestionAuthor) {
    const personalId = await resolveOwnerMemoryResource(sql, ctx, webQuestionAuthor);
    if (!finalEntityIds.includes(personalId)) finalEntityIds.push(personalId);
  } else if (ctx.sourceContext?.chatAccess === 'member') {
    const personalId = await resolvePersonalMemoryResource(sql, ctx);
    if (!finalEntityIds.includes(personalId)) finalEntityIds.push(personalId);
  } else if (ctx.sourceContext?.chatAccess && channelEntityId === null) {
    throw new ToolUserError('This conversation has no verified memory audience.', 403, 'PERMISSION');
  }

  // 5. Validate supersedes target exists and belongs to this org
  let supersedingEventId: number | undefined;
  let predecessor;
  if (args.supersedes_event_id) {
    // Superseding a `guidance` target stamps its superseded_by, removing it
    // from every prompt — the same effect as delete_knowledge. Authorship is
    // admin-gated, so removal must be too, regardless of the NEW row's kind
    // (a member could otherwise erase guidance by superseding it with a note).
    await assertCanRemoveGuidance(
      ctx.organizationId,
      [args.supersedes_event_id],
      ctx.memberRole
    );
    predecessor = await requireReadableEvent(sql, eventRead, args.supersedes_event_id);
    const superseding = await sql`
      SELECT id FROM events
      WHERE supersedes_event_id = ${args.supersedes_event_id}
      LIMIT 1
    `;
    supersedingEventId = superseding.length > 0 ? Number(superseding[0].id) : undefined;
  }

  // Read the receipt AFTER the successor: a concurrent commit between these
  // reads must be replayed, not rejected using an earlier missing receipt.
  // Commits after both reads are reconciled by the unique-violation handler.
  const prior = args.idempotency_key
    ? await findIdempotentEvent(sql, ctx.organizationId, args.idempotency_key)
    : undefined;
  if (supersedingEventId !== undefined && supersedingEventId !== prior?.id) {
    throw new ToolUserError(
      `Cannot supersede event ${args.supersedes_event_id}: already superseded by event ${supersedingEventId}`,
      409
    );
  }

  // 5b. Resolve the source event for a first-class reply. `origin_parent_id`
  // stores the source's stable external origin, so the child continues to
  // thread under the current source row even when a connector re-sync
  // supersedes the exact event id the Automation originally read.
  const parent = args.parent_event_id === undefined
    ? undefined : await requireReadableEvent(sql, eventRead, args.parent_event_id);
  if (parent && !parent.origin_id) {
    throw new ToolUserError(`Cannot reply to event ${args.parent_event_id}: source has no origin id`, 422);
  }
  // An Automation run's save is made from what the run read, like its declared
  // outputs, whether or not it names a source.
  const session = trustedSessionAutomation(ctx);
  const leased = session || !args.automation_source ? null
    : await leasedAutomationId(sql, ctx, args.automation_source);
  const run = session ?? { automationId: leased, runId: args.automation_source?.run_id ?? null };
  const runAccess = run.automationId != null && run.runId != null
    ? await loadAutomationRunAccess(sql, ctx.organizationId, { automationId: run.automationId, runId: run.runId })
    : null;
  const access = await inheritEventAccess(
    sql, ctx.organizationId, finalEntityIds, parent, predecessor, runAccess?.sources, false
  );

  // Guidance is injected workspace-wide without a per-reader gate. A parent,
  // replacement, or explicit link must not turn restricted inputs into it.
  if (isOrgGuidance && (access.connectionId != null || Object.keys(access.metadata).length)) {
    throw new ToolUserError('Workspace guidance cannot depend on a source connection.', 422, 'VALIDATION');
  }
  if (isOrgGuidance && access.entityIds.length > 0) {
    const [restricted] = await sql`SELECT e.id FROM entities e
      JOIN entity_types et ON et.id = e.entity_type_id AND et.organization_id = e.organization_id
      WHERE e.organization_id = ${ctx.organizationId} AND et.slug = '$resource'
        AND e.id = ANY(${pgBigintArray(access.entityIds)}::bigint[]) LIMIT 1`;
    if (restricted) throw new ToolUserError('Workspace guidance cannot carry restricted resource requirements.', 422, 'VALIDATION');
  }

  // 6. Insert into events
  const externalId = `uc_${crypto.randomUUID()}`;

  // Reserved delivery metadata is added only after the caller-authored event
  // metadata passes its event-kind schema. It is platform bookkeeping, not a
  // domain field the entity type needs to declare. Strip it from caller
  // metadata unconditionally. A key smuggled in that way (e.g. metadata copied
  // forward from a prior KnowledgeSaveResult) would land on the row without
  // going through the preflight read or the unique-violation reconciliation,
  // surfacing a raw Postgres conflict on collision.
  const callerMetadata: Record<string, unknown> = { ...(args.metadata ?? {}) };
  // The `_lobu_` metadata namespace is server-owned: strip every reserved key
  // from caller input so a member cannot forge audit discriminators
  // (_lobu_workspace_audit) or idempotency keys by supplying them as metadata.
  for (const key of Object.keys(callerMetadata)) {
    if (isReservedMetadataKey(key)) delete callerMetadata[key];
  }
  // Memory scope, stamped from the BOUND context rather than caller metadata.
  //
  // `search_memory` fences content recall to `events.metadata->>'agent_id' =
  // ctx.agentId` (`ContentSearchFilters.agent_id`, documented as "populated
  // automatically by Lobu-owned save paths"). This is such a path, and it was
  // not populating it: only the memory plugin's auto-capture passed `agent_id`
  // as caller metadata, so a model's own `save_memory` call landed with `{}`
  // and the agent could not recall what it had just written — a PAT search
  // found the row, the agent's own search returned nothing.
  //
  // Written LAST so it wins over a caller-supplied `agent_id`: the scope is an
  // identity assertion, and a caller that could set it for another agent would
  // write into that agent's memory. An unbound caller (a PAT, a session, a
  // system context) stamps nothing, which is what keeps workspace nouns and
  // connector ingest out of any agent's private scope.
  const eventMetadata: Record<string, unknown> = {
    ...callerMetadata,
    ...access.metadata,
    // Workspace edits mint a fresh origin_id. Carry the original forward
    // so document readers need no recursive lookup on each revision.
    ...(predecessor?.origin_id && (semanticType === 'content' || semanticType === 'note')
      ? { _lobu_document_origin: predecessor.document_origin ?? predecessor.origin_id }
      : {}),
    ...(args.idempotency_key ? { _lobu_idempotency_key: args.idempotency_key } : {}),
    // The resolution receipt: an idempotent replay reports these, not a fresh
    // lookup against records that may have changed since. Never linked later.
    ...(nameResolution.unlinked.length > 0
      ? { [UNLINKED_ENTITY_NAMES_KEY]: nameResolution.unlinked }
      : {}),
    ...(ctx.agentId ? { agent_id: ctx.agentId } : {}),
  };

  let row: Awaited<ReturnType<typeof insertEvent>>;
  let inserted = true;
  let persistedMetadata = eventMetadata;
  if (prior) {
    await requireReadableEvent(sql, receiptRead, prior.id);
    if (prior.semantic_type !== semanticType) {
      throw new ToolUserError(
        `Idempotency key '${args.idempotency_key}' already belongs to semantic type '${prior.semantic_type}'`,
        409
      );
    }
    if (prior.supersedes_event_id !== (args.supersedes_event_id ?? null)) {
      throw new ToolUserError(
        `Idempotency key '${args.idempotency_key}' already belongs to a different supersede target`,
        409
      );
    }
    row = prior;
    inserted = false;
    persistedMetadata = prior.metadata;
  } else {
    // Inline media becomes a bound artifact BEFORE the row is written, exactly
    // as connector ingest does it (run-lifecycle → materializeInlineAttachments).
    // Without this, `events` is the binary store for anything arriving through
    // save_memory, and the attachment carries no binding for the download route
    // to check.
    //
    // Publishing escapes the insert: every path below that does not end in a row
    // referencing these artifacts has to delete them, or a failed save leaks bytes
    // onto the volume with no owner.
    let attachments = args.attachments;
    let publishedArtifactIds: string[] = [];
    if (Array.isArray(attachments) && attachments.length > 0) {
      const materialized = await materializeInlineAttachments(
        [{ id: externalId, attachments }],
        () =>
          eventArtifactBinding({
            organizationId: ctx.organizationId,
            connectionId: access.connectionId,
            originId: externalId,
          })
      );
      attachments = materialized.items[0]?.attachments ?? [];
      publishedArtifactIds = materialized.publishedArtifactIds;
      // pendingTranscriptions is deliberately dropped: transcription is wired to
      // connector ingest, and save_memory has never enqueued it. Wiring it here
      // would change what save_memory DOES; this change only fixes where the
      // bytes live.
    }

    const insertOptions = args.supersedes_event_id
      ? {
          afterPersist: async (event: InsertedEvent, tx: DbClient) => {
            if (event.change !== 'superseded') return;
            const [presented] = await tx<{ presented: boolean }>`
              WITH RECURSIVE ancestry AS (
                SELECT id, supersedes_event_id, metadata
                FROM events
                WHERE id = ${args.supersedes_event_id}
                  AND organization_id = ${ctx.organizationId}
                UNION ALL
                SELECT parent.id, parent.supersedes_event_id, parent.metadata
                FROM events parent
                JOIN ancestry child ON child.supersedes_event_id = parent.id
                WHERE parent.organization_id = ${ctx.organizationId}
              )
              SELECT EXISTS (
                SELECT 1 FROM ancestry
                WHERE jsonb_array_length(
                  CASE WHEN jsonb_typeof(metadata->'delivery') = 'array'
                    THEN metadata->'delivery' ELSE '[]'::jsonb END
                ) > 0
              ) AS presented
            `;
            if (!presented?.presented) return;
            await enqueueTasksInTransaction(tx, [
              {
                name: INTERACTIVE_EVENT_CARD_REFRESH_TASK,
                payload: {
                  organizationId: ctx.organizationId,
                  replacementEventId: Number(event.id),
                },
                opts: {
                  idempotencyKey: `interactive-event-card-refresh:${event.id}`,
                  maxAttempts: 5,
                  organizationId: ctx.organizationId,
                },
              },
            ]);
          },
        }
      : undefined;
    try {
      row = await insertEvent({
        ...access,
        organizationId: ctx.organizationId,
        originId: externalId,
        title: args.title,
        payloadType,
        content: args.content ?? null,
        payloadData: args.payload_data,
        attachments,
        authorName: args.author,
        sourceUrl: args.source_url ?? parent?.source_url,
        // The schema promises "Defaults to now if omitted" — honor it. A NULL
        // occurred_at makes the event invisible to automation windows (window
        // content filters on occurred_at within [window_start, window_end)).
        occurredAt: args.occurred_at ?? new Date().toISOString(),
        semanticType,
        metadata: eventMetadata,
        parentOriginId: parent?.origin_id,
        createdBy: authorUserId,
        clientId: eventClientId(ctx),
        supersedesEventId: args.supersedes_event_id ?? null,
      }, insertOptions);
    } catch (error) {
      // No row of ours references these artifacts on any branch below — the
      // idempotency loser returns the winner's event, and everything else
      // rethrows — so they are unreachable bytes unless we delete them here.
      await deleteMaterializedArtifacts(publishedArtifactIds);
      // Two replicas may race after the preflight read. The unique index is the
      // lock; the loser resolves and returns the winner's durable event.
      if (
        args.idempotency_key &&
        (isUniqueViolation(error, 'idx_events_org_idempotency_key') ||
          (args.supersedes_event_id && isUniqueViolation(error, 'idx_events_superseded_by')))
      ) {
        const winner = await findIdempotentEvent(
          sql,
          ctx.organizationId,
          args.idempotency_key
        );
        if (!winner) {
          if (args.supersedes_event_id && isUniqueViolation(error, 'idx_events_superseded_by')) {
            throw new ToolUserError(
              `Cannot supersede event ${args.supersedes_event_id}: already superseded by a concurrent write`,
              409
            );
          }
          throw error;
        }
        if (winner.semantic_type !== semanticType) {
          throw new ToolUserError(
            `Idempotency key '${args.idempotency_key}' already belongs to semantic type '${winner.semantic_type}'`,
            409
          );
        }
        if (winner.supersedes_event_id !== (args.supersedes_event_id ?? null)) {
          throw new ToolUserError(
            `Idempotency key '${args.idempotency_key}' already belongs to a different supersede target`,
            409
          );
        }
        await requireReadableEvent(sql, receiptRead, winner.id);
        row = winner;
        inserted = false;
        persistedMetadata = winner.metadata;
      } else if (args.supersedes_event_id && isUniqueViolation(error, 'idx_events_superseded_by')) {
        // The "already superseded?" SELECT above is non-atomic: two concurrent
        // supersedes can both pass the read. Surface the index conflict cleanly.
        throw new ToolUserError(
          `Cannot supersede event ${args.supersedes_event_id}: already superseded by a concurrent write`,
          409
        );
      } else {
        throw error;
      }
    }
  }

  logger.info(
    {
      id: row.id,
      entity_ids: access.entityIds,
      semantic_type: semanticType,
      supersedes: args.supersedes_event_id,
      idempotent_replay: !inserted,
    },
    inserted ? 'Content saved via save_memory' : 'Content save replay returned existing event'
  );

  // Track the automation reaction. The declared source is caller input; the
  // shared rule prefers a reaction session's own stamped identity over it and
  // credits nobody for an id belonging to another organization. Resolve it
  // whenever a row was inserted, not only when a source was declared: a
  // reaction carries the stamped pair and declares nothing, so gating on the
  // declaration left its write recorded against no Automation at all.
  const reactionAttribution = inserted
    ? await resolveAutomationAttribution(ctx, args.automation_source)
    : null;
  if (reactionAttribution?.automationId != null && reactionAttribution.runId != null) {
    await trackAutomationReaction({
      organizationId: ctx.organizationId,
      automationId: reactionAttribution.automationId,
      sourceRunId: reactionAttribution.runId,
      reactionType: 'content_saved',
      toolName: 'save_memory',
      toolArgs: { entity_ids: access.entityIds, semantic_type: semanticType, title: args.title },
      entityId: access.entityIds[0],
    }).catch((err) => {
      logger.warn({ err, automationSource: args.automation_source }, 'trackAutomationReaction failed');
    });
  }

  // Read real semantic-index readiness for this specific event rather than
  // asserting a fixed 'pending', and read back the persisted payload the inline
  // card renders.
  //
  // This used to be gated on the caller having negotiated MCP Apps, on the
  // theory that a client which cannot render the payload should not pay to ship
  // it. That theory died on prod: claude.ai renders the card while declaring no
  // Apps capability at all, so the gate handed it a card with no body. The
  // declaration is not a usable proxy for "can render" — the tool binding
  // stopped being gated on it for the same reason (see mcp-handler.ts) — and
  // the payload has to follow the binding, or the host mounts an empty widget.
  //
  // The cost is small and bounded: this is the content the caller just sent us,
  // echoed back to the surface that displays it. What still opts out is a
  // nested SDK save inside `run_sdk`, which mounts no card of its own — see
  // `headlessResult`. The per-column CASE keeps that a single round trip.
  // `indexingStatusSql` is built from the predicates the embed backfill and
  // worker use, so callers can never disagree with the pipeline on what
  // "indexed" means, and `read_knowledge` reports the same status for the row.
  // Embeddings are usually produced by the async backfill (so this is 'pending'),
  // but when one is supplied inline the row is already searchable.
  const savedId = Number(row.id);
  const shouldReadInlinePayload = ctx.headlessResult !== true;
  const [savedEvent] = await sql`
    SELECT
      CASE WHEN ${shouldReadInlinePayload} THEN e.payload_type END AS payload_type,
      CASE WHEN ${shouldReadInlinePayload} THEN e.payload_text END AS payload_text,
      CASE WHEN ${shouldReadInlinePayload} THEN e.payload_data END AS payload_data,
      CASE WHEN ${shouldReadInlinePayload} THEN e.payload_template END AS payload_template,
      CASE WHEN ${shouldReadInlinePayload} THEN e.attachments END AS attachments,
      e.origin_id, e.connection_id, e.feed_id,
      CASE WHEN ${shouldReadInlinePayload} THEN e.source_url END AS source_url,
      ${sql.unsafe(
        indexingStatusSql('e', getConfiguredEmbeddingModel(), { superseded: false })
      )} AS indexing_status
    FROM events e WHERE e.id = ${savedId}
  `;
  // The row is already committed, so a read-back miss must never fail the call:
  // reporting an error for a durable write invites a retry that appends a
  // duplicate. Degrade to "not searchable yet" and no inline payload instead.
  const indexingStatus: SaveContentResult['indexing_status'] = savedEvent
    ? (savedEvent.indexing_status as SaveContentResult['indexing_status'])
    : 'pending';
  const searchable = indexingStatus === 'completed';
  if (Array.isArray(savedEvent?.attachments) && savedEvent.attachments.length > 0) {
    const item = {
      id: savedId, attachments: savedEvent.attachments, origin_id: savedEvent.origin_id as string,
      connection_id: savedEvent.connection_id == null ? undefined : Number(savedEvent.connection_id),
      feed_id: savedEvent.feed_id == null ? undefined : Number(savedEvent.feed_id),
    };
    const artifactStore = getLobuCoreServices()?.getArtifactStore() ?? new ArtifactStore();
    refreshEventArtifactDownloadUrls({
      items: [item], ctx, publicGatewayUrl: resolvePublicGatewayUrl(), artifactStore,
    });
    // A file taken from another event stays bound to that event, so a link made
    // for this one cannot open it. Hand back the link the caller gave. The row
    // is committed by now: an unreachable store must not fail the save.
    const binding = eventArtifactBinding({
      organizationId: ctx.organizationId, connectionId: item.connection_id, feedId: item.feed_id, originId: item.origin_id,
    });
    savedEvent.attachments = await Promise.all(
      (savedEvent.attachments as Array<{ artifact_id?: unknown }>).map(async (given, index) =>
        typeof given.artifact_id === 'string'
          && await artifactStore.inspect(given.artifact_id, { binding }).catch(() => given) === null
          ? given : item.attachments[index])
    );
  }

  const inlinePayload =
    shouldReadInlinePayload && savedEvent
      ? {
          payload_type: String(savedEvent.payload_type) as NonNullable<
            SaveContentResult['payload_type']
          >,
          payload_text:
            savedEvent.payload_text == null ? null : String(savedEvent.payload_text),
          payload_data: (savedEvent.payload_data ?? {}) as Record<string, unknown>,
          payload_template:
            savedEvent.payload_template == null
              ? null
              : (savedEvent.payload_template as Record<string, unknown>),
          attachments: Array.isArray(savedEvent.attachments) ? savedEvent.attachments : [],
          source_url:
            savedEvent.source_url == null ? null : String(savedEvent.source_url),
        }
      : null;
  const boundedInlinePayload =
    inlinePayload &&
    Buffer.byteLength(JSON.stringify(inlinePayload), 'utf8') <=
      SAVE_MEMORY_INLINE_PAYLOAD_MAX_BYTES
      ? inlinePayload
      : null;

  const result: SaveContentResult = {
    id: savedId,
    entity_ids: Array.isArray(row.entity_ids) ? row.entity_ids.map(Number) : access.entityIds,
    title: row.title as string | null,
    semantic_type: semanticType,
    // When present, this is the exact durable payload, not the caller's
    // arguments: it keeps idempotent retries honest and gives MCP App hosts the
    // same event the Lobu Activity UI reads from Postgres. Absent for headless
    // nested SDK saves and for oversized events, which keep the compact receipt
    // and the exact-read id rather than exceeding the App snapshot limit.
    ...(boundedInlinePayload ?? {}),
    created_at: String(row.created_at),
    // Row is committed by now; exact reads by id are available from this instant.
    durable_at: String(row.created_at),
    indexing_status: indexingStatus,
    searchable,
    created: inserted,
    metadata: persistedMetadata,
    unlinked: unlinkedFromMetadata(persistedMetadata),
    // `knowledge.read` takes `content_ids` (array) — a singular `content_id`
    // is rejected as an unknown argument, so the self-documenting hint must
    // use the exact shape the reader accepts.
    exact_read: {
      method: 'client.knowledge.read',
      content_ids: [savedId],
    },
  };
  if (args.supersedes_event_id) {
    result.supersedes_event_id = args.supersedes_event_id;
  }

  const viewUrl = await buildEventViewUrl(ctx, result.id);
  if (viewUrl) {
    result.view_url = viewUrl;
  }

  return result;
}
