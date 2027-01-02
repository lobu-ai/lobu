/**
 * Centralized event insertion.
 *
 * Every row in the `events` table should go through this module so we have
 * a single place for validation, defaults, and future hooks (e.g. embeddings).
 */

import { retryWithBackoff } from '@lobu/core';
import { canRestoreParentConnection } from '../authz/event-inheritance';
import { type DbClient, getDb, parsePgNumberArray } from '../db/client';
import { notifyEventContentChanged } from '../events/emitter';
import { withoutFileLinks } from '../gateway/files/artifact-store';
import { stripIdentityScopeProjectionMetadata } from '../identity/scope-projection';
import { getActingAutomationScope } from './acting-automation-context';
import {
  enqueueWorkspaceEventActivations,
  findSubscribedWorkspaceEventTypes,
  loadRunEventCausality,
} from '../automations/workspace-event-enqueue';
import { WorkspaceEventCausalityLimitError } from '../automations/workspace-event-contract';
import {
  AUDIT_EVENT_TYPE_METADATA_KEY,
  AUDIT_IDEMPOTENCY_KEY_PREFIX,
  type AuditEventType,
  formatAuditEventType,
} from './audit-event-type';
import type {
  AuditLifecycleSubject,
  EdgeOp,
} from '../automations/platform-event-catalog';
import {
  type AuditResourceKind,
  type ConfigResourceKind,
  redactConfigState,
  type WorkspaceAuditResourceKind,
} from './config-redaction';
import {
  lookupGeoEnrichment,
  mergeEnrichedMetadata,
} from './geo-enrichment';
import { dequeueEmbeddedEvent } from './embeddings';
import logger from './logger';
import { isUniqueViolation } from './pg-errors';
import { toPgText, toPgTextDeep } from './pg-text';
import {
  isBrowserConnectorKey,
  sanitizeBrowserIngestionFields,
  sanitizeBrowserText,
} from './browser-ingestion-sanitizer';

/**
 * Single bounded retry for the fire-and-forget audit writers below
 * (recordChangeEvent / recordLifecycleEvent). One retry after a short delay
 * rides out transient DB blips (pool checkout timeout, failover) without
 * turning the audit path into a queue; a persistent failure is surfaced at
 * error level instead of being silently dropped.
 */
const AUDIT_EVENT_RETRY = { maxRetries: 1, baseDelay: 500 } as const;

// Namespace for pg_advisory_xact_lock(key1, key2) used to serialize the
// dedup-on-(connection_id, origin_id) read-then-insert path below. Kept in the
// signed int32 range required by PostgreSQL's two-key advisory lock overload.
// "evdd" = events-dedup.
const EVENT_DEDUP_LOCK_NAMESPACE = 0x65766464;

/**
 * Stable 32-bit FNV-1a hash of `connection_id:origin_id`, used as the second
 * key for pg_advisory_xact_lock. Concurrent ingests of the SAME item
 * (same connection + origin) serialize on this key; different items never
 * contend. Collisions only cost a little extra serialization, never
 * correctness.
 */
export function eventDedupLockKey(connectionId: number, originId: string): number {
  let hash = 0x811c9dc5;
  const s = `${connectionId}:${originId}`;
  for (let i = 0; i < s.length; i++) {
    hash ^= s.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash | 0;
}

/** Serialize writes for one connection-scoped source identity in a transaction. */
export async function lockEventDedupIdentity(
  sql: DbClient,
  connectionId: number,
  originId: string
): Promise<void> {
  const lockKey = eventDedupLockKey(connectionId, originId);
  await sql`
    SELECT pg_advisory_xact_lock(${EVENT_DEDUP_LOCK_NAMESPACE}, ${lockKey})
  `;
}

/**
 * Take every identity lock one transaction will need, up front and in lock-key
 * order. Two transactions that each write several identities and lock them as
 * they go deadlock when they meet the same pair in opposite order; a single
 * global order cannot form that cycle. `lockEventDedupIdentity` on one of these
 * identities later in the same transaction is then a no-op re-acquire.
 */
export async function lockEventDedupIdentities(
  sql: DbClient,
  connectionId: number,
  originIds: readonly string[]
): Promise<void> {
  const keys = [...new Set(originIds.map((originId) => eventDedupLockKey(connectionId, originId)))];
  keys.sort((a, b) => a - b);
  for (const key of keys) {
    await sql`SELECT pg_advisory_xact_lock(${EVENT_DEDUP_LOCK_NAMESPACE}, ${key})`;
  }
}

// ============================================
// Types
// ============================================

export interface InsertEventParams {
  entityIds: number[];
  organizationId: string | null;
  originId: string;

  title?: string | null;
  payloadType?: 'text' | 'markdown' | 'json_template' | 'media' | 'empty';
  content?: string | null;
  payloadData?: Record<string, unknown>;
  payloadTemplate?: Record<string, unknown> | null;
  attachments?: unknown[];
  authorName?: string | null;
  sourceUrl?: string | null;
  /** Source-side timestamp. Defaults to insert time when omitted — a NULL
   *  occurred_at is excluded by date windows and can prevent cursor pagination,
   *  so "recorded now" is the better approximation. */
  occurredAt?: Date | string | null;
  semanticType: string;
  originType?: string | null;
  metadata?: Record<string, unknown>;

  /** Connector-sourced fields */
  connectorKey?: string | null;
  connectionId?: number | null;
  feedKey?: string | null;
  feedId?: number | null;
  runId?: number | null;
  /**
   * The Automation that PRODUCED this row, and the version of it that ran.
   * Produced, never analyzed — an Automation reading an event does not stamp it.
   *
   * Set it on the first write. A supersede copies producer/source lineage
   * from the predecessor — omit or null cannot drop it. A later number
   * restamps this version (new run / prompt version). Self-exclusion keys on
   * this column; human corrections do not clear the producer stamp.
   */
  automationId?: number | null;
  automationVersionId?: number | null;
  parentOriginId?: string | null;
  score?: number | null;
  embedding?: number[] | null;
  /** Model/version stamp that produced `embedding`; persisted so vector spaces never mix. */
  embeddingModel?: string | null;
  interactionType?: 'none' | 'approval' | 'suggestion';
  interactionStatus?:
    | 'pending'
    | 'approved'
    | 'rejected'
    | 'completed'
    | 'failed'
    // Non-blocking suggested actions: 'current' while shown, superseded or
    // cleared by a later successful turn rather than resolved by a click.
    | 'current'
    | null;
  interactionInputSchema?: Record<string, unknown> | null;
  interactionInput?: Record<string, unknown> | null;
  interactionOutput?: Record<string, unknown> | null;
  interactionError?: string | null;
  supersedesEventId?: number | null;

  /**
   * Stable identity of the THING this row is a version of, for writers that
   * have one. `events.id` is a stored-version id — a supersede mints a new one
   * — so it can never serve as cross-version identity.
   *
   * Namespaces that claim uniqueness get their own partial unique index over
   * chain ROOTS (see `idx_events_identity_root_automation`), which is what makes
   * "exactly one current version per thing" a database guarantee rather than a
   * convention two concurrent writers can silently violate. Roots, not live
   * heads: this function inserts the successor before stamping the
   * predecessor's `superseded_by`, so both are briefly live and a live-head
   * index would reject every ordinary supersede. Uniqueness is declared per
   * namespace on purpose: `entity_identities` instead enforces one blanket
   * index across every namespace, so a namespace that should not be unique has
   * no way to say so.
   *
   * Rows with no stable identity (messages, notes, tombstones, change audits)
   * leave this unset — there is no "current version of" a one-shot event.
   */
  identity?: { ns: string; key: string } | null;

  /** Audit */
  createdBy?: string | null;
  clientId?: string | null;
}

/**
 * How an insertEvent call settled.
 *
 * `state_updated` means durable content matched an existing head and only
 * volatile source state (engagement counters, `updated_at`) was reconciled onto
 * that row in place — no new stored version, no new vector. Consumers that
 * treat `superseded` as "the source item changed" should treat this the same
 * way; consumers that commit per-version side effects (artifacts, workspace
 * event activations) should treat it as `unchanged`.
 */
export type EventChangeKind = 'inserted' | 'superseded' | 'unchanged' | 'state_updated';

export interface InsertedEvent {
  id: number;
  entity_ids: number[] | null;
  origin_id: string;
  title: string | null;
  semantic_type: string;
  created_at: string;
  /** Whether this call landed a new immutable row or reused identical state. */
  change: EventChangeKind;
  /** Prior head's activity time when onConflictUpdate superseded a source item. */
  previous_occurred_at?: string | null;
}

/** Key-order-independent JSON serialization for semantic equality checks. */
export function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  // Honor toJSON as JSON.stringify does. A Date has no enumerable keys, so
  // without this every timestamp (Postgres returns them as Date) would
  // serialize as {} and two different instants would compare equal.
  const toJSON = (value as { toJSON?: unknown }).toJSON;
  if (typeof toJSON === 'function') return stableJson(toJSON.call(value));
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b)
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
}

/**
 * The fields of a materialized attachment that survive re-publication.
 *
 * Everything else on the reference is minted per publication and says nothing
 * about whether the attachment changed. `artifact_id` and `download_url` are
 * obviously so. `filename` is too, and less obviously: the retired
 * whatsapp.local bridge named voice notes with a fresh UUID each time, so prod
 * still carries supersede chains where the same 18623 bytes were stored as
 * `1c692a09-….opus` and then `cc9eab3c-….opus`. `size_bytes` and `duration_ms`
 * are derived from the bytes, so `sha256` already covers them.
 */
const DURABLE_ATTACHMENT_KEYS = ['kind', 'mime_type', 'sha256'] as const;

