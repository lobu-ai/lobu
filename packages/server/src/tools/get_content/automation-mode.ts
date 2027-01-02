/**
 * Tool: read_knowledge — automation mode.
 *
 * When automation_id is provided, fetch content for all of the automation's
 * sources, compute the pending window, and generate a window_token for the
 * complete_window action.
 */

import { createHash } from 'node:crypto';
import { trustedSessionAutomation } from '../../automations/automation-source';
import { loadBoundAutomationRun } from '../../automations/window-read-context';
import { readSourceFeedPage } from '../../lib/source-feed-page';
import { generateWindowToken, verifyWindowToken, type SourceWindowPage } from '../../utils/jwt';
import type { ContentItem } from '@lobu/connector-sdk';
import {
  MAX_COALESCED_AUTOMATION_EVENT_INPUTS,
} from '../../automations/workspace-event-contract';
import { type DbClient, parsePgNumberArray, pgBigintArray } from '../../db/client';
import type { Env } from '../../index';
import type { Outputs, UnprocessedRange, AutomationSource } from '../../types/automations';
import { ToolUserError } from '../../utils/errors';
import { buildScopedQuery, type DataSourceContext, executeDataSources, MAX_DATA_SOURCE_ROWS } from '../../utils/execute-data-sources';
import { AUTOMATION_READ_MAX_BYTES, finalizeDynamicQueryRows } from '../../utils/content-read-bounds';
import { approvalNoticeExclusionSql } from '../../utils/content-search/sql-fragments';
import logger from '../../utils/logger';
import { runMetric } from '../../metrics/run-metric';
import { getRecentFeedbackSummary } from '../../utils/automation-feedback';
import { parseDateAlias, parseUntilDate } from '../../utils/date-aliases';
import { getAvailableOperations, getPastReactionsSummary } from '../../utils/automation-reactions';
import { deriveAutomationExtractionSchema } from '../../utils/automation-extraction-schema';
import {
  automationArrivalSettleMs,
  computePendingWindow,
  describeUnclaimedArrivals,
  foldUnprocessedRanges,
  readArrivalHorizon,
  readLastCompletedWindowStart,
  readPendingWindow,
  requestedArrivalWindow,
} from '../../utils/window-utils';
import {
  DEFAULT_AUTOMATION_SOURCE_QUERY,
  buildBoundedAutomationEventPageSelect,
  type NormalizedAutomationSource,
  normalizeAutomationSources,
} from '../../automations/source-refs';
import type { GetContentArgs } from './schema';
import type { ToolContext } from '../registry';
import { indexingStatusFields, loadIndexingStatuses, type ReadableEventIds } from './render';
import type { GetContentResult, IndexingStatus, IndexingStatusFields } from './types';
import { parseJson, parseRecordArray, toNullableScore } from './types';
import { stableJson } from '../../utils/insert-event';
import { sourceReadScopeFromToolContext } from '../../authz/scope';
import { entityReadRestrictions } from '../../authz/entity-read-policy';
import { eventReadSqlLiteral } from '../../authz/event-read-scope';
import { recordRunReads } from '../../authz/event-inheritance';
import { ArtifactStore } from '../../gateway/files/artifact-store';
import { getLobuCoreServices } from '../../lobu/gateway';
import { resolvePublicGatewayUrl } from '../../utils/public-origin';
import { refreshEventArtifactDownloadUrls } from './render';

// ============================================
// Content Query (inlined from automation-content-query)
// ============================================

interface ContentQueryParams extends Pick<ToolContext, 'agentId' | 'actingAutomationId' | 'abortSignal'> {
  /** The caller's chat tier source; required so a device-backed live read is gated (authz/device-access.ts). */
  sourceContext: ToolContext['sourceContext'] | null;
  tokenType: ToolContext['tokenType'] | null;
  sources: AutomationSource[];
  /** Already-resolved source set when the caller must make one atomic routing decision. */
  normalizedSources?: NormalizedAutomationSource[];
  window_start: string;
  window_end: string;
  organizationId: string;
  /**
   * Connection-visibility principal. A null principal sees org-visible
   * connections only.
   */
  userId: string | null;
  entityIds?: number[];
  query?: Record<string, string>;
  minimumSourceLimits?: Record<string, number>;
  /** Exact event-pointer sources that deliberately retain full-fidelity rows. */
  fullFidelitySourceNames?: string[];
  /**
   * The Automation these sources belong to. Its own output is excluded from the
   * result — see `excludeProducedByAutomationId` in execute-data-sources.
   */
  automationId: number;
  throwOnSourceError?: boolean;
  /** Preserve the pre-bounds source row shape used by skip_if_unchanged. */
  fingerprintMode?: boolean;
  sourcePage?: SourceWindowPage;
  /** Exclude workspace-identity audit rows for ordinary-member reads. */
  excludeWorkspaceAudit?: boolean;
  page?: {
    sourceName: string;
    limit: number;
    beforeOccurredAt?: string;
    beforeId?: number;
  };
}

function isMetricSource(
  source: NormalizedAutomationSource
): source is NormalizedAutomationSource & {
  ref: { type: 'metric'; entityType: string; measure: string };
} {
  return source.kind === 'metric' && source.ref?.type === 'metric';
}

/**
 * The two projections the server writes itself — ref-backed sources and the
 * default query — both select `id` and `occurred_at`. Custom event SQL is only
 * required to project `id` (`validateAutomationConfig`), so its columns can
 * only be read defensively.
 */
function hasCanonicalEventProjection(source: NormalizedAutomationSource): boolean {
  return (
    source.controlledEventProjection === true ||
    source.query === DEFAULT_AUTOMATION_SOURCE_QUERY
  );
}

// Budgeting and normal reads must normalize the same source rows, including
// duplicate event identities that appear in more than one authored source.
function normalizeEventSources(
  results: Record<string, unknown[]>,
  eventSourceNames: ReadonlySet<string>,
  indexingStatuses: ReadonlyMap<number, IndexingStatus>
): Array<Record<string, unknown> & IndexingStatusFields> {
  const seen = new Set<number>();
  const allContent: Array<Record<string, unknown> & IndexingStatusFields> = [];

  for (const [sourceName, rows] of Object.entries(results)) {
    if (!eventSourceNames.has(sourceName)) continue;
    for (const row of rows) {
      const rec = row as Record<string, unknown>;
      const id = typeof rec.id === 'number' ? rec.id : Number(rec.id);
      if (Number.isFinite(id) && !seen.has(id)) {
        seen.add(id);
        allContent.push({
          id,
          entity_ids: rec.entity_ids,
          platform: rec.platform ?? rec.connector_key,
          origin_id: rec.origin_id as string,
          semantic_type: rec.semantic_type ?? 'content',
          origin_type: rec.origin_type ?? null,
          payload_type: rec.payload_type ?? 'text',
          payload_text: rec.payload_text ?? rec.text_content,
          payload_truncated: rec.payload_truncated === true ? true : undefined,
          content_length:
            rec.content_length == null ? undefined : Number(rec.content_length),
          payload_data: rec.payload_data ?? {},
          payload_template: rec.payload_template ?? null,
          attachments: parseRecordArray(rec.attachments),
          attachments_truncated:
            rec.attachments_truncated === true ? true : undefined,
          attachments_bytes:
            rec.attachments_bytes == null ? undefined : Number(rec.attachments_bytes),
          author_name: rec.author_name ?? rec.author,
          title: rec.title,
          text_content: rec.payload_text ?? rec.text_content,
          rating: (rec.metadata as Record<string, unknown>)?.rating || null,
          source_url: rec.source_url ?? rec.url,
          score: toNullableScore(rec.score),
          metadata: rec.metadata || {},
          classifications: {},
          created_at: rec.created_at,
          occurred_at: rec.occurred_at ?? rec.created_at,
          origin_parent_id: rec.origin_parent_id ?? null,
          root_origin_id: rec.origin_id as string,
          depth: 0,
          ...indexingStatusFields(indexingStatuses, id),
        });
      }
    }
  }

  return allContent;
}

