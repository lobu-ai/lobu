/**
 * Shared types and helpers for content search.
 */

import type { EntityReadRestrictions } from '../../authz/entity-read-policy';
import type { ClassificationFilter } from '../content-query-filters';
import type { FederatedPhrase } from './search-path';
import type { McpActivityScope } from './sql-fragments';

/**
 * Search options for content vector search
 */
export interface ContentSearchOptions {
  // Entity filtering
  entity_id?: number;
  organization_id?: string; // Required when entity_id is omitted (org-wide mode)
  connection_ids?: number[]; // Array of connection IDs to filter by
  feed_ids?: number[]; // Array of feed IDs to filter by
  run_ids?: number[]; // Array of run IDs (events.run_id) to filter by
  /**
   * Connection-visibility scope. When set, the SQL WHERE clause inlines a
   * subquery that hides events from private connections the caller cannot
   * see. Replaces the older "look up excluded connection ids first, pass them
   * in as connection_ids" two-query dance that the gateway used to do.
   *
   * Authenticated callers pass their user id; unauth callers pass null.
   * Events with `connection_id IS NULL` are always visible.
   */
  visibility_scope?: { organizationId: string; userId: string | null; personalMemoryPrincipal?: string | null };
  /**
   * The caller's agent/Automation record read blocks (`entityReadRestrictions`).
   * Events linked to a record the caller may not read are withheld from every
   * candidate set, before ranking and LIMIT. Humans pass `[]`. Required so a new
   * read path cannot skip them by omission.
   */
  read_restrictions: EntityReadRestrictions;
  /**
   * Exclude workspace-identity audit events (`metadata.category='workspace'`).
   * These carry member emails / invitation details and are emitted for
   * authenticated workspace activity; anonymous public-workspace readers must
   * never retrieve them through the public read path.
   */
  exclude_workspace_audit?: boolean;
  /**
   * Hide the operational trail — interactive cards and notifications (see
   * operationalTrailExclusionSql) — from readers outside a public workspace.
   * An access boundary: an explicit semantic_type filter does not lift it.
   */
  exclude_operational_trail?: boolean;
  /**
   * Hide tool-invocation audit and config/lifecycle change rows (see
   * INTERNAL_OPS_EXCLUSION_SQL). Used by recall and default non-owner/admin
   * get_content list/search reads. Explicit semantic_type filters override
   * this discovery filter; it is not an access boundary. Workspace-identity
   * audit rows remain governed by exclude_workspace_audit.
   */
  exclude_internal_ops?: boolean;
  /**
   * Hide run bookkeeping — interactive cards, notifications, Automation
   * receipts, the platform change log and captured typing (see RECALL_BOOKKEEPING_EXCLUSION_SQL).
   * Recall only. A discovery filter like exclude_internal_ops: an explicit
   * semantic_type filter lifts it.
   */
  exclude_recall_bookkeeping?: boolean;
  run_id?: number; // Filter by Automation run ID
  /** Events analyzed by any run of this automation (`automation_run_events`). */
  analyzed_by_automation_id?: number;
  exclude_automation_id?: number; // Exclude content already analyzed by any run of this automation
  /** Restrict to events this Automation WROTE (events.automation_id). The
   *  counterpart to analyzed_by_automation_id, which is what it READ. */
  produced_by_automation_id?: number;
  platform?: string;
  since?: string; // ISO date or relative ("7d", "30d")
  until?: string; // ISO date
  engagement_min?: number; // Minimum engagement score (0-100)
  engagement_max?: number; // Maximum engagement score (0-100)
  min_similarity?: number; // 0.0 - 1.0, default: 0.3 (clamped to [0, 1])
  limit?: number; // default: 50, clamped to the path's max page size
  /**
   * Filter by semantic type — single value or array (matches any). The reserved
   * `notification` value expands to notification_targets presence because a
   * kind-backed notification stores its content kind as semantic_type.
   */
  semantic_type?: string | string[];
  event_category?: string;
  resource_kind?: string;
  resource_id?: string;
  /** Org-wide filter: events whose entity_ids overlap entities of these type slugs. */
  entity_types?: string[];
  interaction_status?: 'pending' | 'approved' | 'rejected' | 'completed' | 'failed';

  // Per-agent memory scope. Filters events whose `metadata->>'agent_id'`
  // matches this string. Threaded through search_memory's top-level
  // `agent_id` arg; populated automatically by Lobu-owned save paths.
  // Note: `metadata.agent_id`
  // is the memory-scope axis, NOT the identity-namespace column
  // (`entity_identities.namespace`) — see identity-normalize.ts.
  agent_id?: string;