/**
 * Dedup view of `events.attachments`.
 *
 * A re-sync re-publishes the same bytes, so comparing attachments raw makes
 * every re-sync look like a new version and supersedes forever — prod has
 * three stored versions of one voice note that differ only by re-publication.
 * An attachment IS its bytes, so a materialized one is compared on its content
 * hash and how it is presented, and nothing else.
 *
 * Reducing to those keys is conditional on `sha256` being present, and the
 * condition is load-bearing rather than defensive. An attachment without one
 * was not published by us (a connector may reference an artifact it already
 * owns), so its `artifact_id` is durable identity, not a per-publication
 * accident — dropping it would collapse two distinct references into one. Rows
 * written before this field existed also land here, so the first re-sync after
 * deploy supersedes once and is stable from then on.
 *
 * Deliberate consequence: renaming an attachment without changing its bytes no
 * longer mints a new stored version.
 */
function semanticAttachmentState(attachments: unknown[] | undefined): string {
  if (!Array.isArray(attachments)) return stableJson([]);
  return stableJson(
    withoutFileLinks(attachments).map((attachment) => {
      if (!attachment || typeof attachment !== 'object' || Array.isArray(attachment)) {
        return attachment;
      }
      const record = attachment as Record<string, unknown>;
      if (typeof record.sha256 !== 'string' || record.sha256.length === 0) return record;
      const durable: Record<string, unknown> = {};
      for (const key of DURABLE_ATTACHMENT_KEYS) {
        if (record[key] !== undefined) durable[key] = record[key];
      }
      return durable;
    })
  );
}

/**
 * Metadata keys whose value is a point-in-time observation of source state, not
 * something anyone authored.
 *
 * Measured on the 200,000 most recent supersede pairs in prod: 164,915 (82.5%)
 * differed ONLY in `score`/`metadata` with title, payload_text and attachments
 * byte-identical. Comparing metadata raw therefore minted a whole new stored
 * version — a duplicate row, a duplicate 768-dim vector and a permanent ivfflat
 * entry — every time an upvote landed.
 *
 * Same reasoning as DURABLE_ATTACHMENT_KEYS above, which already fixed this
 * exact class for attachments (they now differ in 7 of 200,000 pairs). These
 * keys are excluded from the durable comparison and written in place instead.
 */
const VOLATILE_METADATA_KEYS = new Set([
  'score',
  'upvote_ratio',
  'reply_count',
  'comments',
  'num_comments',
  'view_count',
  'like_count',
  'retweet_count',
  'quote_count',
  'bookmark_count',
  'rank',
  'updated_at',
]);

/**
 * Dedup view of `events.metadata`: everything a human or connector authored,
 * with the volatile observations stripped. Two payloads equal under this
 * projection describe the same content even if the counters moved.
 */
function durableMetadataState(metadata: Record<string, unknown> | null | undefined): string {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return stableJson(metadata ?? {});
  }
  const durable: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (!VOLATILE_METADATA_KEYS.has(key)) durable[key] = value;
  }
  return stableJson(durable);
}

/** The volatile subset actually present on an incoming payload. */
function volatileMetadataPatch(
  metadata: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return patch;
  for (const [key, value] of Object.entries(metadata)) {
    if (VOLATILE_METADATA_KEYS.has(key)) patch[key] = value;
  }
  return patch;
}

function normalizedTimestamp(value?: Date | string | null): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

async function findCurrentEventByOrigin(
  sql: DbClient,
  params: InsertEventParams
): Promise<
  | {
      id: number;
      entity_ids: number[] | null;
      origin_id: string;
      created_at: string;
      title: string | null;
      payload_text: string | null;
      payload_type: string;
      payload_data: Record<string, unknown>;
      payload_template: Record<string, unknown> | null;
      attachments: unknown[];
      author_name: string | null;
      source_url: string | null;
      occurred_at: string | null;
      semantic_type: string;
      origin_type: string | null;
      metadata: Record<string, unknown>;
      score: number | null;
      origin_parent_id: string | null;
      interaction_type: string;
      interaction_status: string | null;
      interaction_input_schema: Record<string, unknown> | null;
      interaction_input: Record<string, unknown> | null;
      interaction_output: Record<string, unknown> | null;
      interaction_error: string | null;
    }
  | undefined
> {
  if (!params.connectionId || !params.originId) return undefined;

  const rows = await sql`
    SELECT e.id, e.entity_ids, e.origin_id, e.created_at, e.title, e.payload_text, e.payload_type, e.payload_data, e.payload_template,
           e.attachments, e.author_name, e.source_url, e.occurred_at, e.semantic_type, e.origin_type,
           e.metadata, e.score, e.origin_parent_id, e.interaction_type, e.interaction_status,
           e.interaction_input_schema, e.interaction_input, e.interaction_output, e.interaction_error
    FROM events e
    WHERE e.organization_id = ${params.organizationId}
      AND e.connection_id = ${params.connectionId}
      AND e.origin_id = ${params.originId}
      AND NOT EXISTS (
        SELECT 1 FROM events newer WHERE newer.supersedes_event_id = e.id
      )
    ORDER BY e.created_at DESC, e.id DESC
    LIMIT 1
  `;

  return rows[0] as any;
}

/**
 * Browser tabs fold their unread count into the document title, so a
 * page_visit's title is volatile in exactly the way `metadata` already is:
 * the badge moving in and out ("(3) WhatsApp" vs "WhatsApp") made one feed
 * supersede 93.6% of everything it wrote over a measured 3-day prod window
 * (#3328). Compare page_visit titles badge-normalized — the URL is the
 * identity, and a genuine title change still mints a new version.
 */
const UNREAD_BADGE_PREFIX = /^\(\d+\)\s+/;
function semanticEventTitle(
  title: string | null | undefined,
  semanticType: string | null | undefined
): string | null {
  const value = title ?? null;
  if (value === null || semanticType !== 'page_visit') return value;
  return value.replace(UNREAD_BADGE_PREFIX, '');
}

function isSemanticallyEqual(
  existing: NonNullable<Awaited<ReturnType<typeof findCurrentEventByOrigin>>>,
  params: InsertEventParams
): boolean {
  return (
    stableJson([...new Set(parsePgNumberArray(existing.entity_ids))].sort((a, b) => a - b)) ===
      stableJson([...new Set(params.entityIds)].sort((a, b) => a - b)) &&
    semanticEventTitle(existing.title, params.semanticType) ===
      semanticEventTitle(params.title, params.semanticType) &&
    (existing.payload_text ?? null) === (params.content ?? null) &&
    existing.payload_type === (params.payloadType ?? 'text') &&
    stableJson(existing.payload_data ?? {}) === stableJson(params.payloadData ?? {}) &&
    stableJson(existing.payload_template ?? null) === stableJson(params.payloadTemplate ?? null) &&
    semanticAttachmentState(existing.attachments) ===
      semanticAttachmentState(params.attachments) &&
    (existing.author_name ?? null) === (params.authorName ?? null) &&
    (existing.source_url ?? null) === (params.sourceUrl ?? null) &&
    // Only compare occurred_at when the caller supplied one. Insert defaults a
    // missing occurred_at to now(), so an occurredAt-less re-upsert comparing
    // null against the stamped default would supersede on every re-sync.
    (params.occurredAt == null ||
      normalizedTimestamp(existing.occurred_at ?? null) ===
        normalizedTimestamp(params.occurredAt)) &&
    existing.semantic_type === params.semanticType &&
    (existing.origin_type ?? null) === (params.originType ?? null) &&
    // Volatile observations (counters, `updated_at`) are deliberately absent
    // from this comparison and from `score` below — they are reconciled in
    // place by applyVolatileState instead of minting a new stored version.
    durableMetadataState(existing.metadata) === durableMetadataState(params.metadata) &&
    // Compare the value a supersede would WRITE: a null parentOriginId copies
    // the predecessor's parent (EVENT_SUPERSEDE_RULES), so only a caller-supplied
    // parent can differ. Comparing the raw param would re-supersede a
    // copied-parent head on every parentless re-sync, forever.
    (params.parentOriginId == null ||
      (existing.origin_parent_id ?? null) === params.parentOriginId) &&
    existing.interaction_type === (params.interactionType ?? 'none') &&
    (existing.interaction_status ?? null) === (params.interactionStatus ?? null) &&
    stableJson(existing.interaction_input_schema ?? null) ===
      stableJson(params.interactionInputSchema ?? null) &&
    stableJson(existing.interaction_input ?? null) ===
      stableJson(params.interactionInput ?? null) &&
    stableJson(existing.interaction_output ?? null) ===
      stableJson(params.interactionOutput ?? null) &&
    (existing.interaction_error ?? null) === (params.interactionError ?? null)
  );
}

/**
 * Reconcile volatile source state on the CURRENT row instead of superseding it.
 *
 * `events` is append-only by convention, but the DB-enforced invariant is
 * narrower: the only trigger on the table is `trg_events_append_only`, and it
 * is BEFORE DELETE. The ledger's job is to preserve what was authored; an
 * upvote count observed at read time is not an utterance, so it is reconciled
 * rather than versioned. The counter time-series is deliberately not retained —
 * it previously existed only as ~1.8M duplicate rows that nothing queried.
 *
 * `metadata || patch` merges just the volatile keys, so identity keys behind the
 * expression indexes on this table (`metadata->>'email'`, `->>'phone'`, …) are
 * left untouched. A volatile key REMOVED upstream is not unset — merging is
 * intentional, since a connector omitting a counter on one sync should not drop
 * the last known value.
 *
 * Returns true when a write actually happened.
 */
async function applyVolatileState(
  eventId: number,
  existing: { metadata: Record<string, unknown> | null; score: number | null },
  params: InsertEventParams,
  sql: DbClient
): Promise<boolean> {
  const patch = volatileMetadataPatch(params.metadata);
  const existingVolatile = volatileMetadataPatch(existing.metadata);
  const scoreChanged = Number(existing.score ?? 0) !== Number(params.score ?? 0);
  // The dirty check mirrors the merge below: an omitted counter is preserved,
  // not unset, so it must not count as a change either — comparing the raw
  // volatile sets instead would report `state_updated` (and fire a declared
  // updated_event_type) on every sync once a connector omits a key it once sent.
  const metadataChanged =
    stableJson({ ...existingVolatile, ...patch }) !== stableJson(existingVolatile);
  if (!scoreChanged && !metadataChanged) return false;

  await sql`
    UPDATE events
       SET score = ${params.score ?? null},
           metadata = COALESCE(metadata, '{}'::jsonb) || ${sql.json(patch)}::jsonb
     WHERE id = ${eventId}
  `;
  return true;
}