/** Every event id the event sources returned, for one status lookup. */
function eventSourceIds(
  results: Record<string, unknown[]>,
  eventSourceNames: ReadonlySet<string>
): number[] {
  return [
    ...new Set(
      Object.entries(results)
        .filter(([sourceName]) => eventSourceNames.has(sourceName))
        .flatMap(([, rows]) => rows.map((row) => Number((row as Record<string, unknown>).id)))
    ),
  ];
}

async function queryContentData(
  sql: DbClient,
  params: ContentQueryParams
): Promise<{
  sourcesContent: Record<string, unknown[]>;
  eventSourceNames: ReadonlySet<string>;
  /** Authored `context: true` SQL: reference data, never the window's events. */
  contextSourceNames: string[];
  /** The events this read admits, under the same scope its event sources use. */
  readableEvents: ReadableEventIds;
  page?: { has_more: boolean; next_cursor?: { occurred_at: string; id: number } };
  sourcesPage: Record<string, { returned: number; limit: number; has_more: boolean; next_cursor?: string; window_axis?: string; feed_id?: number }>;
  sourcePages: SourceWindowPage[];
  requiredSources: Array<{ name: string; feed_id: number }>;
  totalCount: number;
  totalCountChars: number;
  exceedsRowLimit: boolean;
}> {
  const page = params.page;
  // The reader's record read blocks, never the requested Automation's authority.
  const readRestrictions = await entityReadRestrictions(sql, params);
  const queryContext: DataSourceContext = {
    organizationId: params.organizationId,
    userId: params.userId,
    entityIds: params.entityIds,
    query: params.query,
    windowStart: params.window_start,
    windowEnd: params.window_end,
    excludeProducedByAutomationId: params.automationId,
  };
  const normalizedSources = params.normalizedSources ?? await normalizeAutomationSources(
    sql,
    params.organizationId,
    params.sources
  );
  const eventSourceNames = new Set(
    normalizedSources.filter((source) => source.kind === 'event').map((source) => source.name)
  );
  const controlledEventSourceNames = new Set(
    normalizedSources
      .filter((source) => source.controlledEventProjection)
      .map((source) => source.name)
  );
  const canonicalEventProjectionNames = new Set(
    normalizedSources
      .filter(hasCanonicalEventProjection)
      .map((source) => source.name)
  );
  const fullFidelitySourceNames = new Set(params.fullFidelitySourceNames ?? []);
  const dynamicEventSourceNames = new Set(
    normalizedSources
      .filter(
        (source) =>
          source.dynamicEventProjection && !fullFidelitySourceNames.has(source.name)
      )
      .map((source) => source.name)
  );
  const sqlSources = normalizedSources
    .filter((source) => source.kind !== 'metric' && source.kind !== 'feed' && !params.sourcePage)
    .map(({ name, query }) => ({ name, query }));
  const pagedSourceNames = new Set(sqlSources.map((source) => source.name));
  const metricSources = params.sourcePage ? [] : normalizedSources.filter(isMetricSource);
  const feedSources = normalizedSources.filter((source) => source.kind === 'feed');
  const requiredSources = feedSources.map((source) => ({ name: source.name, feed_id: source.feedId! }));
  const sourcePages: SourceWindowPage[] = [];
  if (params.sourcePage && !requiredSources.some((source) => source.name === params.sourcePage!.name && source.feed_id === params.sourcePage!.feed_id)) {
    throw new ToolUserError('Source continuation no longer matches this Automation source.', 409);
  }

  const results = await executeDataSources(sqlSources, queryContext, sql, {
    throwOnError: params.throwOnSourceError,
    includeOverflowRow: true,
    excludeWorkspaceAudit: params.excludeWorkspaceAudit,
    entityReadRestrictions: readRestrictions,
    wrapQuery: page
      ? (scopedQuery, queryParams, sourceName) => {
          const isEventSource = eventSourceNames.has(sourceName);
          const isCursorSource = isEventSource && sourceName === page.sourceName;
          const sourceLimit = Math.max(
            page.limit,
            params.minimumSourceLimits?.[sourceName] ?? 0
          );
          const nextParams = [...queryParams];

          // Context sources do not share the event cursor contract (their id may
          // be an entity id and they may not expose occurred_at). They still get
          // the same row budget plus one sentinel so sources_page can state
          // explicitly when the payload was truncated. Fingerprinting checks its
          // own overflow sentinel before deciding whether a run can be skipped.
          if (!isEventSource) {
            nextParams.push(sourceLimit + 1);
            const limitParam = `$${nextParams.length}`;
            return {
              // security-allowed: scopedQuery is an internally-built, already-scoped SQL fragment.
              sql: `SELECT * FROM (${scopedQuery}) AS _automation_context LIMIT ${limitParam}`,
              params: nextParams,
            };
          }

          // Event sources retain keyset pagination. Only the named primary source
          // carries a cursor; every event source is still bounded.
          //
          // Custom event SQL need not select `occurred_at`, so naming the column
          // failed the entire read with `column _automation_page.occurred_at does
          // not exist` — and since this read mints the window token, the run died
          // as an agent fault rather than a query fault. Read such a projection's
          // cursor through to_jsonb, which answers NULL for a column that was
          // never selected. A canonical projection names its columns directly so
          // sorting never serializes a multi-MB payload_text per row.
          const isCanonicalProjection = canonicalEventProjectionNames.has(sourceName);
          const rowJson = 'to_jsonb(_automation_page)';
          const occurredAtExpr = isCanonicalProjection
            ? '_automation_page.occurred_at'
            : `(${rowJson} ->> 'occurred_at')::timestamptz`;
          const idExpr = isCanonicalProjection
            ? '_automation_page.id'
            : `(${rowJson} ->> 'id')::bigint`;
          // A selected-but-NULL occurred_at cannot be cursored, so it stays out
          // of the page — the window is scoped on created_at, so those rows do
          // reach here. A projection that never selects the column is the other
          // case: it is not chronological at all, and dropping every one of its
          // rows would be the same outage by another route.
          const where: string[] = [
            `${idExpr} IS NOT NULL`,
            isCanonicalProjection
              ? `${occurredAtExpr} IS NOT NULL`
              : `(NOT jsonb_exists(${rowJson}, 'occurred_at') OR ${occurredAtExpr} IS NOT NULL)`,
          ];
          if (isCursorSource && page.beforeOccurredAt && page.beforeId) {
            nextParams.push(page.beforeOccurredAt);
            const occurredAtParam = `$${nextParams.length}`;
            nextParams.push(page.beforeId);
            const idParam = `$${nextParams.length}`;
            where.push(
              `(${occurredAtExpr} < ${occurredAtParam}::timestamptz OR ` +
                `(${occurredAtExpr} = ${occurredAtParam}::timestamptz AND ${idExpr} < ${idParam}::bigint))`
            );
          }
          nextParams.push(sourceLimit + 1);
          const limitParam = `$${nextParams.length}`;

          // security-allowed: scopedQuery is an internally-built SQL fragment;
          // where[] entries use $N placeholders.
          const pageSql =
            `SELECT * FROM (${scopedQuery}) AS _automation_page ` +
            `WHERE ${where.join(' AND ')} ` +
            `ORDER BY ${occurredAtExpr} DESC NULLS LAST, ${idExpr} DESC ` +
            `LIMIT ${limitParam}`;
          return {
            // Ref-backed event sources have a known canonical projection, so
            // their selected page is bounded in SQL. The default SELECT * and
            // arbitrary custom SQL keep their declared projections unchanged.
            sql: controlledEventSourceNames.has(sourceName)
              ? buildBoundedAutomationEventPageSelect(pageSql)
              : pageSql,
            params: nextParams,
          };
        }
      : params.fingerprintMode
        ? (scopedQuery, queryParams) => ({
            // security-allowed: scopedQuery is the validated, scoped source SQL.
            sql: `SELECT * FROM (${scopedQuery}) AS _automation_fingerprint LIMIT $${queryParams.length + 1}`,
            params: [...queryParams, MAX_DATA_SOURCE_ROWS + 1],
          })
        : undefined,
  });

  const exceedsRowLimit = Object.values(results).some(rows => rows.length > MAX_DATA_SOURCE_ROWS);

  if (page) {
    for (const sourceName of dynamicEventSourceNames) {
      // The default source historically exposes SELECT * rows. Preserve every
      // column while bounding string/JSON cells after the cursor and LIMIT have
      // selected this page. Keep the limit+1 sentinel so sources_page and the
      // chronological cursor retain their existing row-count contract.
      const sourceRows = (results[sourceName] ?? []) as Record<string, unknown>[];
      const finalized = finalizeDynamicQueryRows(
        sourceRows,
        Number.POSITIVE_INFINITY
      );
      if (finalized.sidecarCollisions.length > 0) {
        throw new ToolUserError(
          `Automation source "${sourceName}" cannot add truncation metadata because its projection defines incompatible sidecar column(s): ${finalized.sidecarCollisions.join(', ')}. Rename those aliases and retry.`,
          422
        );
      }
      results[sourceName] = finalized.rows;
    }
  }

  if (params.fingerprintMode) {
    // Ref-backed event sources add stored content_length solely so paged agent
    // reads can bound payload_text after LIMIT. It is derived from the full text
    // and was absent from their historical fingerprint projection, so hashing
    // it would cause a one-time skip_if_unchanged fleet re-fire. Default sources
    // retain SELECT * and therefore keep their existing row shape unchanged.
    for (const source of normalizedSources) {
      if (!source.ref || !source.controlledEventProjection) continue;
      results[source.name] = (results[source.name] ?? []).map((row) => {
        const { content_length: _derivedContentLength, ...legacyRow } = row as Record<
          string,
          unknown
        >;
        return legacyRow;
      });
    }
  }
  await Promise.all(
    metricSources.map(async (source) => {
      try {
        results[source.name] = await runMetric({
          organizationId: params.organizationId,
          entityType: source.ref.entityType,
          measure: source.ref.measure,
          userId: params.userId,
          excludeWorkspaceAudit: params.excludeWorkspaceAudit,
          // Window metrics run admin-declared backing SQL under automation
          // privilege; reader entitlement is enforced by the window gates, not
          // here — same reason this site leaves the member default to the
          // declared measure rather than the reader-driven SQL rule.
          excludeMemberEntities: false,
          entityReadRestrictions: readRestrictions,
        });
      } catch (err) {
        if (params.throwOnSourceError) throw err;
        logger.warn(
          {
            error: err instanceof Error ? err.message : String(err),
            dataSource: source.name,
          },
          'Metric source execution failed'
        );
        results[source.name] = [];
      }
    })
  );

  // Source-aware totals for token estimation. The old count was keyed on the
  // automation's entity_ids, which read 0 for @feed / @connection / org-scoped
  // automations even when content existed. Count over each normalized event source,
  // scoped the same way as the content query (org / entity_ids / window).
  // @metric / @entity sources are context, not content, so they're excluded.
  // A canonical event projection always carries the stored `content_length`, so
  // read that column directly instead of serializing every row (a 5MB
  // payload_text included) through to_jsonb. Custom SQL keeps the to_jsonb
  // shape, which safely counts 0 when the source projects no payload_text.
  // A fingerprint read never uses the totals.
  const statsEventSources = params.sourcePage || params.fingerprintMode
    ? []
    : normalizedSources.filter((source) => source.kind === 'event');
  let totalCount = 0;
  let totalCountChars = 0;
  if (statsEventSources.length > 0) {
    const statsSources = statsEventSources.map((source, idx) => {
      const alias = `__stats_s_${idx}`;
      const charsExpr = hasCanonicalEventProjection(source)
        ? `${alias}.content_length`
        : `LENGTH(to_jsonb(${alias})->>'payload_text')`;
      return {
        name: `__stats_${idx}`,
        // security-allowed: source.query is an internally-built SQL fragment
        // (org-scoped buildAutomationEventSelect for refs, or caller-SQL that
        // already passed read-only validation + id-projection guard at save time).
        query: `SELECT COUNT(*)::int AS c, COALESCE(SUM(${charsExpr}), 0)::bigint AS ch FROM (${source.query}) AS ${alias}`,
      };
    });
    const statsResults = await executeDataSources(statsSources, queryContext, sql, {
      // Totals must respect the same workspace-audit boundary as the returned
      // rows, else an ordinary member infers audit rows from the count.
      excludeWorkspaceAudit: params.excludeWorkspaceAudit,
      entityReadRestrictions: readRestrictions,
    });
    for (const rows of Object.values(statsResults)) {
      const row = rows[0] as { c?: number; ch?: string | number } | undefined;
      if (row) {
        totalCount += Number(row.c || 0);
        totalCountChars += Number(row.ch || 0);
      }
    }
  }

  let pageResult: { has_more: boolean; next_cursor?: { occurred_at: string; id: number } } | undefined;
  // Per-source truncation. Every SQL-backed source fetches `limit + 1` rows
  // to detect overflow. Context sources have no event cursor, but sources_page
  // still reports that they were capped instead of silently injecting the full
  // result set into the model turn.
  const sourcesPage: Record<string, { returned: number; limit: number; has_more: boolean; next_cursor?: string; window_axis?: string; feed_id?: number }> = {};
  if (!params.fingerprintMode && !page?.beforeOccurredAt) {
    const livePages = await Promise.all(feedSources
      .filter((source) => !params.sourcePage || params.sourcePage.name === source.name)
      .map(async (source) => ({
        source,
        result: await readSourceFeedPage({
          feed_id: source.feedId!,
          limit: Math.min(page?.limit ?? 100, 500),
          window: { start: params.window_start, end: params.window_end },
          cursor: params.sourcePage?.next_cursor,
          sourceRevision: params.sourcePage?.revision,
        }, 30_000, sourceReadScopeFromToolContext(params), params.abortSignal, params.actingAutomationId),
      })));
    for (const { source, result } of livePages) {
      results[source.name] = result.rows;
      const receipt: SourceWindowPage = {
        name: source.name, feed_id: source.feedId!, revision: result.sourceRevision!,
        axis: result.window!.axis, returned: result.rows.length,
        ...(params.sourcePage?.next_cursor ? { before_cursor: params.sourcePage.next_cursor } : {}),
        ...(result.next_cursor ? { next_cursor: result.next_cursor } : {}),
      };
      sourcePages.push(receipt);
      sourcesPage[source.name] = {
        returned: result.rows.length, limit: Math.min(page?.limit ?? 100, 500),
        has_more: Boolean(result.next_cursor), window_axis: receipt.axis, feed_id: receipt.feed_id,
      };
    }
  }
  if (page) {
    for (const sourceName of pagedSourceNames) {
      if (sourceName === page.sourceName && eventSourceNames.has(sourceName)) continue;
      const rows = results[sourceName] ?? [];
      const sourceLimit = Math.max(
        page.limit,
        params.minimumSourceLimits?.[sourceName] ?? 0
      );
      const hasMore = rows.length > sourceLimit;
      if (hasMore) results[sourceName] = rows.slice(0, sourceLimit);
      sourcesPage[sourceName] = {
        returned: (results[sourceName] ?? []).length,
        limit: sourceLimit,
        has_more: hasMore,
      };
    }

    // Only an event source can carry the chronological keyset cursor. Some
    // Automations deliberately name their primary event source something other
    // than "content"; those sources are still bounded above and report
    // sources_page.has_more, but no fake cursor row is synthesized.
    if (!params.sourcePage && eventSourceNames.has(page.sourceName)) {
      const rows = results[page.sourceName] ?? [];
      const trimmed = rows.slice(0, page.limit);
      const hasMore = rows.length > page.limit;
      results[page.sourceName] = trimmed;
      const last = trimmed[trimmed.length - 1] as Record<string, unknown> | undefined;
      const lastOccurredAt = last?.occurred_at;
      const lastId = Number(last?.id);
      sourcesPage[page.sourceName] = {
        returned: trimmed.length,
        limit: page.limit,
        has_more: hasMore,
      };
      pageResult = {
        has_more: hasMore,
        ...(hasMore && lastOccurredAt && Number.isFinite(lastId)
          ? {
              next_cursor: {
                occurred_at: new Date(lastOccurredAt as string | Date).toISOString(),
                id: Math.trunc(lastId),
              },
            }
          : {}),
      };
    }
  }

  return {
    sourcesContent: results as Record<string, unknown[]>,
    eventSourceNames,
    contextSourceNames: normalizedSources.filter((source) => source.context).map((source) => source.name),
    readableEvents: buildScopedQuery('SELECT id FROM events', ['events'], queryContext, {
      excludeWorkspaceAudit: params.excludeWorkspaceAudit,
      entityReadRestrictions: readRestrictions,
    }),
    sourcesPage,
    sourcePages,
    requiredSources,
    page: pageResult,
    totalCount,
    totalCountChars,
    exceedsRowLimit,
  };
}