  // Per-OAuth-client scope — the `events.client_id` COLUMN (indexed,
  // FK → oauth_clients), not a metadata field. Scopes the timeline to what one
  // registered client did, typically alongside `semantic_type: 'audit'`.
  //
  // Accepts an array because a client that re-registers gets a NEW
  // oauth_clients row under the same `client_name` (prod: "Lobu CLI" has 6
  // ids), so "everything ChatGPT did" means every id for that name.
  client_id?: string | string[];

  // Exact MCP activity scope resolved server-side from the materialized
  // activity identity (`resolveMcpActivityScope`).
  mcp_activity?: McpActivityScope;

  // Classification options (only JOINs when needed)
  include_classifications?: boolean; // Include classifications in results
  classification_filters?: ClassificationFilter[]; // Filter by classifications
  classification_source?: 'user' | 'embedding' | 'llm'; // Filter by classification source

  // Sorting options
  sort_by?: 'date' | 'score' | 'created'; // Sort by date, engagement score, or stored time (default: date)
  sort_order?: 'asc' | 'desc'; // Sort order (default: desc)
  before_occurred_at?: string; // Chronological cursor anchor for older results
  before_id?: number; // Stable tie-breaker for before_occurred_at
  after_occurred_at?: string; // Chronological cursor anchor for newer results
  after_id?: number; // Stable tie-breaker for after_occurred_at

  // Ranking tuning. combined_score = vector_weight*cosine + (1-vector_weight)*text_rank
  // whenever the query has an embedding; text_rank is in [0, 1] and a row with no
  // comparable vector contributes cosine 0. Defaults to 0.3 (30% vector, 70% text): with the
  // rarity-weighted keyword rank, 0.3 retrieved complete evidence for more DolphinBench
  // requests than 0.6 (held-out 399: 194 -> 212) and was level on replayed production
  // queries. Raise toward 1.0 for content where keyword overlap is uninformative.
  vector_weight?: number;

  // Pre-computed embedding for the query. When provided, skips the text→embedding
  // regeneration step inside searchContentBySingleQuery — useful when the caller
  // already computed an embedding (e.g. search_memory receiving query_embedding).
  query_embedding?: number[];

  /**
   * Run the exact match COUNT of a listing or chronological search. Default
   * true; only an explicit `false` skips it, and the response then carries
   * `total: null` with `has_more` computed from a one-row overfetch instead.
   * History grows, so an infinite feed opts out. A search ranked by score
   * never counts, whatever this says.
   */
  include_total?: boolean;

  // Internal performance hint. When true, org-wide score searches may use a
  // bounded hybrid candidate set instead of the exact full match set, under the
  // recall timeout.
  approximate_candidate_search?: boolean;
  /** Request-local index candidates for federated search_memory only. */
  federatedPhrase?: FederatedPhrase;
  /** Internal search_memory projection, computed only for the final result rows.
   *  Does not change matching, ranking, or the bounded payload_text field. */
  include_recall_snippet?: boolean;

  /**
   * Recall-only: keep the best-ranked row per identical (title, payload_text)
   * or, for empty bodies, a shared nonempty title and source URL. Collapses
   * inside a bounded over-fetch of the score-ordered matches (see
   * COLLAPSE_POOL_* in fts.ts). Ignored for date-ordered, cursor, and offset
   * reads.
   */
  collapse_identical_content?: boolean;

  /** The caller's lifetime. Its abort cancels the read's statements on Postgres. */
  signal?: AbortSignal;

  /**
   * When the request this search belongs to must be over, in epoch
   * milliseconds. It shortens the bounded candidate search's own budget and
   * caps the wait for the query embedding.
   */
  deadline_at?: number;
}

/**
 * Content search result with combined score and thread metadata
 */