async function upsertEmbedding(
  eventId: number,
  embedding: number[] | null | undefined,
  embeddingModel: string | null | undefined,
  sql: DbClient = getDb()
): Promise<void> {
  if (!embedding || embedding.length === 0) return;
  // An unstamped vector is unusable — search scopes vector comparison to the
  // configured model — so skip it and let the embed backfill produce a properly
  // stamped one.
  if (!embeddingModel) return;
  const vectorLiteral = `[${embedding.join(',')}]`;
  const replaceIfLive = async (activeSql: DbClient): Promise<void> => {
    // Serialize every runtime embedding writer with the supersede UPDATE. A
    // refresh of semantically unchanged content can otherwise block behind the
    // predecessor deletion, then recreate that dead row after the supersede
    // commits. This path can later update volatile event state, so take the
    // stronger lock before touching event_embeddings; upgrading FOR SHARE after
    // a completion writer takes its own SHARE lock creates a lock cycle. Keep
    // the lock order events -> event_embeddings everywhere.
    const liveEvent = await activeSql`
      SELECT id
      FROM events
      WHERE id = ${eventId}
        AND superseded_by IS NULL
      FOR NO KEY UPDATE
    `;
    // Replace this (event, model)'s chunk set with a single chunk-0 row, scoped
    // to the model so old/new models can coexist during a zero-downtime swap
    // (PK is event_id + embedding_model + chunk_index). Delete first even when
    // the event is already dead, so this path also heals a stale row left by an
    // older writer; the liveness lock keeps a writer that saw the event live
    // from racing a superseder past the INSERT below.
    await activeSql`DELETE FROM event_embeddings WHERE event_id = ${eventId} AND embedding_model = ${embeddingModel}`;
    if (liveEvent.length === 0) return;
    await activeSql`
      INSERT INTO event_embeddings (event_id, chunk_index, embedding, embedding_model)
      VALUES (${eventId}, 0, ${vectorLiteral}::vector, ${embeddingModel})
    `;
    await dequeueEmbeddedEvent(activeSql, eventId, embeddingModel);
  };

  // Existing insertEvent supersede/dedup callers already pass a transaction
  // handle. Plain inserts use the pool, so open a short transaction here to
  // keep the liveness lock through delete + insert.
  if (typeof sql.savepoint === 'function') {
    await replaceIfLive(sql);
  } else {
    await sql.begin(async (tx) => replaceIfLive(tx));
  }
}

/**
 * What a new stored version takes from the row it supersedes, for every
 * `events` column:
 * - `chain`: the predecessor's, except for restoring an absent connection
 *   on a legacy reply to the same source, and an Automation output whose
 *   access was resolved from its run (`accessResolved`). Source and identity
 *   belong to the chain; identity cannot first appear on a successor because
 *   uniqueness is rooted at supersedes_event_id NULL.
 * - `lineage`: the caller's value, else the predecessor's. Omit or null cannot
 *   drop it; a later value restamps this version (new run, prompt version, or
 *   the client that wrote it). Browser containment may redact the inherited
 *   parent before insertion.
 * - `version`: this write's own value, or one the insert derives.
 *
 * Every column is listed so that a new one is a decision rather than a silent
 * drop; `insert-event-lineage.test.ts` compares this map with the live table.
 */
export const EVENT_SUPERSEDE_RULES = {
  id: 'version',
  organization_id: 'version',
  entity_ids: 'version',
  origin_id: 'version',
  title: 'version',
  payload_type: 'version',
  payload_text: 'version',
  payload_data: 'version',
  payload_template: 'version',
  attachments: 'version',
  metadata: 'version',
  score: 'version',
  author_name: 'version',
  source_url: 'version',
  occurred_at: 'version',
  created_at: 'version',
  origin_parent_id: 'lineage',
  origin_type: 'version',
  connector_key: 'chain',
  connection_id: 'chain',
  feed_key: 'chain',
  feed_id: 'chain',
  run_id: 'lineage',
  automation_id: 'lineage',
  automation_version_id: 'lineage',
  semantic_type: 'version',
  client_id: 'lineage',
  created_by: 'version',
  interaction_type: 'version',
  interaction_status: 'version',
  interaction_input_schema: 'version',
  interaction_input: 'version',
  interaction_output: 'version',
  interaction_error: 'version',
  supersedes_event_id: 'version',
  superseded_by: 'version',
  content_length: 'version',
  search_tsv: 'version',
  identity_ns: 'chain',
  identity_key: 'chain',
} as const satisfies Record<string, 'chain' | 'lineage' | 'version'>;

type SupersedeRules = typeof EVENT_SUPERSEDE_RULES;
type InheritedColumn = {
  [C in keyof SupersedeRules]: SupersedeRules[C] extends 'version' ? never : C;
}[keyof SupersedeRules];
type EventLineage = Record<InheritedColumn, string | number | null>;

const INHERITED_COLUMNS = (Object.keys(EVENT_SUPERSEDE_RULES) as Array<keyof SupersedeRules>)
  .filter((column): column is InheritedColumn => EVENT_SUPERSEDE_RULES[column] !== 'version');

function requestedLineage(params: InsertEventParams): EventLineage {
  return {
    origin_parent_id: params.parentOriginId ?? null,
    connector_key: params.connectorKey ?? null,
    connection_id: params.connectionId ?? null,
    feed_key: params.feedKey ?? null,
    feed_id: params.feedId ?? null,
    run_id: params.runId ?? null,
    automation_id: params.automationId ?? null,
    automation_version_id: params.automationVersionId ?? null,
    client_id: params.clientId ?? null,
    identity_ns: params.identity?.ns ?? null,
    identity_key: params.identity?.key ?? null,
  };
}

async function loadPredecessorLineage(
  sql: DbClient,
  supersedesEventId: number,
  organizationId: string | null
): Promise<EventLineage> {
  // The column list is the fixed INHERITED_COLUMNS constant, never input.
  const rows = (await sql.unsafe(
    `SELECT ${INHERITED_COLUMNS.join(', ')} FROM events
     WHERE id = $1 AND organization_id = $2
     LIMIT 1`,
    [supersedesEventId, organizationId]
  )) as EventLineage[];
  if (!rows[0]) {
    throw new Error(
      `insertEvent: cannot supersede event ${supersedesEventId} — not found in organization ${organizationId}`
    );
  }
  return rows[0];
}

function successorLineage(
  prior: EventLineage,
  requested: EventLineage,
  accessResolved: boolean
): EventLineage {
  if (
    accessResolved ||
    (requested.connection_id != null &&
      canRestoreParentConnection(prior, requested.origin_parent_id))
  ) {
    prior = { ...prior, connection_id: requested.connection_id };
  }
  return Object.fromEntries(
    INHERITED_COLUMNS.map((column) => [
      column,
      EVENT_SUPERSEDE_RULES[column] === 'chain'
        ? prior[column]
        : (requested[column] ?? prior[column]),
    ])
  ) as EventLineage;
}

function isEventsClientIdForeignKeyViolation(error: unknown): boolean {
  const err = error as {
    code?: unknown;
    constraint?: unknown;
    constraint_name?: unknown;
    message?: unknown;
  };
  if (err?.code !== '23503') return false;
  return (
    err.constraint === 'events_client_id_fkey' ||
    err.constraint_name === 'events_client_id_fkey' ||
    (typeof err.message === 'string' && err.message.includes('events_client_id_fkey'))
  );
}

/**
 * Insert a single event into the events table.
 *
 * Returns the inserted row (id, entity_ids, title, semantic_type, created_at).
 * If `onConflictUpdate` is true, performs an upsert on (connection_id, origin_id).
 * If `sql` is passed, the insert runs on that (transaction-bound) handle
 * instead of the singleton pool — used by the identity engine to keep its
 * fact + derivation writes atomic.
 */
