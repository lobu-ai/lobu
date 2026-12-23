/**
 * SQL fragment constants and the `buildFinalSelect` / `deduplicateWithClassifications`
 * helpers used by both the listing and search paths.
 */

import { capturedInputSql } from '../../connectors/chrome-recall';
import { parsePgTextArray, pgTextArray } from '../../db/client';
import { automationNameColumn, automationNameJoin } from '../automation-attribution-sql';
import type { ContentSearchResult } from './types';
import {
  AUDIT_EVENT_TYPE_METADATA_KEY,
  AUDIT_IDEMPOTENCY_KEY_PREFIX,
} from '../audit-event-type';
import {
  boundedAttachmentsSql,
  boundedJsonSql,
  boundedPayloadTextSql,
} from '../content-read-bounds';

/**
 * Rows recall must not surface: the internal operational trail. Matched by the
 * shape their writers actually persist, on any alias:
 *
 *   - tool-invocation audit — `semantic_type 'audit'` + `origin_type
 *     'tool_invocation'`, the same pair `get_content`'s renderer recognizes
 *     these rows by (`tools/get_content/render.ts`).
 *   - config / lifecycle state changes — `semantic_type 'change'` +
 *     `metadata.category`, the shape `idx_events_lifecycle_changes` is
 *     defined on.
 *
 * Neither half keys on `metadata.category` alone: `save_content` strips only
 * the reserved `_lobu_` namespace, so `category` is caller-written, and a
 * member's note tagged `category: 'config'` must stay recallable. `origin_type`
 * is never set through `save_content`, and both COALESCEs keep the negation
 * two-valued (a NULL arm would drop the row instead of keeping it).
 */
export function internalOpsExclusionSql(alias: string): string {
  return `(NOT (${alias}.semantic_type = 'audit' AND COALESCE(${alias}.origin_type, '') = 'tool_invocation')
           AND NOT (${alias}.semantic_type = 'change' AND COALESCE(${alias}.metadata->>'category', '') IN ('config', 'lifecycle')))`;
}

export const INTERNAL_OPS_EXCLUSION_SQL = internalOpsExclusionSql('f');

/**
 * What runs leave behind, matched on system-written columns that
 * `save_content` cannot set:
 *
 *   - interactive cards — operation runs and their approvals, questions,
 *     link buttons and UI suggestions all carry an `interaction_type`;
 *   - notifications — `metadata.notification_type`, which
 *     `createNotificationForUsers` stamps on every one and which outlives the
 *     inbox: deleting a notification removes its `notification_targets` row
 *     but keeps the event. Any event still addressed through
 *     `notification_targets` is excluded too. A member note that sets the key
 *     itself only hides that note, never exposes anything.
 *   - automation receipts — `semantic_type 'change_set'`, the "applied N
 *     entities" row a window writes about itself. It is run bookkeeping, not
 *     something the workspace published.
 */
// `interaction_type` is NOT NULL: compare the bare column so the planner uses
// its statistics. Wrapped in COALESCE it estimated a few hundred matching rows
// and nested-looped the anti-join (64s for a 300k-event public list read).
function stampedRunArtifactExclusionSql(alias: string): string {
  return `${alias}.interaction_type = 'none'
           AND ${alias}.semantic_type IS DISTINCT FROM 'change_set'
           AND jsonb_typeof(${alias}.metadata->'notification_type') IS DISTINCT FROM 'string'`;
}

function runArtifactExclusionSql(alias: string): string {
  return `${stampedRunArtifactExclusionSql(alias)}
           AND NOT EXISTS (SELECT 1 FROM notification_targets nt WHERE nt.event_id = ${alias}.id)`;
}

/**
 * Rows a public workspace never publishes to readers outside it: the
 * operational trail rather than knowledge. That is what runs leave behind
 * (see {@link runArtifactExclusionSql}) and the whole `change` kind.
 *
 * `change` is the kind the platform writes about how a workspace is run: old
 * and new field values, schema, feed and Automation config, token, device and
 * member lifecycle, feed auto-pauses, and the `lobu apply` receipt that
 * carries the applied manifest. It also names records these readers are
 * refused, such as member records. The kind is excluded as a whole, not by one
 * writer's stamp: the deployment receipt and the feed auto-pause row are
 * written without the change-log stamp, and so was every row older than it.
 * `change` is also a built-in kind a member can save ("Entity field changes
 * and audit trail"); such a save is hidden from outside readers with the rest
 * of the kind, never exposed.
 *
 * Unlike INTERNAL_OPS_EXCLUSION_SQL this is an access boundary: an explicit
 * semantic_type filter does not lift it.
 */