export interface ContentSearchResult {
  id: number;
  entity_ids: number[];
  connection_id: number | null;
  feed_id?: number | null;
  feed_key?: string | null;
  feed_name?: string | null;
  automation_id?: number | null;
  automation_name?: string | null;
  payload_text: string;
  /** Internal query-focused passage; absent/null keeps the normal text head. */
  recall_snippet?: string | null;
  payload_truncated?: boolean | null;
  content_length?: number | string | null;
  title: string | null;
  author_name: string | null;
  source_url: string | null;
  occurred_at: string | null;
  semantic_type: string;
  platform: string;
  origin_id: string;
  origin_parent_id: string | null;
  origin_type?: string | null;
  payload_type?: 'text' | 'markdown' | 'json_template' | 'media' | 'empty' | null;
  payload_data?: Record<string, unknown> | null;
  payload_template?: Record<string, unknown> | null;
  attachments?: unknown[] | null;
  attachments_truncated?: boolean | null;
  attachments_bytes?: number | string | null;
  score: number;
  interaction_type?: 'none' | 'approval' | null;
  interaction_status?: 'pending' | 'approved' | 'rejected' | 'completed' | 'failed' | null;
  interaction_input_schema?: Record<string, unknown> | null;
  interaction_input?: Record<string, unknown> | null;
  interaction_output?: Record<string, unknown> | null;
  interaction_error?: string | null;
  supersedes_event_id?: number | null;

  metadata: any;
  classifications: any | null; // Only populated when include_classifications=true or filters applied
  created_at: string;
  similarity?: number | null; // Null when no comparable embedding exists
  text_rank?: number; // Full-text rank score
  combined_score: number; // Weighted combination of both

  // Thread metadata
  root_origin_id: string; // Thread root origin_id
  depth: number; // 0 = root, 1+ = nested
  parent_context?: {
    // Only if parent not in current results
    author_name: string;
    title: string | null;
    text_content: string;
    occurred_at: string;
    source_url: string;
    score: number;
  } | null;
  root_context?: {
    // Only if root not in results AND depth > 0
    author_name: string;
    title: string;
    occurred_at: string;
    source_url: string;
    score: number;
  } | null;
  cursor_fetched_count?: number | null;
}

export interface ContentSearchPageInfo {
  limit: number;
  offset: number;
  has_more: boolean;
  has_older?: boolean;
  has_newer?: boolean;
}

export interface ContentSearchResponse {
  content: ContentSearchResult[];
  /** Exact match count, or null for a search ranked by score or a caller that
   *  passed `include_total: false`. */
  total: number | null;
  page: ContentSearchPageInfo;
  /** The query embedding could not be generated, so ranking was text-only. */
  query_embedding_unavailable?: true;
  /** Substring candidate retrieval was skipped or timed out. */
  partial_recall?: true;
}