export async function insertEvent(
  params: InsertEventParams,
  options?: {
    onConflictUpdate?: boolean;
    sql?: DbClient;
    /** Raw browser identity used only to supersede a pre-containment row. */
    sourceOriginId?: string;
    /** Transactional hook for durable derived work such as Automation runs. */
    afterPersist?: (event: InsertedEvent, sql: DbClient) => Promise<void>;
    /**
     * Set only after connector attribution has scrubbed and rebuilt the
     * server-owned identity-scope projection keys from durable identities.
     */
    trustedIdentityScopeProjections?: boolean;
    /**
     * `connectionId` already accounts for the superseded row (`inheritEventAccess`
     * with run sources): store it as given instead of the predecessor's, so a
     * new version can move under a stricter connection.
     */
    accessResolved?: boolean;
    /**
     * False only for rows written as a side effect of serving a read (the
     * tool-invocation audit): a content invalidation there makes every
     * client refetch write the row that invalidates the next refetch.
     */
    notifyContentChange?: boolean;
  }
): Promise<InsertedEvent> {
  if (params.organizationId === null && options?.afterPersist) {
    throw new Error('Workspace activation requires an organization');
  }
  // This is the physical write funnel for event content. Connector items,
  // Automation output, and approval metadata all converge here. toPgTextDeep
  // preserves Dates and other class instances.
  params = toPgTextDeep(params) as InsertEventParams;
  if (params.attachments) params = { ...params, attachments: withoutFileLinks(params.attachments) };
  if (!options?.trustedIdentityScopeProjections) {
    params = {
      ...params,
      metadata: stripIdentityScopeProjectionMetadata(params.metadata),
    };
  }
  const sourceOriginId = toPgText(options?.sourceOriginId ?? params.originId);
  const notifyContentChange = options?.notifyContentChange !== false;
  const sql = options?.sql ?? getDb();
  // Explicit successors inherit connector lineage from their predecessor even
  // when the caller omits (or disagrees about) connectorKey.
  const inheritedConnectorRows = params.supersedesEventId != null
    ? ((await sql`
        SELECT connector_key FROM events
        WHERE id = ${params.supersedesEventId}
          AND organization_id = ${params.organizationId}
        LIMIT 1
      `) as Array<{ connector_key: string | null }>)
    : [];
  const browserConnector = isBrowserConnectorKey(
    inheritedConnectorRows[0]?.connector_key ?? params.connectorKey
  );
  if (browserConnector) {
    const sanitized = sanitizeBrowserIngestionFields({
      originId: params.originId,
      parentOriginId: params.parentOriginId,
      title: params.title,
      content: params.content,
      sourceUrl: params.sourceUrl,
      payloadData: params.payloadData,
      payloadTemplate: params.payloadTemplate,
      attachments: params.attachments,
      metadata: params.metadata,
      interactionInput: params.interactionInput,
      interactionOutput: params.interactionOutput,
      interactionError: params.interactionError,
    });
    params = {
      ...params,
      originId: sanitized.originId ?? params.originId,
      parentOriginId: sanitized.parentOriginId,
      title: sanitized.title,
      content: sanitized.content,
      sourceUrl: sanitized.sourceUrl,
      payloadData: sanitized.payloadData,
      payloadTemplate: sanitized.payloadTemplate,
      attachments: sanitized.attachments,
      metadata: sanitized.metadata,
      interactionInput: sanitized.interactionInput,
      interactionOutput: sanitized.interactionOutput,
      interactionError: sanitized.interactionError,
      // A worker may have embedded the unsanitized payload before it reached
      // the gateway. Force the normal server backfill from sanitized
      // payload_text instead of persisting/indexing that vector.
      embedding: undefined,
    };
  }
  // A pre-containment row may still be keyed by the raw browser URL. Use the
  // source identity once for lookup so a fresh sanitized version supersedes
  // it append-only; subsequent retries fall back to the sanitized identity.
  const hasDistinctSourceOrigin = browserConnector && sourceOriginId !== params.originId;
  const sourceOriginLookupParams = hasDistinctSourceOrigin
    ? { ...params, originId: sourceOriginId }
    : params;

  // Reverse-geocode lat/lng → city / admin1 / country once per event,
  // before insert. Silent no-op when the connector hasn't supplied
  // coordinates, when PostGIS / geo_places aren't seeded, or when the
  // nearest place is too far (ocean / desert). Connector-supplied
  // place_name etc. are preserved — enrichment only fills gaps.
  const enrichment = await lookupGeoEnrichment(params.metadata, { sql });
  const enrichedMetadata = mergeEnrichedMetadata(params.metadata, enrichment);
  if (enrichedMetadata !== params.metadata) {
    params = { ...params, metadata: enrichedMetadata };
  }

  const entityIdsValue = params.entityIds.length > 0 ? `{${params.entityIds.join(',')}}` : null;

  // Core find→decide→insert, parameterized on the active SQL handle so it can
  // run either directly on the singleton pool or inside the dedup transaction
  // below (which holds an advisory lock for the duration).
  const runInsert = async (
    activeSql: DbClient
  ): Promise<InsertedEvent> => {
    let supersedesEventId = params.supersedesEventId ?? null;
    let previousOccurredAt: string | null | undefined;

    if (options?.onConflictUpdate) {
      let existing = await findCurrentEventByOrigin(activeSql, sourceOriginLookupParams);
      const existingHasRawBrowserOrigin = existing != null && hasDistinctSourceOrigin;
      if (!existing && hasDistinctSourceOrigin) {
        existing = await findCurrentEventByOrigin(activeSql, params);
      }
      if (existing) {
        const existingHasRawBrowserParent =
          browserConnector &&
          sanitizeBrowserText(existing.origin_parent_id) !== existing.origin_parent_id;
        if (
          !existingHasRawBrowserOrigin &&
          !existingHasRawBrowserParent &&
          isSemanticallyEqual(existing, params)
        ) {
          await upsertEmbedding(existing.id, params.embedding, params.embeddingModel, activeSql);
          // Durable content matched, so no new version is warranted. Volatile
          // observations may still have moved; reconcile them on this row.
          const stateWritten = await applyVolatileState(
            existing.id,
            { metadata: existing.metadata ?? null, score: existing.score ?? null },
            params,
            activeSql
          );
          if (stateWritten && notifyContentChange) {
            await notifyEventContentChanged(activeSql, existing.id);
          }
          const settled: InsertedEvent = {
            id: existing.id,
            entity_ids: existing.entity_ids,
            origin_id: existing.origin_id,
            title: existing.title,
            semantic_type: existing.semantic_type,
            created_at: existing.created_at,
            change: stateWritten ? 'state_updated' : 'unchanged',
          };
          await options?.afterPersist?.(settled, activeSql);
          return settled;
        }
        supersedesEventId = existing.id;
        previousOccurredAt = existing.occurred_at;
      }
    }

    return insertRow(activeSql, supersedesEventId, previousOccurredAt);
  };

  const insertRow = async (
    sql: DbClient,
    supersedesEventId: number | null,
    previousOccurredAt: string | null | undefined
  ): Promise<InsertedEvent> => {
    const requested = requestedLineage(params);
    let lineage =
      supersedesEventId == null
        ? requested
        : successorLineage(
            await loadPredecessorLineage(sql, supersedesEventId, params.organizationId),
            requested,
            options?.accessResolved === true
          );
    if (browserConnector) {
      lineage = {
        ...lineage,
        origin_parent_id:
          sanitizeBrowserText(lineage.origin_parent_id as string | null) ?? null,
      };
    }

    const insertWithClientId = (activeSql: DbClient, clientId: string | null) => activeSql`
    INSERT INTO events (
      entity_ids, organization_id, origin_id, title,
      payload_type, payload_text, payload_data, payload_template, attachments, metadata,
      score, author_name, source_url, occurred_at, origin_parent_id, origin_type,
      connector_key, connection_id, feed_key, feed_id, run_id,
      automation_id, automation_version_id,
      semantic_type, client_id, created_by,
      interaction_type, interaction_status, interaction_input_schema, interaction_input,
      interaction_output, interaction_error, supersedes_event_id,
      identity_ns, identity_key
    ) VALUES (
      ${entityIdsValue}::bigint[],
      ${params.organizationId},
      ${params.originId},
      ${params.title ?? null},
      ${params.payloadType ?? 'text'},
      ${params.content ?? null},
      ${sql.json(params.payloadData ?? {})},
      ${params.payloadTemplate ? sql.json(params.payloadTemplate) : null},
      ${sql.json(params.attachments ?? [])},
      ${sql.json(params.metadata ?? {})},
      ${params.score ?? null},
      ${params.authorName ?? null},
      ${params.sourceUrl ?? null},
      ${params.occurredAt ?? new Date()},
      ${lineage.origin_parent_id},
      ${params.originType ?? null},
      ${lineage.connector_key},
      ${lineage.connection_id},
      ${lineage.feed_key},
      ${lineage.feed_id},
      ${lineage.run_id},
      ${lineage.automation_id},
      ${lineage.automation_version_id},
      ${params.semanticType},
      ${clientId},
      ${params.createdBy ?? null},
      ${params.interactionType ?? 'none'},
      ${params.interactionStatus ?? null},
      ${params.interactionInputSchema ? sql.json(params.interactionInputSchema) : null},
      ${params.interactionInput ? sql.json(params.interactionInput) : null},
      ${params.interactionOutput ? sql.json(params.interactionOutput) : null},
      ${params.interactionError ?? null},
      ${supersedesEventId},
      ${lineage.identity_ns},
      ${lineage.identity_key}
    )
    RETURNING id, entity_ids, origin_id, title, semantic_type, created_at
  `;

  // A synthetic or stale client id (worker/PAT sessions carry `'lobu-worker'`,
  // which has no oauth_clients row) trips `events_client_id_fkey`. The retry
  // must survive the enclosing transaction: the supersede path runs inside
  // `sql.begin`, and a bare failed INSERT aborts the whole transaction — the
  // NULL retry would then die on `current transaction is aborted`. Wrapping
  // the first attempt in a savepoint (only available on tx handles) rolls
  // back cleanly so the NULL retry runs against a live transaction. On the
  // plain pool handle there is no transaction to abort, so no savepoint is
  // needed.
  const clientId = lineage.client_id as string | null;
  let result: Awaited<ReturnType<typeof insertWithClientId>>;
  const inTransaction = typeof sql.savepoint === 'function';
  try {
    result = inTransaction
      ? await sql.savepoint((sp) => insertWithClientId(sp, clientId))
      : await insertWithClientId(sql, clientId);
  } catch (error) {
    if (!clientId || !isEventsClientIdForeignKeyViolation(error)) {
      throw error;
    }
    logger.warn(
      { clientId },
      '[insert-event] retrying insert with client_id NULL — referenced oauth_clients row no longer exists'
    );
    result = await insertWithClientId(sql, null);
  }

  const inserted = result[0] as InsertedEvent | undefined;
  if (!inserted) {
    // INSERT ... RETURNING should always yield a row for a successful insert.
    // An empty result means either (a) a BEFORE INSERT trigger silently
    // RETURNed NULL (none in our schema today), or (b) postgres.js dropping
    // the rows for an obscure reason. Neither should drop events on the
    // floor — convert the cryptic `Cannot read
    // properties of undefined (reading 'id')` into a real error with
    // diagnostic context so we can root-cause when it next happens.
    logger.error(
      {
        originId: browserConnector ? '[browser-origin]' : params.originId,
        connectionId: params.connectionId,
        organizationId: params.organizationId,
        semanticType: params.semanticType,
        connectorKey: params.connectorKey,
        feedKey: params.feedKey,
      },
      '[insert-event] INSERT ... RETURNING returned no rows — event not persisted'
    );
    throw new Error(
      `insertEvent: INSERT RETURNING came back empty for ` +
        `origin_id=${browserConnector ? '[browser-origin]' : params.originId} ` +
        `connection_id=${params.connectionId}. ` +
        `Row was not persisted; check server logs for diagnostic context.`
    );
  }
  if (inserted.id == null) {
    // A row without the RETURNING columns is a reply that reached the wrong
    // query. Fail here rather than as an undefined bind parameter downstream.
    throw new Error(
      `insertEvent: INSERT RETURNING row has no id (columns: ${Object.keys(inserted).join(', ') || 'none'}) ` +
        `for connection_id=${params.connectionId}.`
    );
  }

    // Dual-write the denormalized supersession edge. `events.superseded_by`
    // holds the inverse of `supersedes_event_id`: we stamp the row we just
    // replaced with the id of THIS new superseding row so live-row reads can
    // one day use `WHERE superseded_by IS NULL` instead of the per-row
    // anti-join in current_event_records. This touches LINEAGE METADATA ONLY,
    // never payload — the append-only invariant applies to content (precedent:
    // search_tsv is likewise maintained post-insert). Runs on the SAME `sql`
    // handle as the INSERT, so when we're inside the dedup advisory-lock tx or
    // a caller-supplied tx (identity engine) it is atomic with the supersede.
    //
    // The `AND superseded_by IS NULL` guard is belt-and-braces: the partial
    // unique index idx_events_superseded_by already fired a 23505 on the INSERT
    // above if the target was already superseded, so a 0-row UPDATE here can
    // only happen if the column was backfilled/stamped by a losing concurrent
    // writer whose INSERT nonetheless slipped through — in which case leaving
    // the existing stamp intact is correct (the unique index still guarantees a
    // single superseder).
    if (supersedesEventId !== null) {
      await sql`
        UPDATE events
        SET superseded_by = ${inserted.id}
        WHERE id = ${supersedesEventId}
          AND superseded_by IS NULL
      `;
      // Vector readers exclude superseded events, but the unfiltered ivfflat
      // index still carries their vectors. That is a recall loss, not only
      // wasted storage: `ivfflat.probes` is 1 with `iterative_scan` off, so a
      // probe list spent on rows the live-row join then discards simply yields
      // fewer live candidates. Reclaim every model and chunk in the same
      // transaction as the supersede stamp; event_embeddings is derived data,
      // not the append-only events ledger.
      await sql`DELETE FROM event_embeddings WHERE event_id = ${supersedesEventId}`;
    }

    await upsertEmbedding(inserted.id, params.embedding, params.embeddingModel, sql);
    // Tell browsers on every replica to refetch content. Same handle as the
    // INSERT: inside a transaction it is delivered on commit, never on rollback.
    // Writers outside this funnel (the feedback INSERT, webhook attribution's
    // re-link) call notifyEventContentChanged themselves.
    if (notifyContentChange) await notifyEventContentChanged(sql, inserted.id);
    const persisted: InsertedEvent = {
      ...inserted,
      change: supersedesEventId === null ? 'inserted' : 'superseded',
      ...(previousOccurredAt !== undefined ? { previous_occurred_at: previousOccurredAt } : {}),
    };
    await options?.afterPersist?.(persisted, sql);
    return persisted;
  };

  // The dedup path (onConflictUpdate) is a non-atomic read-then-insert: it
  // looks up the current row for (connection_id, origin_id), then either
  // supersedes it or inserts fresh. Without serialization, two concurrent
  // ingests of the SAME item — common under N>1 app replicas and even two
  // overlapping runs on one replica — can both see "no current row" and both
  // insert with supersedes_event_id NULL (→ permanent duplicate current rows),
  // or both target the same row to supersede (→ duplicate-key error on
  // idx_events_superseded_by, which fails the whole stream batch). Hold a
  // transaction-scoped advisory lock keyed on (connection_id, origin_id) so
  // these serialize — inside the caller's transaction when it passes one, since
  // READ COMMITTED hides a concurrent writer's uncommitted row there just the
  // same, or in a short transaction of our own otherwise.
  const inCallerTransaction = typeof sql.savepoint === 'function';
  const dedupConnectionId = params.connectionId;
  if (options?.onConflictUpdate && dedupConnectionId && params.originId) {
    const lockThenInsert = async (tx: DbClient) => {
      await lockEventDedupIdentity(tx, dedupConnectionId, params.originId);
      return runInsert(tx);
    };
    return (
      inCallerTransaction ? lockThenInsert(sql) : sql.begin(lockThenInsert)
    ) as Promise<InsertedEvent>;
  }

  // An explicit supersede outside a transaction must still commit the
  // superseding INSERT and the superseded_by stamp atomically: as two
  // autocommit statements, a crash between them would leave the superseded
  // row's denormalized edge permanently NULL — which, after the Stage-2 view
  // flip to `WHERE superseded_by IS NULL`, would resurrect it as a live row.
  // (The dedup path can only derive a supersede when connectionId+originId are
  // both present, and that case is already inside the advisory-lock tx above.)
  if (params.supersedesEventId != null && !inCallerTransaction) {
    return sql.begin(async (tx) =>
      runInsert(tx)
    ) as Promise<InsertedEvent>;
  }

  return runInsert(sql);
}