export function operationalTrailExclusionSql(alias: string): string {
  return `(${runArtifactExclusionSql(alias)}
           AND ${alias}.semantic_type IS DISTINCT FROM 'change')`;
}

/**
 * The platform change log: "Entity updated: …", "relationship.unlinked",
 * "automation.updated" and every other `<subject>.<op>` row that
 * `insertConnectionlessAuditEvent` writes. Matched on the three things that
 * writer alone sets together: no connection, the `_lobu_event_type` stamp, and
 * an idempotency key under its `audit:` prefix.
 *
 * The stamp alone is not enough. `save_content` strips the `_lobu_` namespace,
 * but Automation output drafts keep every `_lobu_` key except the idempotency
 * key, which that writer overwrites with its own `automation:` key; connector
 * rows always carry a connection. A `change` row with no stamp stays
 * recallable. COALESCE keeps the negation two-valued when the key is absent.
 */
function changeLogExclusionSql(alias: string): string {
  return `NOT COALESCE(${alias}.connection_id IS NULL
           AND ${alias}.metadata ? '${AUDIT_EVENT_TYPE_METADATA_KEY}'
           AND starts_with(${alias}.metadata->>'_lobu_idempotency_key', '${AUDIT_IDEMPOTENCY_KEY_PREFIX}'), false)`;
}

/**
 * Run bookkeeping that recall leaves out by default: what runs leave behind
 * (interactive cards, notifications, Automation receipts) plus the platform
 * change log and captured typing. These can repeat the names of the entities
 * touched or even the question itself, outranking the answer.
 *
 * A discovery filter like INTERNAL_OPS_EXCLUSION_SQL, not an access boundary:
 * an explicit semantic_type filter lifts it.
 */
export const RECALL_BOOKKEEPING_EXCLUSION_SQL = `(${runArtifactExclusionSql('f')}
           AND ${changeLogExclusionSql('f')}
           AND ${capturedInputSql} IS NOT TRUE)`;

/**
 * The rows of {@link RECALL_BOOKKEEPING_EXCLUSION_SQL} that never get a vector.
 * Recall drops them after the distance index has returned them, so their
 * vectors only add work to every workspace's search. An explicit semantic_type
 * read still finds them by their words.
 *
 * Only what the row itself carries counts: `notification_targets` rows come and
 * go after the event is written, and captured typing stays searchable history.
 */
export function unindexedBookkeepingExclusionSql(alias: string): string {
  return `(${stampedRunArtifactExclusionSql(alias)}
           AND ${changeLogExclusionSql(alias)})`;
}

const CONTEXT_CASE_SQL = `
        CASE
          WHEN f.origin_parent_id IS NOT NULL
            AND p.id IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM result_set rs2 JOIN current_event_records f2 ON rs2.id = f2.id WHERE f2.origin_id = f.origin_parent_id)
          THEN jsonb_build_object(
            'author_name', p.author_name,
            'title', p.title,
            'text_content', LEFT(p.payload_text, 200),
            'occurred_at', p.occurred_at,
            'source_url', p.source_url,
            'score', p.score
          )
          ELSE NULL
        END as parent_context,
        CASE
          WHEN tm.depth > 0
            AND root.id IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM result_set rs2 JOIN current_event_records f2 ON rs2.id = f2.id WHERE f2.origin_id = tm.root_origin_id)
          THEN jsonb_build_object(
            'author_name', root.author_name,
            'title', root.title,
            'occurred_at', root.occurred_at,
            'source_url', root.source_url,
            'score', root.score
          )
          ELSE NULL
        END as root_context`;

const FINAL_JOINS_SQL = `
      LEFT JOIN connections c ON c.id = f.connection_id
      LEFT JOIN feeds fd ON fd.id = f.feed_id
      LEFT JOIN automation_versions wv ON wv.id = f.automation_version_id
      ${automationNameJoin('f')}
      LEFT JOIN thread_meta tm ON tm.content_id = f.id`;