/**
 * The sources a window reads: an Automation with none reads every stored event.
 * The claim reader, the unchanged-window fingerprint and the window bound all
 * resolve them here, so they count the same rows.
 */
function effectiveAutomationSources(sources: AutomationSource[]): AutomationSource[] {
  return sources.length > 0 ? sources : [{ name: 'content', query: DEFAULT_AUTOMATION_SOURCE_QUERY }];
}

/** The Automation's effective sources: a nonempty version list wins over the assignment's. */
async function loadAutomationSourceSet(sql: DbClient, automationId: number) {
  const rows = await sql`
    SELECT w.organization_id, w.entity_ids, w.sources, w.created_by, v.version_sources
    FROM automations w
    LEFT JOIN automation_versions v ON v.id = w.current_version_id
    WHERE w.id = ${automationId}
    LIMIT 1
  `;
  const row = rows[0];
  if (!row) throw new ToolUserError(`Automation ${automationId} not found`, 404);
  const versionSources = parseJson(row.version_sources) || [];
  const sources = effectiveAutomationSources(
    (versionSources.length > 0 ? versionSources : parseJson(row.sources) || []) as AutomationSource[]
  );
  const normalized = await normalizeAutomationSources(sql, String(row.organization_id), sources);
  return { row, sources, normalized };
}