// ============================================
// Change Event (fire-and-forget audit trail)
// ============================================

export interface ChangeEventParams {
  entityIds: number[];
  organizationId: string;
  /**
   * What changed, as the shared `<subject>.<op>` vocabulary. Explicit here
   * because this writer's `metadata` is caller-shaped free-form jsonb — unlike
   * its siblings it carries no structured field the funnel could classify from.
   */
  subject: string;
  op: string;
  title: string;
  content: string;
  metadata: Record<string, unknown>;
  createdBy?: string | null;
  clientId?: string | null;
}

/**
 * Queue Automation activation for a freshly written audit row, when anything
 * subscribes to its `<subject>.<op>` type.
 *
 * Fire-and-forget by design. The audit row is the durable record; a failure to
 * queue its activation must never fail — or roll back — the change being
 * audited. Double delivery is guarded twice over: the queue key is per event
 * id, and `createAutomationEventRun` dedupes per Automation on the
 * `workspace-event:<id>` delivery id even if a second task is ever queued.
 *
 * Causality comes from the producer and the run that produced it. A row with
 * no producer is a root (empty ancestry, depth 1). A row produced by an
 * Automation names that Automation as its own causal path, which stops it
 * waking itself — the matcher skips any Automation already in
 * `causal_automation_ids`, and `activateWorkspaceEventTask` rejects a payload
 * whose ancestry disagrees with the row's producer.
 *
 * When the producing run itself came from a workspace event, the row INHERITS
 * that run's ancestry instead of starting over. Without inheriting, an
 * A -> B -> A cascade would run forever: each audit row would be a fresh root
 * at depth 1, so the depth cap could never accrue across hops.
 */
async function queueWorkspaceEventActivation(args: {
  organizationId: string;
  eventId: number;
  eventType: string;
  producerAutomationId: number | null;
  actingRunId: number | null;
}): Promise<void> {
  try {
    const sql = getDb();
    await sql.begin(async (tx) => {
      await queueWorkspaceEventActivationInTransaction(args, tx);
    });
  } catch (err) {
    logger.error(
      {
        eventId: args.eventId,
        eventType: args.eventType,
        organizationId: args.organizationId,
        error: String(err),
      },
      '[insert-event] failed to queue workspace-event activation; audit row is durable'
    );
  }
}

/** Append the activation task on the same transaction as its platform event. */
async function queueWorkspaceEventActivationInTransaction(
  args: {
    organizationId: string;
    eventId: number;
    eventType: string;
    producerAutomationId: number | null;
    actingRunId: number | null;
  },
  tx: DbClient
): Promise<void> {
  const subscribed = await findSubscribedWorkspaceEventTypes(
    args.organizationId,
    [args.eventType],
    tx
  );
  if (!subscribed.has(args.eventType)) return;
  let inherited: Awaited<ReturnType<typeof loadRunEventCausality>> = null;
  if (args.producerAutomationId != null && args.actingRunId != null) {
    try {
      inherited = await loadRunEventCausality(
        args.organizationId,
        args.actingRunId,
        args.producerAutomationId,
        tx
      );
    } catch (error) {
      if (!(error instanceof WorkspaceEventCausalityLimitError)) throw error;
      logger.warn(
        {
          eventId: args.eventId,
          eventType: args.eventType,
          organizationId: args.organizationId,
          error: error.message,
        },
        '[insert-event] workspace-event causality cap reached; activation chain terminated'
      );
      return;
    }
  }
  await enqueueWorkspaceEventActivations(tx, [
    {
      organizationId: args.organizationId,
      eventId: args.eventId,
      rootEventIds: inherited?.rootEventIds ?? [args.eventId],
      causalAutomationIds:
        inherited?.causalAutomationIds ??
        (args.producerAutomationId == null ? [] : [args.producerAutomationId]),
      depth: inherited?.depth ?? 1,
    },
  ]);
}

const AUDIT_IDEMPOTENCY_INDEX = 'idx_events_org_idempotency_key';

interface ConnectionlessAuditInsertOptions {
  /** Join the state mutation transaction and make event + activation atomic. */
  sql?: DbClient;
  /**
   * Serialize this insert against a concurrent force-delete of the entities it
   * references, and omit ids that lost the race. Whichever side commits first
   * wins cleanly: if the audit does, the delete's `entity_ids` sweep sees and
   * detaches it; if the delete does, the immutable audit row still lands, just
   * without the ids it would otherwise dangle on.
   */
  lockAndPruneEntityRefs?: boolean;
  /**
   * Set when another row already activates for this change under the same
   * `<subject>.<op>` type. Activation dedupes by event id, so a copy that
   * also activated would start every subscriber a second time.
   */
  skipActivation?: boolean;
}