const FINAL_JOINS_WITH_CLASSIFICATIONS_SQL = `${FINAL_JOINS_SQL}
      LEFT JOIN latest_classifications lc_all ON lc_all.event_id = f.id
      LEFT JOIN classify_facet fcl_all ON lc_all.classifier_id = fcl_all.id`;

// A result row's parent and root are other events: the caller's read policy
// applies to them exactly as to the row, so a withheld one contributes nothing.
function parentRootJoinsSql(
  readPolicy: (alias: string) => string,
  excludeOperationalTrail: boolean
): string {
  return `
      LEFT JOIN LATERAL (
        SELECT p.id, p.author_name, p.title, p.payload_text, p.occurred_at, p.source_url, p.score
        FROM current_event_records p
        WHERE f.connection_id IS NOT NULL
          AND f.origin_parent_id IS NOT NULL
          AND p.connection_id = f.connection_id
          AND p.origin_id = f.origin_parent_id
          AND ${readPolicy('p')}
          ${excludeOperationalTrail ? `AND ${operationalTrailExclusionSql('p')}` : ''}
        ORDER BY p.occurred_at DESC NULLS LAST, p.id DESC
        LIMIT 1
      ) p ON true
      LEFT JOIN LATERAL (
        SELECT root.id, root.author_name, root.title, root.occurred_at, root.source_url, root.score
        FROM current_event_records root
        WHERE f.connection_id IS NOT NULL
          AND tm.depth > 0
          AND root.connection_id = f.connection_id
          AND root.origin_id = tm.root_origin_id
          AND ${readPolicy('root')}
          ${excludeOperationalTrail ? `AND ${operationalTrailExclusionSql('root')}` : ''}
        ORDER BY root.occurred_at DESC NULLS LAST, root.id DESC
        LIMIT 1
      ) root ON true`;
}

const BASE_COLUMNS_SQL = `f.id, f.entity_ids, f.connection_id, f.feed_id, f.feed_key, f.automation_id, fd.display_name as feed_name, ${automationNameColumn('f')} as automation_name, ${boundedPayloadTextSql('f')}, f.title, f.author_name, f.source_url, f.occurred_at, f.semantic_type,
          f.connector_key as platform, f.origin_id, f.origin_parent_id, f.score, f.metadata, f.payload_type, ${boundedJsonSql('f', 'payload_data')}, ${boundedJsonSql('f', 'payload_template')}, ${boundedAttachmentsSql('f')}, f.origin_type,
          f.interaction_type, f.interaction_status, f.interaction_input_schema, f.interaction_input, f.interaction_output, f.interaction_error, f.supersedes_event_id, f.run_id`;

const CLASSIFICATION_COLUMNS_SQL = `fcl_all.attribute_key as classifier_attribute_key,
          lc_all."values" as classifier_values,
          lc_all.confidences as classifier_confidences,
          lc_all.source as classifier_source,
          lc_all.is_manual as classifier_is_manual`;

export function buildFinalSelect(opts: {
  withClassifications: boolean;
  extraColumns?: string;
  orderBy: string;
  /** The caller's event read policy for an alias (`buildEventReadPolicyClause().predicate`). */
  readPolicy: (alias: string) => string;
  excludeOperationalTrail?: boolean;
  keepEmptyPageTotal?: boolean;
}): string {
  const classificationCol = opts.withClassifications
    ? CLASSIFICATION_COLUMNS_SQL
    : 'NULL as classifications';
  const extra = opts.extraColumns ? `,\n          ${opts.extraColumns}` : '';
  const joins = opts.withClassifications ? FINAL_JOINS_WITH_CLASSIFICATIONS_SQL : FINAL_JOINS_SQL;
  return `
      SELECT
        ${BASE_COLUMNS_SQL},
        ${classificationCol}${extra},
        f.created_at,
        COALESCE(tm.root_origin_id, f.origin_id, CAST(f.id AS VARCHAR)) as root_origin_id,
        tm.depth,
${CONTEXT_CASE_SQL}
      FROM result_set rs
      ${opts.keepEmptyPageTotal ? 'LEFT JOIN' : 'JOIN'} current_event_records f ON f.id = rs.id${joins}
${parentRootJoinsSql(opts.readPolicy, opts.excludeOperationalTrail ?? false)}
      ORDER BY ${opts.orderBy}`;
}