export function toNumberOrUndefined(value: unknown): number | undefined {
  if (value == null) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

interface DateCursor {
  direction: 'before' | 'after';
  occurredAtIso: string;
  id: number;
}

export function isDateFeedMode(options: ContentSearchOptions): boolean {
  return (options.sort_by ?? 'date') === 'date' && (options.sort_order ?? 'desc') === 'desc';
}

function parseCursorDate(value: string | undefined): string | null {
  if (!value) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

export function resolveDateCursor(options: ContentSearchOptions): DateCursor | null {
  if (!isDateFeedMode(options)) return null;

  const beforeOccurredAt = parseCursorDate(options.before_occurred_at);
  if (beforeOccurredAt && options.before_id != null) {
    return {
      direction: 'before',
      occurredAtIso: beforeOccurredAt,
      id: options.before_id,
    };
  }

  const afterOccurredAt = parseCursorDate(options.after_occurred_at);
  if (afterOccurredAt && options.after_id != null) {
    return {
      direction: 'after',
      occurredAtIso: afterOccurredAt,
      id: options.after_id,
    };
  }

  return null;
}

export function buildDateCursorClause(
  cursor: DateCursor | null,
  occurredAtColumn: string,
  idColumn: string,
  baseParamIndex: number
): { sql: string; rangeSql: string; params: unknown[] } {
  if (!cursor) return { sql: '', rangeSql: '', params: [] };

  const occurredAtParam = `$${baseParamIndex}::timestamptz`;
  const idParam = `$${baseParamIndex + 1}::bigint`;

  // `rangeSql` is implied by `sql` (same params) and is never needed for
  // correctness. The planner cannot derive an index bound from the keyset OR,
  // so a caller whose ordered scan has an index on (org, effective time) adds
  // it to seek straight to the cursor instead of filtering every newer row.
  if (cursor.direction === 'before') {
    return {
      sql: `AND (${occurredAtColumn} < ${occurredAtParam} OR (${occurredAtColumn} = ${occurredAtParam} AND ${idColumn} < ${idParam}))`,
      rangeSql: `AND ${occurredAtColumn} <= ${occurredAtParam}`,
      params: [cursor.occurredAtIso, cursor.id],
    };
  }

  return {
    sql: `AND (${occurredAtColumn} > ${occurredAtParam} OR (${occurredAtColumn} = ${occurredAtParam} AND ${idColumn} > ${idParam}))`,
    rangeSql: `AND ${occurredAtColumn} >= ${occurredAtParam}`,
    params: [cursor.occurredAtIso, cursor.id],
  };
}

export function buildDateCandidateOrderBy(cursor: DateCursor | null, tableAlias: string): string {
  // Order by the effective occurrence time — COALESCE(occurred_at, created_at)
  // — in both directions. An event whose source timestamp was never recorded
  // must rank by its record time (which is exactly what the API surfaces for
  // such rows), not sort as the newest/oldest or drop out of keyset pagination:
  // Postgres `ORDER BY occurred_at DESC` defaults to NULLS FIRST, pinning a
  // straggler NULL row to the top of a newest-first feed.
  if (cursor?.direction === 'after') {
    return `COALESCE(${tableAlias}.occurred_at, ${tableAlias}.created_at) ASC, ${tableAlias}.id ASC`;
  }
  return `COALESCE(${tableAlias}.occurred_at, ${tableAlias}.created_at) DESC, ${tableAlias}.id DESC`;
}

/**
 * Chronological-feed guard: exclude events that have not occurred yet.
 *
 * A future-dated row is a scheduled item, not "activity", so ranking it as the
 * newest would let a far-future recurring series (calendar instances expanded
 * a year ahead) monopolize the first page of the activity feed. The guard is
 * lifted only when the caller explicitly asks for a future window — an `until`
 * past now or an `after` cursor past now. NULL occurred_at rows are kept: they
 * are real activity whose source timestamp was never recorded, and the
 * COALESCE(occurred_at, created_at) ordering ranks them by record time instead
 * of pinning the top.
 *
 * The returned fragment carries a leading `AND` for appending to a WHERE body;
 * callers building a `conditions` array strip it (see fetchClassificationStats).
 */
export function buildFutureOccurredAtClause(
  untilDate: Date | null,
  cursor: DateCursor | null
): { sql: string } {
  const nowMs = Date.now();
  const asksForFuture =
    (untilDate != null && untilDate.getTime() > nowMs) ||
    (cursor?.direction === 'after' &&
      new Date(cursor.occurredAtIso).getTime() > nowMs);
  if (asksForFuture) return { sql: '' };
  return { sql: 'AND (f.occurred_at IS NULL OR f.occurred_at <= now())' };
}

export function buildPageInfo(params: {
  limit: number;
  offset: number;
  /** null when the count was skipped: offset pages then read `fetchedCount`. */
  total: number | null;
  returnedCount: number;
  useDateFeed: boolean;
  cursor: DateCursor | null;
  fetchedCount?: number | null;
}): ContentSearchPageInfo {
  if (params.useDateFeed) {
    const fetchedCount = Number(params.fetchedCount ?? 0);
    const hasOlder = params.cursor?.direction === 'after' ? true : fetchedCount > params.limit;
    const hasNewer =
      params.cursor?.direction === 'before'
        ? true
        : params.cursor?.direction === 'after'
          ? fetchedCount > params.limit
          : false;

    return {
      limit: params.limit,
      offset: 0,
      has_more: hasOlder,
      has_older: hasOlder,
      has_newer: hasNewer,
    };
  }

  // Without a total, an offset page knows it is not the last one only from the
  // one-row overfetch: the query fetched `limit + 1` ids and reports how many.
  const hasMore =
    params.total == null
      ? Number(params.fetchedCount ?? 0) > params.limit
      : params.offset + params.returnedCount < params.total;
  return {
    limit: params.limit,
    offset: params.offset,
    has_more: hasMore,
  };
}

/** Empty page preserving the caller's total-count preference. */
export function emptyListResponse(args: {
  limit: number;
  effectiveOffset: number;
  useDateFeed: boolean;
  cursor: DateCursor | null;
  includeTotal: boolean;
}): ContentSearchResponse {
  return {
    content: [],
    // An opted-out caller always reads null, even on a page known to be empty,
    // so `total` means one thing per request shape.
    total: args.includeTotal ? 0 : null,
    page: buildPageInfo({
      limit: args.limit,
      offset: args.effectiveOffset,
      total: 0,
      returnedCount: 0,
      useDateFeed: args.useDateFeed,
      cursor: args.cursor,
    }),
  };
}