async function findConnectionlessEventByIdempotencyKey(
  organizationId: string,
  idempotencyKey: string,
  expected: Pick<
    InsertEventParams,
    'semanticType' | 'originType' | 'originId' | 'parentOriginId'
  >
): Promise<InsertedEvent | null> {
  const existing = await getDb()`
    SELECT id, entity_ids, origin_id, origin_type, origin_parent_id,
           title, semantic_type, created_at
    FROM events
    WHERE organization_id = ${organizationId}
      AND metadata ? '_lobu_idempotency_key'
      AND metadata->>'_lobu_idempotency_key' = ${idempotencyKey}
    ORDER BY id ASC
    LIMIT 1
  `;
  const row = existing[0] as
    | {
        id: number | string;
        entity_ids: number[] | null;
        origin_id: string;
        origin_type: string | null;
        origin_parent_id: string | null;
        title: string | null;
        semantic_type: string;
        created_at: string;
      }
    | undefined;
  if (!row) return null;
  if (
    row.semantic_type !== expected.semanticType ||
    row.origin_type !== (expected.originType ?? null) ||
    row.origin_id !== expected.originId ||
    row.origin_parent_id !== (expected.parentOriginId ?? null)
  ) {
    return null;
  }
  return {
    id: Number(row.id),
    entity_ids: row.entity_ids,
    origin_id: row.origin_id,
    title: row.title,
    semantic_type: row.semantic_type,
    created_at: row.created_at,
    change: 'unchanged',
  };
}

/**
 * The run behind an Automation-written workspace row, under the same
 * `acting_run_id` key config change rows carry, so every row one run wrote can
 * be read back together. `events.run_id` stays the run that PRODUCED the event
 * (a feed sync, an agent turn); a change an Automation's run caused is not
 * that run's output.
 */
function actingRunMetadata(actingRunId: number | null): Record<string, string> {
  return actingRunId == null ? {} : { acting_run_id: String(actingRunId) };
}

/**
 * Append a user/platform-authored workspace event and enqueue matching
 * Automations in the same transaction.
 *
 * `idempotencyKey` is server-derived by the producer (for example from a
 * verified webhook delivery). The reserved org-wide unique index makes exact
 * retries converge across replicas; callers never need process-local state.
 * A row derived from another event carries that event's `connectionId`.
 */
export async function insertWorkspaceEvent(
  params: InsertEventParams & { organizationId: string },
  idempotencyKey: string,
  options?: { sql?: DbClient }
): Promise<InsertedEvent> {
  const normalizedKey = toPgText(idempotencyKey);
  const actingScope = getActingAutomationScope();
  const producerAutomationId = params.automationId ?? actingScope?.automationId ?? null;
  const actingRunId =
    actingScope != null && actingScope.automationId === producerAutomationId
      ? actingScope.runId
      : null;
  const write = (tx: DbClient) =>
    insertEvent(
      {
        ...params,
        automationId: producerAutomationId,
        metadata: {
          ...actingRunMetadata(actingRunId),
          ...(params.metadata ?? {}),
          _lobu_idempotency_key: normalizedKey,
        },
      },
      {
        sql: tx,
        afterPersist: (event, activeTx) =>
          queueWorkspaceEventActivationInTransaction(
            {
              organizationId: params.organizationId,
              eventId: event.id,
              eventType: params.semanticType,
              producerAutomationId,
              actingRunId,
            },
            activeTx
          ),
      }
    );

  try {
    if (options?.sql) return await write(options.sql);
    return (await getDb().begin(write)) as InsertedEvent;
  } catch (error) {
    if (!isUniqueViolation(error, AUDIT_IDEMPOTENCY_INDEX) || options?.sql) throw error;
    const existing = await findConnectionlessEventByIdempotencyKey(
      params.organizationId,
      normalizedKey,
      params
    );
    if (!existing) throw error;
    return existing;
  }
}

/**
 * Insert an audit row under the same row locks the force-delete path takes,
 * dropping any referenced entity that has already been hard-deleted.
 *
 * `organization` is claimed BEFORE `entities`, matching
 * `lockOrgForAclInvalidation`'s documented order. That order is not optional
 * here: `events_organization_id_fkey` makes the INSERT take a KEY SHARE on the
 * org row, so locking the entities first and only reaching the org row through
 * the foreign key inverts the order and deadlocks against a force-delete, which
 * holds the org row and is waiting for those same entity rows.
 *
 * Both locks are the weakest mode that still conflicts with `FOR UPDATE`, so
 * ordinary readers and non-key updates never wait on an audit write.
 */
async function insertAuditEventPruningDeletedEntityRefs(
  params: InsertEventParams & { organizationId: string },
  db: DbClient,
  afterPersist?: (event: InsertedEvent, tx: DbClient) => Promise<void>
): Promise<InsertedEvent> {
  const entityIdsLiteral = `{${params.entityIds.join(',')}}`;
  const write = async (tx: DbClient) => {
    await tx`
      SELECT 1 FROM organization WHERE id = ${params.organizationId} FOR KEY SHARE
    `;
    const surviving = await tx<{ id: number | string }>`
      SELECT id
      FROM entities
      WHERE id = ANY(${entityIdsLiteral}::bigint[])
      ORDER BY id
      FOR KEY SHARE
    `;
    const survivingIds = new Set(surviving.map((row) => Number(row.id)));
    return insertEvent(
      {
        ...params,
        entityIds: params.entityIds.filter((id) => survivingIds.has(id)),
      },
      { sql: tx, afterPersist }
    );
  };
  return (
    typeof db.savepoint === 'function' ? write(db) : db.begin(write)
  ) as Promise<InsertedEvent>;
}

/**
 * Persist a connectionless audit/change event with DB-enforced idempotency.
 *
 * Fire-and-forget writers retry with the same originId after a transient
 * failure. Connector-sourced rows use a unique (connection_id, origin_id)
 * path; connectionless audit rows do not. Stamp the reserved
 * `_lobu_idempotency_key` (unique per org via `idx_events_org_idempotency_key`)
 * so a concurrent or retry insert after an ambiguous success resolves to the
 * winner instead of appending a duplicate.
 *
 * `eventType` is required rather than optional so a new writer cannot introduce
 * an untyped audit row by omission: leaving it out is a compile error, not a
 * silently unclassifiable event. The `record*` helpers below each supply it
 * from data they already hold, so adding a new event type costs no code here —
 * pass a new `subject`.
 */
export async function insertConnectionlessAuditEvent(
  params: InsertEventParams & { organizationId: string },
  eventType: AuditEventType,
  options?: ConnectionlessAuditInsertOptions
): Promise<InsertedEvent> {
  // insertEvent strips NUL from originId, so derive the key from the stripped
  // value: the unique index and the reconciliation SELECT below both read the
  // persisted `_lobu_idempotency_key`, which is the stripped form.
  const idempotencyKey = `${AUDIT_IDEMPOTENCY_KEY_PREFIX}${toPgText(params.originId)}`;
  const formattedEventType = formatAuditEventType(eventType);
  // Who caused this change. An explicit id wins over ambient scope so a writer
  // that already resolved its producer keeps saying so; absent both, the row is
  // a genuine root (a person, a cron tick, a connector sync).
  const actingScope = getActingAutomationScope();
  const producerAutomationId =
    params.automationId ?? actingScope?.automationId ?? null;
  const actingRunId =
    actingScope != null && actingScope.automationId === producerAutomationId
      ? actingScope.runId
      : null;
  const metadata: Record<string, unknown> = {
    ...actingRunMetadata(actingRunId),
    ...(params.metadata ?? {}),
    _lobu_idempotency_key: idempotencyKey,
    [AUDIT_EVENT_TYPE_METADATA_KEY]: formattedEventType,
  };

  try {
    const eventParams = {
      ...params,
      connectionId: null,
      automationId: producerAutomationId,
      metadata,
    };
    const afterPersist = options?.sql && !options.skipActivation
      ? (event: InsertedEvent, tx: DbClient) =>
          queueWorkspaceEventActivationInTransaction(
            {
              organizationId: params.organizationId,
              eventId: event.id,
              eventType: formattedEventType,
              producerAutomationId,
              actingRunId,
            },
            tx
          )
      : undefined;
    const inserted =
      options?.lockAndPruneEntityRefs && params.entityIds.length > 0
        ? await insertAuditEventPruningDeletedEntityRefs(
            eventParams,
            options?.sql ?? getDb(),
            afterPersist
          )
        : await insertEvent(eventParams, {
            ...(options?.sql ? { sql: options.sql } : {}),
            ...(afterPersist ? { afterPersist } : {}),
          });
    if (!options?.sql && !options?.skipActivation) {
      await queueWorkspaceEventActivation({
        organizationId: params.organizationId,
        eventId: inserted.id,
        eventType: formattedEventType,
        producerAutomationId,
        actingRunId,
      });
    }
    return inserted;
  } catch (error) {
    if (!isUniqueViolation(error, AUDIT_IDEMPOTENCY_INDEX)) throw error;
    if (options?.sql) throw error;
    const existing = await findConnectionlessEventByIdempotencyKey(
      params.organizationId,
      idempotencyKey,
      {
        semanticType: params.semanticType,
        originType: params.originType,
        originId: params.originId,
        parentOriginId: params.parentOriginId,
      }
    );
    if (!existing) throw error;
    return existing;
  }
}

/**
 * Record a change event for audit purposes.
 *
 * Fire-and-forget — never throws. Retries once after a short delay; the same
 * originId is reconciled before re-insert so an ambiguous success cannot
 * append a duplicate. If both attempts fail the dropped audit row is logged
 * at ERROR with full event context so it's visible in alerting rather than
 * silently lost. Used for Automation archival and connection/feed deletion.
 *
 * Never activates Automations: every caller has already committed a config
 * event for the same change, and that row is the one subscribers run on.
 */