/**
 * An arrival cutoff for [windowStart, windowEnd) that leaves at most about
 * `rowLimit` matches in each of the Automation's own event sources.
 * Undefined when no event source has more, or when it has no event source:
 * context, metric and live feed sources do not consume stored arrivals.
 *
 * Reads with the same principal and scoping as `fingerprintAutomationSources`,
 * so the count matches the rows the claim hands out.
 */
export async function automationEventSourceCutoff(args: {
  sql: DbClient;
  automationId: number;
  windowStart: string;
  windowEnd: string;
  rowLimit: number;
}): Promise<Date | undefined> {
  const { row, normalized } = await loadAutomationSourceSet(args.sql, args.automationId);
  const eventSources = normalized.filter((source) => source.kind === 'event');
  if (eventSources.length === 0) return undefined;
  const organizationId = String(row.organization_id);
  const userId = row.created_by as string;
  const canonicalNames = new Set(
    eventSources.filter(hasCanonicalEventProjection).map((source) => source.name)
  );
  const queries = eventSources.map(({ name, query }) => ({ name, query }));
  const entityIds = parsePgNumberArray(row.entity_ids);
  const restrictions = await entityReadRestrictions(args.sql, { organizationId, userId });
  // The arrival time of the first event past `rowLimit` matches in any source
  // over [windowStart, windowEnd).
  const firstOverflow = async (windowEnd: string): Promise<Date | undefined> => {
    const results = await executeDataSources(
      queries,
      {
        organizationId,
        userId,
        entityIds,
        windowStart: args.windowStart,
        windowEnd,
        excludeProducedByAutomationId: args.automationId,
      },
      args.sql,
      {
        throwOnError: true,
        entityReadRestrictions: restrictions,
        wrapQuery: (scopedQuery, queryParams, sourceName) => {
          // Custom event SQL is only required to project `id`; read it through
          // to_jsonb unless the projection is canonical.
          const idExpr = canonicalNames.has(sourceName)
            ? '_automation_cut.id'
            : `(to_jsonb(_automation_cut) ->> 'id')::bigint`;
          const params = [...queryParams, organizationId, args.rowLimit];
          // Resolve the ids before the join. Joining on the to_jsonb expression
          // itself timed out on a large events table even for a few hundred ids.
          return {
            // security-allowed: scopedQuery is the validated, scoped source SQL;
            // the organization and offset are bound parameters.
            sql: `WITH _cut_ids AS MATERIALIZED (
                SELECT ${idExpr} AS id FROM (${scopedQuery}) AS _automation_cut
              )
              SELECT _cut_event.created_at FROM _cut_ids
              JOIN public.events _cut_event ON _cut_event.id = _cut_ids.id
                AND _cut_event.organization_id = $${params.length - 1}
              ORDER BY _cut_event.created_at OFFSET $${params.length} LIMIT 1`,
            params,
          };
        },
      }
    );
    let cutoff: Date | undefined;
    for (const rows of Object.values(results)) {
      const createdAt = (rows[0] as { created_at?: string | Date } | undefined)?.created_at;
      if (createdAt == null) continue;
      const at = new Date(createdAt);
      if (!cutoff || at < cutoff) cutoff = at;
    }
    return cutoff;
  };

  const cutoff = await firstOverflow(args.windowEnd);
  if (!cutoff) return undefined;
  // A source that orders and limits itself (newest first, say) selects other
  // rows from a shorter range, so every cut is checked again. Halving an
  // oversized range keeps such a source from shedding one page per read.
  const startMs = Date.parse(args.windowStart);
  const minimumEndMs = Math.min(startMs + 1, Date.parse(args.windowEnd));
  let endMs = Math.max(minimumEndMs, cutoff.getTime());
  while (endMs > minimumEndMs) {
    const overflow = await firstOverflow(new Date(endMs).toISOString());
    if (!overflow) break;
    endMs = Math.max(
      minimumEndMs,
      Math.min(overflow.getTime(), startMs + Math.ceil((endMs - startMs) / 2))
    );
  }
  // The millisecond mark cannot split arrivals that share one millisecond.
  return new Date(endMs);
}

/**
 * Cheap-vs-LLM schedule gate: execute the same normalized sources used by
 * read_knowledge and fingerprint their JSON rows. No model is called.
 * An unchanged window is persisted as durable zero-content cursor progress, so
 * subsequent ticks fingerprint the next period instead of retrying the same time.
 */