/**
 * Aggregate classification rows into a keyed object in TypeScript.
 * Replaces PostgreSQL jsonb_object_agg with in-memory aggregation.
 */
function aggregateClassifications(
  rows: Array<{
    id: number;
    classifier_attribute_key: string | null;
    classifier_values: any;
    classifier_confidences: any;
    classifier_source: string | null;
    classifier_is_manual: boolean | null;
    [key: string]: any;
  }>
): Map<number, Record<string, any>> {
  const map = new Map<number, Record<string, any>>();
  for (const row of rows) {
    if (!row.classifier_attribute_key || row.classifier_values == null) continue;
    let obj = map.get(row.id);
    if (!obj) {
      obj = {};
      map.set(row.id, obj);
    }
    obj[row.classifier_attribute_key] = {
      // text[] reads back as a `{a,b}` literal under fetch_types:false.
      values: parsePgTextArray(row.classifier_values),
      confidences: row.classifier_confidences,
      source: row.classifier_source,
      is_manual: row.classifier_is_manual,
    };
  }
  return map;
}

export function deduplicateWithClassifications(rawRows: any[]): ContentSearchResult[] {
  const classificationsMap = aggregateClassifications(rawRows);
  const seenIds = new Set<number>();
  const results: ContentSearchResult[] = [];
  for (const row of rawRows) {
    if (seenIds.has(row.id)) continue;
    seenIds.add(row.id);
    results.push({
      ...row,
      classifications: classificationsMap.get(row.id) ?? {},
      classifier_attribute_key: undefined,
      classifier_values: undefined,
      classifier_confidences: undefined,
      classifier_source: undefined,
      classifier_is_manual: undefined,
    } as any as ContentSearchResult);
  }
  return results;
}

/**
 * The MCP activity an event belongs to: its host conversation id when the
 * client sent one, else its transport session id. Writers stamp both
 * (`currentMcpActivityEventMetadata`), so this key equals the
 * `mcp_client_conversations.conversation_id` of the activity that wrote the
 * event, for conversation and session activities alike.
 *
 * Keep the text identical to the `events_mcp_activity` index expression, or
 * the planner cannot use it.
 */
/**
 * One owner's MCP activity: the events stamped with its activity key (the host
 * conversation id, else the transport session id).
 *
 * - A session activity is keyed by a transport session Lobu minted for its
 *   owner, so its events are those carrying that session and no host
 *   conversation id.
 * - A conversation activity is keyed by an id the host chose, which two users
 *   can share and a caller can set to any string (even another user's
 *   session id). Its events must also belong to the owner. Only server-set
 *   provenance may name the owner, because callers write arbitrary metadata:
 *   the reserved `_lobu_mcp_user_id` stamp on an author-less notification,
 *   the initiator of an approval card (`interaction_type` is never
 *   caller-settable, and a reviewer who decides the card becomes its author),
 *   else the authenticated author.
 */
export interface McpActivityScope {
  userId: string;
  activityId: string;
  kind: 'conversation' | 'session';
}

/** Bind a scope as one `text[]` parameter: [owner, activity key, kind]. */
export function mcpActivityScopeParam(scope: McpActivityScope): string {
  return pgTextArray([scope.userId, scope.activityId, scope.kind]);
}

function mcpActivityKeySql(alias: string): string {
  return `COALESCE(NULLIF(${alias}.metadata->>'mcp_conversation_id', ''), NULLIF(${alias}.metadata->>'mcp_session_id', ''))`;
}

/**
 * The events of one MCP activity scope (`McpActivityScope`), bound by
 * `mcpActivityScopeParam`. Keep the key expression identical to the
 * `events_mcp_activity` index, or the planner cannot use it.
 */
export function mcpActivityFilterSql(alias: string, param: string): string {
  const scope = `${param}::text[]`;
  return `(${mcpActivityKeySql(alias)} = (${scope})[2]
           AND CASE WHEN (${scope})[3] = 'session'
             THEN NULLIF(${alias}.metadata->>'mcp_conversation_id', '') IS NULL
             ELSE COALESCE(${alias}.metadata->>'_lobu_mcp_user_id',
                         CASE WHEN ${alias}.interaction_type = 'approval' THEN ${alias}.metadata->'initiator'->>'user_id' END,
                         ${alias}.created_by::text) = (${scope})[1]
           END)`;
}