export function recordChangeEvent(params: ChangeEventParams): void {
  if (params.entityIds.length === 0) return;

  const externalId = `change_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  retryWithBackoff(
    () =>
      insertConnectionlessAuditEvent({
        entityIds: params.entityIds,
        organizationId: params.organizationId,
        originId: externalId,
        title: params.title,
        content: params.content,
        semanticType: 'change',
        metadata: params.metadata,
        createdBy: params.createdBy ?? null,
        clientId: params.clientId ?? null,
      },
      { subject: params.subject, op: params.op },
      { skipActivation: true }),
    AUDIT_EVENT_RETRY
  ).catch((err) => {
    logger.error(
      {
        err,
        originId: externalId,
        organizationId: params.organizationId,
        entityIds: params.entityIds,
        title: params.title,
        metadata: params.metadata,
      },
      '[insert-event] change audit event DROPPED after retry — audit trail is missing this row'
    );
  });
}

/** Canonical change event joined to its semantic mutation transaction. */
export async function insertChangeEventInTransaction(
  params: ChangeEventParams,
  sql: DbClient
): Promise<InsertedEvent | null> {
  if (params.entityIds.length === 0) return null;
  return insertConnectionlessAuditEvent(
    {
      entityIds: params.entityIds,
      organizationId: params.organizationId,
      originId: `change_${crypto.randomUUID()}`,
      title: params.title,
      content: params.content,
      semanticType: 'change',
      metadata: params.metadata,
      createdBy: params.createdBy ?? null,
      clientId: params.clientId ?? null,
    },
    { subject: params.subject, op: params.op },
    { sql }
  );
}

interface EntityRowState {
  name: string | null;
  slug: string | null;
  parent_id?: number | null;
  metadata?: Record<string, unknown> | null;
}

/**
 * The canonical `entity.created` event, joined to the transaction that inserts
 * the entity. `clientId` is the app that asked for the record, which the entity
 * row itself does not store.
 */
export async function insertEntityCreatedEventInTransaction(
  params: {
    entityId: number;
    organizationId: string;
    name: string;
    createdBy: string | null;
    clientId: string | null;
    /** A person approved this create; `clientId` is then the app that proposed it. */
    approvalApplied?: boolean;
  },
  sql: DbClient
): Promise<InsertedEvent | null> {
  return insertChangeEventInTransaction(
    {
      entityIds: [params.entityId],
      organizationId: params.organizationId,
      subject: 'entity',
      op: 'created',
      title: `Entity created: ${params.name}`,
      content: `Entity "${params.name}" (id: ${params.entityId}) created.`,
      metadata: params.approvalApplied ? { approval_applied: true } : {},
      createdBy: params.createdBy,
      clientId: params.clientId,
    },
    sql
  );
}

/**
 * The canonical `entity.updated` event for one committed entity update, joined
 * to its transaction. Null when nothing visible changed. `via` names a
 * non-tool writer acting for `createdBy`, e.g. `view:<key>` for a view action.
 */
export async function insertEntityUpdatedEventInTransaction(
  params: {
    entityId: number;
    organizationId: string;
    before: EntityRowState;
    after: EntityRowState;
    contentChanged: boolean;
    createdBy: string | null;
    clientId: string | null;
    via?: string;
  },
  sql: DbClient
): Promise<InsertedEvent | null> {
  const { before, after } = params;
  const changes: Array<{ field: string; old: unknown; new: unknown }> = [];
  if (before.name !== after.name) {
    changes.push({ field: 'name', old: before.name, new: after.name });
  }
  if (before.slug !== after.slug) {
    changes.push({ field: 'slug', old: before.slug, new: after.slug });
  }
  if ((before.parent_id ?? null) !== (after.parent_id ?? null)) {
    changes.push({ field: 'parent_id', old: before.parent_id ?? null, new: after.parent_id ?? null });
  }
  if (params.contentChanged) {
    changes.push({ field: 'content', old: '[changed]', new: '[changed]' });
  }
  const beforeMetadata = before.metadata ?? {};
  const afterMetadata = after.metadata ?? {};
  for (const key of new Set([...Object.keys(beforeMetadata), ...Object.keys(afterMetadata)])) {
    if (stableJson(beforeMetadata[key] ?? null) !== stableJson(afterMetadata[key] ?? null)) {
      changes.push({ field: key, old: beforeMetadata[key] ?? null, new: afterMetadata[key] ?? null });
    }
  }
  if (changes.length === 0) return null;
  const contentLines = changes.map(
    (change) => `- ${change.field}: ${JSON.stringify(change.old)} → ${JSON.stringify(change.new)}`
  );
  return insertChangeEventInTransaction(
    {
      entityIds: [params.entityId],
      organizationId: params.organizationId,
      subject: 'entity',
      op: 'updated',
      title: `Entity updated: ${changes.map((change) => change.field).join(', ')}`,
      content: `Entity "${after.name}" (id: ${params.entityId}) updated:\n${contentLines.join('\n')}`,
      metadata: { changes, ...(params.via ? { via: params.via } : {}) },
      createdBy: params.createdBy,
      clientId: params.clientId,
    },
    sql
  );
}

interface EdgeFieldChange {
  field: string;
  old: unknown;
  new: unknown;
}

export interface EdgeChangeEventParams {
  organizationId: string;
  relationshipId: number;
  fromEntityId: number | null;
  toEntityId: number | null;
  fromEntityTypeId?: number | null;
  toEntityTypeId?: number | null;
  relationshipTypeId: number;
  relationshipTypeSlug: string | null;
  op: 'link' | 'unlink' | 'update_link';
  changes: EdgeFieldChange[];
  createdBy?: string | null;
  clientId?: string | null;
}

/** Canonical relationship transition event joined to its edge transaction. */
export async function insertEdgeChangeEventInTransaction(
  params: EdgeChangeEventParams,
  sql: DbClient
): Promise<InsertedEvent> {
  const verb: EdgeOp =
    params.op === 'link' ? 'linked' : params.op === 'unlink' ? 'unlinked' : 'updated';
  return insertConnectionlessAuditEvent(
    {
      organizationId: params.organizationId,
      entityIds: [params.fromEntityId, params.toEntityId].filter((id): id is number => id !== null),
      originId: `edge:${params.relationshipId}:${params.op}:${crypto.randomUUID()}`,
      semanticType: 'change',
      title: `Relationship ${verb}: ${params.relationshipTypeSlug ?? params.relationshipTypeId}`,
      metadata: {
        _lobu_relationship_change: true,
        category: 'relationship',
        op: params.op,
        relationshipId: String(params.relationshipId),
        // Source keys stay on the immutable edge, whose reads enforce live source
        // permissions. Connectionless audit events must not copy them into org-wide history.
        fromEntityId: params.fromEntityId === null ? null : String(params.fromEntityId),
        toEntityId: params.toEntityId === null ? null : String(params.toEntityId),
        ...(params.fromEntityTypeId ? { fromEntityTypeId: String(params.fromEntityTypeId) } : {}),
        ...(params.toEntityTypeId ? { toEntityTypeId: String(params.toEntityTypeId) } : {}),
        relationshipTypeId: String(params.relationshipTypeId),
        relationshipTypeSlug: params.relationshipTypeSlug,
        changes: params.changes,
      },
      createdBy: params.createdBy ?? null,
      clientId: params.clientId ?? null,
    },
    { subject: 'relationship', op: verb },
    { lockAndPruneEntityRefs: true, sql }
  );
}

// ============================================
// Lifecycle Event (entity create / update / delete)
// ============================================

type LifecycleOp = 'created' | 'updated' | 'deleted';

interface LifecycleEventParams {
  organizationId: string;
  /**
   * Platform object this row is about, used by dashboard SQL to pivot lifecycle
   * rows (`metadata->>'entity_type'`).
   *
   * Narrowed to `AUDIT_LIFECYCLE_SUBJECTS` rather than free-form: the same
   * value becomes the `<subject>` half of a subscribable event type, so a
   * subject the catalog does not know about would emit an event nothing can
   * ever subscribe to. Adding one is a one-line change in the catalog, which
   * then makes it subscribable and discoverable in the same edit.
   */
  entityType: AuditLifecycleSubject;
  op: LifecycleOp;
  entityId: string | number;
  /** Human-readable summary (e.g. "Agent 'Marketing' created"). */
  summary: string;
  /** Optional extra metadata merged under `metadata.extra`. */
  extra?: Record<string, unknown>;
  /** As on {@link StateChangeEventParams}. */
  matchFields?: Record<string, unknown>;
  createdBy?: string | null;
  /**
   * The same change is also recorded as a config event. That row activates
   * subscribed Automations, so this one must not.
   */
  hasStateChangeEvent?: boolean;
}

// ============================================
// Config Change Event (settings/deployment audit trail)
// ============================================

type ConfigOp = 'created' | 'updated' | 'deleted';
type ConfigActorSource = 'cli' | 'ui' | 'api' | 'agent';

interface StateChangeEventParams<ResourceKind extends AuditResourceKind> {
  organizationId: string;
  resourceKind: ResourceKind;
  resourceId: string | number;
  op: ConfigOp;
  /** Human-readable summary (e.g. "Agent 'Marketing' settings updated"). */
  summary: string;
  /**
   * Full post-change resource state (the row as written, including
   * server-merged fields — not the request body). Null for deletes and for
   * secret-only endpoints. Redacted by this writer before insert.
   */
  state: Record<string, unknown> | null;
  /**
   * Explicit pre-change snapshot for the audited fields (#3664). Redacted by
   * this writer. Null for creates. When omitted the deployments detail still
   * derives `before` from the event-sourced fold — this field never replaces
   * the fold, it makes the pair explicit on the row.
   */
  before?: Record<string, unknown> | null;
  /** Entities the changed object belongs to; an entity-bound Automation matches on them. */
  entityIds?: number[];
  /**
   * Identifying fields of the changed object (e.g. `connector_key`), written
   * top-level so a trigger's `match` can narrow on them. The fields this writer
   * owns win on a name clash.
   */
  matchFields?: Record<string, unknown>;
  /** Tool-level action that produced this change (e.g. `update`, `create_version`). */
  action?: string | null;
  changedFields?: string[];
  /** `x-lobu-apply-id` when the mutation came from a `lobu apply` run. */
  applyId?: string | null;
  actorSource?: ConfigActorSource;
  createdBy?: string | null;
  clientId?: string | null;
  /** Authenticated actor provenance (#3664) — all optional, all metadata-only. */
  agentId?: string | null;
  actingAutomationId?: number | string | null;
  actingRunId?: number | string | null;
  mcpSessionId?: string | null;
  mcpConversationId?: string | null;
  tokenType?: string | null;
  /** Approval linkage: original requester + approval run/reference. */
  requestedBy?: string | null;
  approvedBy?: string | null;
  approvalRunId?: number | string | null;
  approvalReference?: string | null;
}

export interface ConfigChangeEventParams extends StateChangeEventParams<ConfigResourceKind> {}

export interface WorkspaceChangeEventParams
  extends StateChangeEventParams<WorkspaceAuditResourceKind> {
  /**
   * The same change is also recorded as a lifecycle event. Workspace rows are
   * readable by owners and admins only, so the lifecycle row, which any member
   * can read, activates subscribed Automations and this one must not.
   */
  hasLifecycleEvent?: boolean;
}

/**
 * Record a state mutation as a `semantic_type='change'` event with the full
 * redacted post-change state in `payload_data.state`. Config mutations use
 * `metadata.category='config'`, the settings audit trail behind the
 * Events page's Configuration filter; distinct from `category='lifecycle'` rows, which carry no
 * state and feed dashboard metric_series — handlers that emit lifecycle
 * events dual-write this one. Fire-and-forget, same retry/ERROR contract as
 * the writers above.
 *
 * Workspace identity mutations use `metadata.category='workspace'`, keeping
 * them out of the Events page's Configuration filter while still showing them in All activity.
 */
function stateChangeMetadata(
  params: StateChangeEventParams<AuditResourceKind>,
  category: 'config' | 'workspace'
): Record<string, unknown> {
  return {
    ...(params.matchFields ?? {}),
    category,
    // Server-owned discriminator for workspace-identity audit rows.
    // `category` alone is NOT a safe gate: save_memory accepts caller
    // metadata, so a member could stamp category='workspace' on a
    // legitimate event and lose read access. `_lobu_` is the reserved
    // server namespace callers cannot spoof — all exclusion predicates
    // gate on this key, not the human-readable category.
    ...(category === 'workspace' ? { _lobu_workspace_audit: true } : {}),
    resource_kind: params.resourceKind,
    resource_id: String(params.resourceId),
    op: params.op,
    ...(params.action ? { action: params.action } : {}),
    ...(params.changedFields?.length ? { changed_fields: params.changedFields } : {}),
    ...(params.applyId ? { apply_id: params.applyId } : {}),
    ...(params.actorSource ? { actor_source: params.actorSource } : {}),
    ...(params.agentId ? { agent_id: params.agentId } : {}),
    ...(params.actingAutomationId != null ? { acting_automation_id: String(params.actingAutomationId) } : {}),
    ...(params.actingRunId != null ? { acting_run_id: String(params.actingRunId) } : {}),
    ...(params.mcpSessionId ? { mcp_session_id: params.mcpSessionId } : {}),
    ...(params.mcpConversationId ? { mcp_conversation_id: params.mcpConversationId } : {}),
    ...(params.tokenType ? { token_type: params.tokenType } : {}),
    ...(params.requestedBy ? { requested_by: params.requestedBy } : {}),
    ...(params.approvedBy ? { approved_by: params.approvedBy } : {}),
    ...(params.approvalRunId != null ? { approval_run_id: String(params.approvalRunId) } : {}),
    ...(params.approvalReference ? { approval_reference: params.approvalReference } : {}),
  };
}

function stateChangeEvent(
  params: StateChangeEventParams<AuditResourceKind>,
  category: 'config' | 'workspace',
  originId: string
): InsertEventParams & { organizationId: string } {
  const state = redactConfigState(params.resourceKind, params.state);
  return {
    entityIds: params.entityIds ?? [],
    organizationId: params.organizationId,
    originId,
    title: params.summary,
    semanticType: 'change',
    originType: `${category}_${params.resourceKind}_${params.op}`,
    payloadType: 'empty',
    payloadData:
      params.before === undefined
        ? { state }
        : { state, before: redactConfigState(params.resourceKind, params.before) },
    metadata: stateChangeMetadata(params, category),
    createdBy: params.createdBy ?? null,
    clientId: params.clientId ?? null,
  };
}

function recordStateChangeEvent(
  params: StateChangeEventParams<AuditResourceKind>,
  category: 'config' | 'workspace',
  skipActivation?: boolean
): void {
  const externalId = `${category}_${params.resourceKind}_${params.op}_${params.resourceId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  retryWithBackoff(
    () =>
      insertConnectionlessAuditEvent(stateChangeEvent(params, category, externalId),
      { subject: params.resourceKind, op: params.op },
      { skipActivation }),
    AUDIT_EVENT_RETRY
  ).catch((err) => {
    logger.error(
      {
        err,
        originId: externalId,
        organizationId: params.organizationId,
        resourceKind: params.resourceKind,
        op: params.op,
        resourceId: String(params.resourceId),
        summary: params.summary,
      },
      `[insert-event] ${category} audit event DROPPED after retry — audit trail is missing this row`
    );
  });
}

/**
 * Durable config audit seam for semantic mutations that already own a
 * transaction. The config event and any subscribed Automation activation task
 * commit with the state change; failures roll the whole mutation back.
 */
export async function insertConfigChangeEventInTransaction(
  params: ConfigChangeEventParams,
  sql: DbClient
): Promise<InsertedEvent> {
  return insertStateChangeEventInTransaction(params, 'config', sql);
}

/**
 * Durable workspace audit seam for identity mutations that already own a
 * transaction. The audit row and its Automation activation task commit with
 * the invitation/member state they describe.
 */
export async function insertWorkspaceChangeEventInTransaction(
  params: WorkspaceChangeEventParams,
  sql: DbClient
): Promise<InsertedEvent> {
  return insertStateChangeEventInTransaction(params, 'workspace', sql, params.hasLifecycleEvent);
}

async function insertStateChangeEventInTransaction(
  params: StateChangeEventParams<AuditResourceKind>,
  category: 'config' | 'workspace',
  sql: DbClient,
  skipActivation?: boolean
): Promise<InsertedEvent> {
  const originId = `${category}_${params.resourceKind}_${params.op}_${params.resourceId}_${crypto.randomUUID()}`;
  return insertConnectionlessAuditEvent(
    stateChangeEvent(params, category, originId),
    { subject: params.resourceKind, op: params.op },
    { sql, skipActivation }
  );
}

export function recordWorkspaceChangeEvent(params: WorkspaceChangeEventParams): void {
  recordStateChangeEvent(params, 'workspace', params.hasLifecycleEvent);
}

/**
 * Record an entity-lifecycle change as a `semantic_type='change'` event.
 * Used by the metric_series SQL to compute cumulative counts (agents,
 * connections, …) and the dashboard sparklines. Fire-and-forget.
 *
 * Metadata shape (queryable via `metadata->>'category'`, etc.):
 *   {
 *     "category": "lifecycle",
 *     "entity_type": "connection",
 *     "op": "created",
 *     "entity_id": "...",
 *     "extra": { ... }    // optional
 *   }
 */
export function recordLifecycleEvent(params: LifecycleEventParams, sql?: DbClient): void | Promise<InsertedEvent> {
  // Include a random suffix so two same-entity/op lifecycle writes in the same
  // millisecond get distinct originIds (and distinct audit: idempotency keys).
  const externalId = `lifecycle_${params.entityType}_${params.op}_${params.entityId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  // Fire-and-forget with one bounded retry. Same originId + connectionless
  // reconcile so an ambiguous success cannot double-count. A doubly-failed
  // write is an ERROR — these rows feed the dashboard metric_series, and a
  // silent drop skews the cumulative counts forever.
  const write = () =>
      insertConnectionlessAuditEvent({
        entityIds: [],
        organizationId: params.organizationId,
        originId: externalId,
        title: params.summary,
        semanticType: 'change',
        originType: `${params.entityType}_${params.op}`,
        metadata: {
          ...(params.matchFields ?? {}),
          category: 'lifecycle',
          entity_type: params.entityType,
          op: params.op,
          entity_id: String(params.entityId),
          ...(params.extra ? { extra: params.extra } : {}),
        },
        createdBy: params.createdBy ?? null,
      },
      { subject: params.entityType, op: params.op },
      { ...(sql ? { sql } : {}), skipActivation: params.hasStateChangeEvent });
  if (sql) return write();
  retryWithBackoff(
    write,
    AUDIT_EVENT_RETRY
  ).catch((err) => {
    logger.error(
      {
        err,
        originId: externalId,
        organizationId: params.organizationId,
        entityType: params.entityType,
        op: params.op,
        entityId: String(params.entityId),
        summary: params.summary,
      },
      '[insert-event] lifecycle audit event DROPPED after retry — audit trail is missing this row'
    );
  });
}

/**
 * Record one model call made with an `inference:run` token: which token, which
 * model, and how the provider answered. Never the request or response content.
 * Does not activate Automations: this is a usage log, not a workspace change.
 */
export function recordInferenceTokenUse(params: {
  organizationId: string;
  userId: string;
  tokenId: string;
  provider: string;
  agentId: string;
  model: string;
  /** Upstream HTTP status, or null when the provider could not be reached. */
  status: number | null;
}): void {
  const { organizationId, userId, tokenId, provider, agentId, model, status } = params;
  const originId = `access_token_used_${tokenId}_${crypto.randomUUID()}`;
  retryWithBackoff(
    () =>
      insertConnectionlessAuditEvent(
        {
          entityIds: [],
          organizationId,
          originId,
          title: `Access token used for ${model}`,
          semanticType: 'change',
          originType: 'access_token_used',
          metadata: {
            category: 'inference',
            entity_type: 'access_token',
            op: 'used',
            entity_id: tokenId,
            extra: { provider, agent_id: agentId, model, status },
          },
          createdBy: userId,
        },
        { subject: 'access_token', op: 'used' },
        { skipActivation: true }
      ),
    AUDIT_EVENT_RETRY
  ).catch((err) => {
    logger.error(
      { err, originId, organizationId, tokenId, model, status },
      '[insert-event] inference token usage event DROPPED after retry'
    );
  });
}