export async function fingerprintAutomationSources(args: {
  sql: DbClient;
  automationId: number;
  windowStart: string;
  windowEnd: string;
}): Promise<{ fingerprint: string | undefined; empty: boolean }> {
  const { row, sources, normalized } = await loadAutomationSourceSet(args.sql, args.automationId);
  // An unqueried or partial live source never proves an unchanged window.
  if (normalized.some((source) => source.kind === 'feed')) return { fingerprint: undefined, empty: false };
  const result = await queryContentData(args.sql, {
    sources,
    normalizedSources: normalized,
    window_start: args.windowStart,
    window_end: args.windowEnd,
    organizationId: String(row.organization_id),
    // Scheduled and headless: no caller tier. Live feed sources returned above.
    sourceContext: null,
    tokenType: null,
    // Scheduled fingerprinting is a read on behalf of the Automation author.
    // Without that durable principal, private sources look permanently empty.
    userId: row.created_by as string,
    entityIds: parsePgNumberArray(row.entity_ids),
    // Excluded here too, and not only for symmetry: `skip_if_unchanged`
    // fingerprints these rows, so an Automation that saw its own output would
    // register its own write as a change and re-fire on every tick forever.
    automationId: args.automationId,
    throwOnSourceError: true,
    fingerprintMode: true,
  });
  // A capped prefix cannot prove an unchanged source. Dispatch the run instead
  // of allowing the scheduler to book unexamined arrivals.
  if (result.exceedsRowLimit) return { fingerprint: undefined, empty: false };
  const sourceState = Object.fromEntries(
    Object.entries(result.sourcesContent).map(([sourceName, sourceRows]) => [
      sourceName,
      sourceRows.sort((left, right) => stableJson(left).localeCompare(stableJson(right))),
    ])
  );
  const fingerprint = createHash('sha256')
    .update(stableJson(sourceState))
    .digest('hex');
  const empty = Object.values(sourceState).every(
    (sourceRows) => !Array.isArray(sourceRows) || sourceRows.length === 0
  );
  return { fingerprint, empty };
}

// ============================================
// Automation Mode Handler
// ============================================

export async function handleAutomationMode(
  args: GetContentArgs,
  env: Env,
  sql: DbClient,
  context: Pick<ToolContext, 'agentId' | 'actingAutomationId' | 'actingRunId' | 'clientId' | 'abortSignal'> &
    Partial<Pick<ToolContext, 'isAuthenticated' | 'automationReadPrincipalId' | 'personalMemoryPrincipal'>> & {
    /** Required: the device access rule reads the caller's tier from these. */
    sourceContext: ToolContext['sourceContext'] | null;
    tokenType: ToolContext['tokenType'] | null;
    organizationId: string;
    /** Verified caller, or null when the read is a headless Automation run. */
    userId: string | null;
    /** Exclude workspace-identity audit rows for ordinary-member reads. */
    excludeWorkspaceAudit?: boolean;
    claimedWindow?: {
      runId: number;
      windowStart: string;
      windowEnd: string;
      leaseExpiresAt?: string;
      templateVersionId: number | null;
      /** Bytes the claim adds to this response, kept free while choosing rows. */
      reservedBytes?: number;
    };
    throwOnSourceError?: boolean;
  }
): Promise<GetContentResult> {

  const automationId = args.automation_id!;
  if (
    context.claimedWindow &&
    args.run_id != null &&
    Number(args.run_id) !== context.claimedWindow.runId
  ) {
    throw new ToolUserError(
      `Automation run ${args.run_id} does not match claimed run ${context.claimedWindow.runId}.`,
      409
    );
  }
  // A verified run session reads its own run even when the caller omits
  // run_id: prepared sources and the run's snapshot exist only on the run.
  const boundRunId = args.run_id != null ? Number(args.run_id) : context.claimedWindow?.runId;
  const boundRun =
    boundRunId != null
      ? await loadBoundAutomationRun(sql, context.organizationId, automationId, boundRunId)
      : null;

  if (
    boundRun?.versionId != null &&
    args.template_version_id != null &&
    Number(args.template_version_id) !== boundRun.versionId
  ) {
    throw new ToolUserError(
      `Automation run ${boundRunId} is pinned to template version ${boundRun.versionId}, not ${args.template_version_id}.`,
      409
    );
  }

  // A verified lease or bound run snapshot wins over the live Automation and
  // a caller-provided version. The version row is still constrained to this
  // Automation group by the join below.
  const pinnedVersionId =
    context.claimedWindow?.templateVersionId ??
    boundRun?.versionId ??
    args.template_version_id ??
    null;
  const automationResult = await sql`
    SELECT
      i.id,
      i.entity_ids,
      i.sources,
      i.schedule,
      i.created_by,
      i.organization_id,
      cv.outputs as template_outputs,
      cv.reactions_guidance,
      cv.version_sources,
      (SELECT COALESCE(json_agg(json_build_object('id', e.id, 'name', e.name, 'type', et.slug, 'metadata', e.metadata, 'field_controls', e.field_controls)), '[]'::json) FROM entities e JOIN entity_types et ON et.id = e.entity_type_id WHERE e.id = ANY(${boundRun?.automationScript ? sql`${pgBigintArray(boundRun.entityIds)}::bigint[]` : sql`i.entity_ids`})) as entities
    FROM automations i
    LEFT JOIN automation_versions cv
      ON cv.id = COALESCE(${pinnedVersionId}::bigint, i.current_version_id)
     AND cv.automation_id = i.automation_group_id
    WHERE i.id = ${automationId}
      AND i.organization_id = ${context.organizationId}
    LIMIT 1
  `;

  if (automationResult.length === 0) {
    throw new ToolUserError(`Automation ${automationId} not found`, 404);
  }

  const automation = automationResult[0];

  const versionSources = parseJson(automation.version_sources) || [];
  const automationSources =
    boundRun?.automationScript?.sources ??
    (versionSources.length > 0 ? versionSources : parseJson(automation.sources) || []);
  // The extraction contract is composed from versioned outputs and the
  // optional reaction input contract.
  const templateExtractionSchema = await deriveAutomationExtractionSchema(
    sql,
    automation.organization_id as string,
    parseJson(automation.template_outputs) as Outputs | null,
    automationId,
    { scriptSnapshot: boundRun?.automationScript }
  );

  const automationEntityIds = boundRun?.entityIds ?? parsePgNumberArray(automation.entity_ids);
  let sources = effectiveAutomationSources(automationSources);

  // A workspace-sourced event window receives exact durable pointers in addition to
  // its authored context sources. Include those rows in the same Automation read
  // so the returned window_token proves what the agent saw and complete_window
  // can link or cite the triggering events normally.
  //
  // The rows stay governed: this source reads the same
  // org/window/entity-scoped `events` CTE as every authored source, so an id
  // outside the Automation's scope resolves to no row rather than to unscoped
  // data. The exact ids travel through the data-source placeholder compiler so
  // they remain bound parameters instead of executable SQL text.
  const requestedTriggerContentIds = [
    ...new Set(
      (args.content_ids ?? [])
        .map((id) => Number(id))
        .filter((id) => Number.isSafeInteger(id) && id > 0)
    ),
  ];
  if (boundRun) {
    const queuedTriggerIds = new Set(boundRun.triggerContentIds);
    const unexpected = requestedTriggerContentIds.filter(
      (id) => !queuedTriggerIds.has(id)
    );
    if (unexpected.length > 0) {
      throw new ToolUserError(
        `Automation run ${boundRunId} does not include trigger content id${unexpected.length === 1 ? '' : 's'} ${unexpected.join(', ')}.`,
        409
      );
    }
  }
  const triggerContentIds = boundRun
    ? [...new Set(boundRun.triggerContentIds)]
    : requestedTriggerContentIds;
  let triggerInputSourceName: string | null = null;
  if (triggerContentIds.length > MAX_COALESCED_AUTOMATION_EVENT_INPUTS) {
    throw new ToolUserError(
      `Automation event windows accept at most ${MAX_COALESCED_AUTOMATION_EVENT_INPUTS} exact trigger inputs.`,
      422
    );
  }
  if (triggerContentIds.length > 0) {
    const occupiedNames = new Set(sources.map((source) => source.name));
    let sourceName = '__event_inputs';
    for (let suffix = 2; occupiedNames.has(sourceName); suffix++) {
      sourceName = `__event_inputs_${suffix}`;
    }
    triggerInputSourceName = sourceName;
    sources = [
      {
        name: sourceName,
        // Exact durable pointers retain the historical SELECT * shape so they
        // stay unbounded. The scoped events CTE still enforces org/window/entity
        // access before this source is paged.
        query: `SELECT * FROM events
          WHERE id = ANY(string_to_array({{query.eventContentIds}}, ',')::bigint[])
          ORDER BY occurred_at DESC`,
      },
      ...sources,
    ];
  }

  // A bound run owns its queued window. Interactive previews may still request
  // an explicit range or fall back to the Automation's arrival mark.
  let windowStart: Date, windowEnd: Date, lastCompletedWindowStart: Date | null;
  // The mark, when the range handed out does not start at it. An explicitly
  // selected later range books nothing before itself, so the rows stored
  // between the mark and it stay unclaimed and the payload has to say so.
  let arrivalMark: Date | null = null;
  if (context.claimedWindow) {
    windowStart = new Date(context.claimedWindow.windowStart);
    windowEnd = new Date(context.claimedWindow.windowEnd);
    lastCompletedWindowStart = await readLastCompletedWindowStart(sql, automationId);
  } else if (boundRun) {
    windowStart = boundRun.windowStart;
    windowEnd = boundRun.windowEnd;
    lastCompletedWindowStart = await readLastCompletedWindowStart(sql, automationId);
  } else if (args.since && args.until) {
    // An agent-chosen arrival range. `until` is inclusive as the caller means
    // it, and the end is clamped to the horizon: a completion may never book
    // rows that are still settling.
    const [pending, horizon] = await Promise.all([
      readPendingWindow(sql, automationId),
      readArrivalHorizon(sql),
    ]);
    if (!pending) {
      throw new ToolUserError(`Automation ${automationId} not found`, 404);
    }
    arrivalMark = pending.windowStart;
    lastCompletedWindowStart = pending.lastCompletedWindowStart;
    ({ windowStart, windowEnd } = requestedArrivalWindow(
      parseDateAlias(args.since).date,
      parseUntilDate(args.until),
      horizon
    ));
    if (windowEnd <= windowStart) {
      throw new ToolUserError(
        `Automation ${automationId} has no settled arrivals in the requested range: ` +
          `the arrival horizon has not passed ${windowStart.toISOString()}. ` +
          `Rows must settle for ${automationArrivalSettleMs() / 1000}s, ` +
          'and in-flight transactions can delay the window further.',
        409
      );
    }
  } else {
    ({ windowStart, windowEnd, lastCompletedWindowStart } = await computePendingWindow(
      sql,
      automationId
    ));
  }

  // What an explicitly selected later range leaves behind. Ordinary reads start
  // at the mark and skip nothing, so this is null for them.
  const unclaimedNote = arrivalMark ? describeUnclaimedArrivals(arrivalMark, windowStart) : null;

  // Pagination changes the rows returned, never the run's assigned arrival bounds.

  const contentLimit = Math.min(Math.max(args.limit || 100, 1), MAX_DATA_SOURCE_ROWS); // Page size; agents can request more pages with next_cursor.
  const contentOffset = args.offset || 0;
  const windowStartIso = windowStart.toISOString();
  const windowEndIso = windowEnd.toISOString();

  const sourceEntityIds = automationEntityIds;
  const entityIdPlaceholders = sourceEntityIds.map((_, i) => `$${i + 1}`).join(',');

  // A headless Automation run acts on behalf of its durable author. Interactive
  // reads keep the verified caller's own connection visibility.
  const visibilityUserId = context.userId ?? (automation.created_by as string);

  // `prepare` read as the creator and does not record which rows it used.
  const preparationSources =
    (visibilityUserId === automation.created_by && boundRun?.preparationSources) || {};
  const preparationOffsets: Record<string, number> = {};
  let preparationOffset: number | undefined;
  let sourceContinuation: SourceWindowPage | undefined;
  if (args.source_cursor || args.source_name) {
    if (!args.source_cursor || !args.source_name || args.before_occurred_at || args.before_id) {
      throw new ToolUserError('Pair source_name with source_cursor; do not mix source and event cursors.', 400);
    }
    const cursor = await verifyWindowToken(args.source_cursor, env);
    if (!boundRunId || cursor.run_id !== boundRunId || cursor.automation_id !== automationId ||
        cursor.window_start !== windowStartIso || cursor.window_end !== windowEndIso) {
      throw new ToolUserError('Source cursor does not belong to this Automation run/window.', 409);
    }
    if (Object.hasOwn(preparationSources, args.source_name)) {
      preparationOffset = cursor.preparation_offsets?.[args.source_name];
      if (!Number.isSafeInteger(preparationOffset) || preparationOffset! < 1 || preparationOffset! >= preparationSources[args.source_name].length) {
        throw new ToolUserError('Source cursor has no next page for this preparation source.', 409);
      }
    } else {
      sourceContinuation = cursor.source_pages?.find((page) => page.name === args.source_name);
      if (!sourceContinuation?.next_cursor) throw new ToolUserError('Source cursor has no next page for this source.', 409);
    }
  }

  // Run content query and total stats in parallel
  const contentData = await queryContentData(sql, {
    sources: preparationOffset !== undefined ? [] : sources,
    sourcePage: sourceContinuation,
    window_start: windowStartIso,
    window_end: windowEndIso,
    organizationId: automation.organization_id as string,
    userId: visibilityUserId,
    // The requested Automation selects sources, never the caller's authority.
    agentId: context.agentId,
    actingAutomationId: context.actingAutomationId,
    sourceContext: context.sourceContext,
    tokenType: context.tokenType,
    abortSignal: context.abortSignal,
    entityIds: automationEntityIds,
    query:
      triggerContentIds.length > 0
        ? { eventContentIds: triggerContentIds.join(',') }
        : undefined,
    minimumSourceLimits: triggerInputSourceName
      ? { [triggerInputSourceName]: triggerContentIds.length }
      : undefined,
    fullFidelitySourceNames: triggerInputSourceName
      ? [triggerInputSourceName]
      : undefined,
    automationId: Number(automation.id),
    throwOnSourceError: context.throwOnSourceError || Boolean(context.claimedWindow || boundRun),
    excludeWorkspaceAudit: context.excludeWorkspaceAudit,
    page: {
      sourceName: 'content',
      limit: contentLimit,
      beforeOccurredAt: args.before_occurred_at,
      beforeId: args.before_id,
    },
  });
  const { eventSourceNames, contextSourceNames, totalCount, totalCountChars } = contentData;
  let {
    sourcesContent,
    page: contentPage,
    sourcesPage,
  } = contentData;
  // Later passes only trim these event sources, so one lookup covers every
  // normalization below. Custom event SQL may project any id, so the lookup is
  // limited to events this window read itself admits.
  const indexingStatuses = await loadIndexingStatuses(
    sql,
    eventSourceIds(sourcesContent, eventSourceNames),
    automation.organization_id as string,
    contentData.readableEvents
  );
  // Custom SQL need only project id. Hydrate attachment bindings from readable
  // events rather than trusting missing or authored source columns, keeping the
  // declared projection intact. Refresh before normalization so both projections
  // carry reader-bound links and their signed bytes count toward the budget.
  // A context row's id need not be an event's, so a link is renewed only when the
  // event with that id carries its file. The row stays outside the window.
  const attachmentRows = [...eventSourceNames, ...contextSourceNames]
    .flatMap((name) => (sourcesContent[name] ?? []) as ContentItem[])
    .filter((item) => Array.isArray(item.attachments) && item.attachments.length > 0);
  const attachmentIds = [...new Set(attachmentRows.map((item) => Number(item.id)))]
    .filter((id) => Number.isSafeInteger(id) && id > 0);
  const readable = contentData.readableEvents;
  const bindingParams = [...readable.params, pgBigintArray(attachmentIds), automation.organization_id];
  const bindingRows = attachmentIds.length > 0
    ? await sql.unsafe<Pick<ContentItem, 'id' | 'origin_id' | 'connection_id' | 'feed_id'> & { artifact_ids: unknown[] | null }>(
        `SELECT e.id, e.origin_id, e.connection_id, e.feed_id,
                jsonb_path_query_array(e.attachments, '$[*].artifact_id') AS artifact_ids
         FROM (${readable.sql}) readable JOIN public.events e ON e.id = readable.id
         WHERE readable.id = ANY($${bindingParams.length - 1}::bigint[])
           AND e.organization_id = $${bindingParams.length}`,
        bindingParams as never[]
      )
    : [];
  const bindings = new Map(bindingRows.map((row) => [Number(row.id), row]));
  const artifactStore = getLobuCoreServices()?.getArtifactStore() ?? new ArtifactStore();
  for (const row of attachmentRows) {
    const binding = bindings.get(Number(row.id));
    row.attachments = row.attachments!.map((attachment) => {
      if (!binding?.artifact_ids?.includes(attachment?.artifact_id)) return attachment;
      const item = { ...binding, attachments: [attachment] };
      refreshEventArtifactDownloadUrls({
        items: [item],
        ctx: {
          ...context, userId: visibilityUserId,
          isAuthenticated: context.isAuthenticated ?? false, tokenType: context.tokenType ?? 'anonymous',
        },
        publicGatewayUrl: resolvePublicGatewayUrl(),
        artifactStore,
      });
      return item.attachments[0];
    });
  }
  let allContent = normalizeEventSources(sourcesContent, eventSourceNames, indexingStatuses);

  for (const [name, rows] of Object.entries(preparationSources)) {
    if (args.source_name && args.source_name !== name) continue;
    if (Object.hasOwn(sourcesContent, name) || sources.some((source) => source.name === name)) {
      throw new ToolUserError(`Preparation source name is already configured: ${name}`, 409);
    }
    const offset = args.source_name === name ? preparationOffset ?? 0 : 0;
    const page = rows.slice(offset, offset + contentLimit);
    const finalized = finalizeDynamicQueryRows(page);
    if (finalized.sidecarCollisions.length) throw new ToolUserError(`Preparation source ${name} conflicts with truncation metadata.`, 422);
    sourcesContent[name] = finalized.rows as unknown as ContentItem[];
    sourcesPage[name] = { returned: page.length, limit: contentLimit, has_more: offset + page.length < rows.length };
    if (sourcesPage[name].has_more) preparationOffsets[name] = offset + page.length;
  }

  let contentIds = allContent
    .map((item) => Number((item as Record<string, unknown>).id))
    .filter((id) => Number.isFinite(id) && id > 0)
    .map((id) => Math.trunc(id));

  // Generate signed JWT window token with the exact content IDs returned to
  // the worker. complete_window uses these IDs directly, so window bookkeeping
  // matches what the agent actually saw.
  // Claimed/internal execution tokens carry the run attempt and optional lease
  // fence. External run-bound reads carry the run whose snapshot supplied the
  // version, window, and content set. Interactive ad-hoc reads remain unbound.
  const tokenRunId = boundRunId ?? null;
  const recordReads = async () => {
    if (tokenRunId != null) {
      await recordRunReads(sql, context, automationId, tokenRunId, contentIds,
        contentData.requiredSources.map((source) => source.feed_id));
    }
  };
  const signWindow = () => generateWindowToken(
    {
      automation_id: automationId,
      ...(tokenRunId != null ? { run_id: tokenRunId } : {}),
      window_start: windowStartIso,
      window_end: windowEndIso,
      content_count: contentIds.length,
      content_ids: contentIds,
      ...(context.claimedWindow
        ? {
            ...(context.claimedWindow.leaseExpiresAt
              ? { lease_expires_at: context.claimedWindow.leaseExpiresAt }
              : {}),
          }
        : {}),
      required_sources: contentData.requiredSources,
      source_pages: contentData.sourcePages,
      ...(Object.keys(preparationOffsets).length ? { preparation_offsets: preparationOffsets } : {}),
    },
    env
  );
  let windowToken = await signWindow();
  for (const name of Object.keys(preparationOffsets)) sourcesPage[name].next_cursor = windowToken;
  const setSourceCursors = () => {
    for (const receipt of contentData.sourcePages) {
      if (receipt.next_cursor) sourcesPage[receipt.name].next_cursor = windowToken;
    }
  };
  setSourceCursors();

  // Bound entities ride the payload as structured rows (id, name, type,
  // metadata, field_controls) — field_controls marks human-owned field values
  // the agent must not clobber without new evidence.
  const boundEntities: unknown[] = Array.isArray(automation.entities)
    ? automation.entities
    : (parseJson(automation.entities) ?? []);

  const historyRead = {
    scope: { organizationId: context.organizationId, principal: visibilityUserId },
    restrictions: context.agentId || context.actingAutomationId ? await entityReadRestrictions(sql, context) : [],
    // Automation mode already requires membership or the Automation's own run.
    excludeOperationalTrail: false,
    excludeWorkspaceAudit: context.excludeWorkspaceAudit ?? false,
    actingAutomationId: trustedSessionAutomation(context)?.automationId,
  };

  // Compute unprocessed ranges when no specific date range requested
  // This helps agents understand what months need processing.
  // Bounded to the recent-arrival horizon (same 90-day precedent as
  // get_automation's pending histogram): without a bound the planner walks
  // the entity's full event history. Bucketed and bounded on `created_at` —
  // arrival order is what windows claim on (window_axis: 'created_at'), so a
  // backfilled old event counts in its arrival month, not its source month.
  let unprocessedRanges: UnprocessedRange[] | undefined = !args.since && !args.until ? [] : undefined;
  if (unprocessedRanges && sourceEntityIds.length > 0) {
    const UNPROCESSED_RANGES_LOOKBACK_DAYS = 90;
    const lookbackIso = new Date(
      Date.now() - UNPROCESSED_RANGES_LOOKBACK_DAYS * 24 * 60 * 60 * 1000
    ).toISOString();
    const readable = eventReadSqlLiteral(historyRead, 'c');
    // Query content and linked counts by month in parallel
    const [monthlyContent, monthlyLinked] = await Promise.all([
      sql.unsafe(
        `
        SELECT
          DATE_TRUNC('month', c.created_at) as month,
          COUNT(*) as total
        FROM current_event_records c
        WHERE c.entity_ids && ARRAY[${entityIdPlaceholders}]::bigint[]
          AND ${approvalNoticeExclusionSql('c')}
          AND c.created_at >= $${sourceEntityIds.length + 1}::timestamptz
          ${readable}
        GROUP BY DATE_TRUNC('month', c.created_at)
        ORDER BY month
      `,
        [...sourceEntityIds, lookbackIso]
      ),
      sql.unsafe(
        `
        SELECT
          DATE_TRUNC('month', c.created_at) as month,
          COUNT(DISTINCT c.id) as linked
        FROM current_event_records c
        JOIN automation_run_events iwc ON c.id = iwc.event_id
        WHERE c.entity_ids && ARRAY[${entityIdPlaceholders}]::bigint[]
          AND c.created_at >= $${sourceEntityIds.length + 1}::timestamptz
          ${readable}
          AND iwc.automation_id = $${sourceEntityIds.length + 2}
        GROUP BY DATE_TRUNC('month', c.created_at)
      `,
        [...sourceEntityIds, lookbackIso, automationId]
      ),
    ]);

    unprocessedRanges = foldUnprocessedRanges(
      monthlyContent as Array<{ month: string; total: number | string }>,
      monthlyLinked as Array<{ month: string; linked: number | string }>,
      true
    );

    const rangesWithUnprocessed = unprocessedRanges.filter((r) => r.unprocessed_content > 0);
    if (rangesWithUnprocessed.length > 0) {
      logger.info(
        `[get_content] Automation ${automationId} has ${rangesWithUnprocessed.length} months with unprocessed content`
      );
    }
  }

  // Build past reactions history for self-learning
  const reactionsGuidance = (automation.reactions_guidance as string) || undefined;
  // Each context source is optional. An unavailable operations catalog must
  // not discard a successful read of the user's corrections, or vice versa.
  const unavailable = (source: string) => (err: unknown) => {
    logger.warn({ err, source }, '[get_content] Failed to fetch Automation context');
    return undefined;
  };
  const [pastReactions, operations, pastFeedback] = await Promise.all([
    getPastReactionsSummary(historyRead, automationId, 30).catch(unavailable('past_reactions')),
    getAvailableOperations(automationEntityIds, context.organizationId, Number(automationId))
      .catch(unavailable('available_operations')),
    getRecentFeedbackSummary(historyRead, automationId, 10).catch(unavailable('past_feedback')),
  ]);

  const response = (): GetContentResult => ({
    content: allContent,
    total: contentIds.length,
    page: {
      limit: contentLimit,
      offset: contentOffset,
      has_more: contentPage?.has_more ?? false,
      ...(contentPage?.next_cursor ? { next_cursor: contentPage.next_cursor } : {}),
    },
    window_token: windowToken,
    window_start: windowStartIso,
    window_end: windowEndIso,
    window_axis: 'created_at',
    window_lag: {
      last_window_start: lastCompletedWindowStart
        ? lastCompletedWindowStart.toISOString()
        : null,
      unclaimed_from: arrivalMark && unclaimedNote ? arrivalMark.toISOString() : null,
      unclaimed_to: unclaimedNote ? windowStartIso : null,
      // The numbers alone did not change what a run did. Automation runs read
      // this through run_sdk as JSON, so the guidance has to be IN the payload,
      // not only in the markdown a tool-call client renders.
      ...(unclaimedNote ? { guidance: unclaimedNote } : {}),
    },
    extraction_schema: templateExtractionSchema ?? undefined,
    sources: sourcesContent as Record<string, ContentItem[]>,
    // Per-source page state. Every SQL-backed source is capped at `limit`, so
    // this is how a caller tells a fully-read source from a truncated one.
    sources_page: sourcesPage,
    entities: boundEntities.length > 0 ? boundEntities : undefined,
    unprocessed_ranges: unprocessedRanges,
    reactions_guidance: reactionsGuidance,
    past_reactions: pastReactions,
    past_feedback: pastFeedback,
    available_operations: operations?.length ? operations : undefined,
    // Total stats for the full date range (helps agents estimate tokens)
    total_count: totalCount,
    total_count_chars: totalCountChars,
    estimated_tokens: Math.ceil(totalCountChars / 4),
    token_warning:
      totalCountChars > 400_000
        ? `Content is ~${Math.ceil(totalCountChars / 4000)}k tokens. Consider reducing limit or date range.`
        : undefined,
  });

  const serializedBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
  const initial = response();
  const initialBytes = serializedBytes(initial);
  const rowBudget = AUTOMATION_READ_MAX_BYTES - (context.claimedWindow?.reservedBytes ?? 0);
  const returnInitial = async () => {
    await recordReads();
    return initial;
  };
  if (initialBytes <= rowBudget) return returnInitial();

  // Reserve the entire fixed envelope before admitting primary event rows.
  // Context sources have no cursor: never trim them to make a response fit.
  // Include their normalized event representations as well as their raw rows.
  const primaryRows = eventSourceNames.has('content') ? sourcesContent.content ?? [] : [];
  const auxiliarySources = { ...sourcesContent, content: [] };
  const auxiliaryContent = normalizeEventSources(auxiliarySources, eventSourceNames, indexingStatuses);
  const fixedEnvelope = { ...initial, sources: auxiliarySources, content: auxiliaryContent };
  // The existing token contains the full ID set, so it already bounds the ID
  // claim. Reserve room for a newly introduced next cursor, its signed claims,
  // and changing page counters. The final serialized result is checked again.
  let usedBytes = serializedBytes(fixedEnvelope) + 1024;
  const cannotFit = () => new ToolUserError(
    'Automation knowledge response cannot fit its byte budget with the required context and one content row. ' +
      'Narrow non-pageable sources or bound entity payloads. Exact event inputs must fit in full. ' +
      'No source rows were skipped and the window was not completed.',
    422
  );
  // Rows are dropped to honor the reservation, but it never refuses a response
  // that fits without it: a script can still reduce it before returning.
  const returnUntrimmed = () => {
    if (initialBytes > AUTOMATION_READ_MAX_BYTES) throw cannotFit();
    return returnInitial();
  };
  if (!contentPage) return returnUntrimmed();

  const normalizedBytes = new Map(initial.content.map((row) => {
    const record = row as Record<string, unknown>;
    return [Number(record.id), serializedBytes(record) + 1];
  }));
  const auxiliaryBytes = new Map(auxiliaryContent.map((row) => {
    const record = row as Record<string, unknown>;
    return [Number(record.id), serializedBytes(record) + 1];
  }));
  const seenPrimaryIds = new Set<number>();

  let retained = 0;
  let retainedUnreserved = 0;
  for (const [index, row] of primaryRows.entries()) {
    const id = Number((row as Record<string, unknown>).id);
    usedBytes += serializedBytes(row) + 1;
    if (!seenPrimaryIds.has(id)) {
      seenPrimaryIds.add(id);
      usedBytes += (normalizedBytes.get(id) ?? 0) - (auxiliaryBytes.get(id) ?? 0);
    }
    // A primary row can replace a larger auxiliary representation of the same
    // event, so later prefixes may fit even if an earlier prefix did not.
    if (usedBytes <= rowBudget) retained = index + 1;
    if (usedBytes <= AUTOMATION_READ_MAX_BYTES) retainedUnreserved = index + 1;
  }
  if (retained === 0 && initialBytes > AUTOMATION_READ_MAX_BYTES) retained = retainedUnreserved;
  if (retained === 0 || retained === primaryRows.length) return returnUntrimmed();

  const keptRows = primaryRows.slice(0, retained);
  const last = keptRows[keptRows.length - 1] as Record<string, unknown>;
  const lastId = Number(last.id);
  if (!last.occurred_at || !Number.isFinite(lastId)) return returnUntrimmed();
  sourcesContent = { ...sourcesContent, content: keptRows };
  allContent = normalizeEventSources(sourcesContent, eventSourceNames, indexingStatuses);
  contentIds = allContent.map(item => Math.trunc(Number((item as Record<string, unknown>).id)))
    .filter(id => Number.isFinite(id) && id > 0);
  contentPage = {
    has_more: true,
    next_cursor: { occurred_at: new Date(last.occurred_at as string | Date).toISOString(), id: Math.trunc(lastId) },
  };
  sourcesPage = {
    ...sourcesPage,
    content: { returned: retained, limit: contentLimit, has_more: true },
  };
  // Sign precisely the retained IDs and cursor, never the byte-omitted suffix.
  windowToken = await signWindow();
  for (const name of Object.keys(preparationOffsets)) sourcesPage[name].next_cursor = windowToken;
  setSourceCursors();
  const bounded = response();
  if (serializedBytes(bounded) > AUTOMATION_READ_MAX_BYTES) throw cannotFit();
  await recordReads();
  return bounded;
}
