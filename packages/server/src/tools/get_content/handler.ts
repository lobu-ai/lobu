/**
 * Tool: read_knowledge — main handler.
 *
 * List or search content for an entity.
 * Provide `query` parameter to perform semantic/full-text search.
 * Omit `query` to list all content with filters.
 */

import { resolveAutomationConnectionVisibilityUserId } from '../../authz/automation-connection-visibility';
import { type EntityReadRestrictions, entityReadRestrictions, filterEntityReadRows } from '../../authz/entity-read-policy';
import type { ContentItem } from '@lobu/connector-sdk';
import {
  resolveActingPrincipal,
} from '../../authz/entity-policy';
import { hasRequiredMcpScope } from '../../auth/tool-access';
import {
  canReadWorkspaceIdentity,
  isInProcessSystemCall,
  isPublicReader,
  scopeRemedy,
  workspaceScopeDenialMessage,
} from '../../tools/access-control';
import { withAccessRemedy } from '../../tools/access-fix';
import { createDbClientFromEnv, type DbClient, getDb, pgBigintArray } from '../../db/client';
import { AUTOMATION_RUN_SOURCE } from '../../gateway/automation-run-session';
import { ArtifactStore } from '../../gateway/files/artifact-store';
import { parseAutomationRunConversationId } from '../../gateway/permissions/automation-run-intent';
import type { Env } from '../../index';
import {
  canIssueTemplateActionCapability,
  issueTemplateActionCapabilityWindow,
  TEMPLATE_ACTION_CAPABILITY_META_KEY,
} from '../../interactions/template-action-capability';
import { getLobuCoreServices } from '../../lobu/gateway';
import { authzScopeFromToolContext, sourceReadScopeFromToolContext } from '../../authz/scope';
import { ToolUserError } from '../../utils/errors';
import { readSourceRecordActivity } from '../../utils/source-record-reads';
import {
  getNormalizedScoreContent,
  getNormalizedScoreContentCount,
} from '../../utils/content-scoring';
import { searchContentByText } from '../../utils/content-search';
import { parseDateAlias, parseUntilDate } from '../../utils/date-aliases';
import logger from '../../utils/logger';
import { requireOrgReadAccess, requireReadAccess } from '../../utils/organization-access';
import { resolvePublicGatewayUrl } from '../../utils/public-origin';
import { rewriteQueries } from '../../utils/query-rewriter';
import {
  buildContentUrl,
  type EntityInfo,
  getOrganizationSlug,
  getPublicWebUrl,
} from '../../utils/url-builder';
import type { ToolContext } from '../registry';
import { attachMcpResultMeta } from '../mcp-result-meta';
import {
  fetchByContentIds,
  fetchClassificationStats,
  fetchIncludeSuperseded,
  fetchPendingContent,
} from './query';
import {
  buildContentItems,
  hydrateToolInvocationRequests,
  refreshEventArtifactDownloadUrls,
} from './render';
import {
  GetContentSchema,
  type GetContentArgs,
  getIncludeSupersededValidationErrors,
  getListingOnlyErrors,
  getRelevanceSearchErrors,
} from './schema';
import type { ContentRow, GetContentResult, IdRow, ReadKnowledgeItem } from './types';
import { handleAutomationMode } from './automation-mode';
import { readAutomationChanges } from './changes';
import { resolveMcpActivityScope } from './mcp-activity-filter';
import { withValidatedArgs } from '../validate-args';
import { revealSkillApprovalProposals } from '../admin/manage_skills';

const MAX_EXACT_CONTENT_IDS = 2000;
const PENDING_READ_FIELDS = new Set<keyof GetContentArgs>([
  'indexing_status', 'agent_id', 'entity_id', 'content_ids',
  'limit', 'offset', 'include_total', 'sort_by', 'sort_order', 'include_superseded',
]);

function validatePendingRead(args: GetContentArgs): void {
  const unsupported: string[] = (Object.keys(args) as Array<keyof GetContentArgs>)
    .filter((key) => args[key] !== undefined && !PENDING_READ_FIELDS.has(key));
  if (args.include_superseded) unsupported.push('include_superseded');
  if (args.sort_by === 'score') unsupported.push('sort_by=score');
  if (unsupported.length) {
    throw new ToolUserError(`indexing_status=pending cannot be combined with ${unsupported.join(', ')}.`, 400);
  }
  if (args.agent_id !== undefined && !args.agent_id.trim()) {
    throw new ToolUserError('agent_id must not be blank.', 400);
  }
  if (!args.agent_id && !args.entity_id && !args.content_ids?.length) {
    throw new ToolUserError('indexing_status=pending requires agent_id, entity_id, or content_ids.', 400);
  }
  if (args.content_ids?.some((id) => !Number.isSafeInteger(id) || id < 1)) {
    throw new ToolUserError('content_ids must contain positive integer event IDs.', 400);
  }
  if (args.limit != null && (!Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > 2000)) {
    throw new ToolUserError('limit must be an integer between 1 and 2000.', 400);
  }
  if (args.offset != null && (!Number.isSafeInteger(args.offset) || args.offset < 0)) {
    throw new ToolUserError('offset must be a non-negative integer.', 400);
  }
}

function interactiveEventIds(items: ContentItem[]): number[] {
  return items.flatMap((item) => {
    if (item.is_superseded) return [];
    const template = item.payload_template;
    if (!template || typeof template !== 'object' || Array.isArray(template)) return [];
    const interactions = (template as Record<string, unknown>).interactions;
    if (!interactions || typeof interactions !== 'object' || Array.isArray(interactions)) return [];
    return Object.keys(interactions).length > 0 ? [item.id] : [];
  });
}

async function loadClaimedAutomationWindow(
  sql: DbClient,
  runId: number,
  automationId: number
): Promise<
  | {
      runId: number;
      windowStart: string;
      windowEnd: string;
      leaseExpiresAt?: string;
      templateVersionId: number | null;
    }
  | undefined
> {
  const [run] = await sql<{
    window_start: string | null;
    window_end: string | null;
    expires_at: string | null;
    version_id: number | string | null;
  }>`
    SELECT approved_input->>'window_start' AS window_start,
           approved_input->>'window_end' AS window_end,
           CASE
             WHEN approved_input->>'version_id' ~ '^\\d+$'
               THEN (approved_input->>'version_id')::bigint
             ELSE NULL
           END AS version_id,
           runs.expires_at
    FROM runs
    WHERE runs.id = ${runId}
      AND runs.automation_id = ${automationId}
      AND runs.run_type IN ('automation', 'automation_eval')
      AND runs.status IN ('claimed', 'running')
    LIMIT 1
  `;
  if (!run?.window_start || !run.window_end) return undefined;
  return {
    runId,
    windowStart: new Date(run.window_start).toISOString(),
    windowEnd: new Date(run.window_end).toISOString(),
    templateVersionId: run.version_id == null ? null : Number(run.version_id),
    ...(run.expires_at ? { leaseExpiresAt: new Date(run.expires_at).toISOString() } : {}),
  };
}

/**
 * Connection-visibility principal for Automation knowledge.read.
 *
 * - Interactive (human MCP / ordinary agent chat): the verified caller.
 * - Signed Automation run (`AUTOMATION_RUN_SOURCE`): null → Automation.created_by,
 *   but only when the verified run identity matches `requestedAutomationId`.
 *   Fails closed on mismatch so a worker cannot request another Automation and
 *   inherit that author's private oauth_account feeds.
 */
export function resolveAutomationVisibilityUserId(
  ctx: ToolContext,
  requestedAutomationId: number
): string | null {
  if (ctx.sourceContext?.source !== AUTOMATION_RUN_SOURCE) {
    return ctx.userId;
  }

  const fromConversation = ctx.sourceContext.conversationId
    ? parseAutomationRunConversationId(ctx.sourceContext.conversationId)
    : null;
  const verifiedAutomationId =
    ctx.actingAutomationId != null
      ? Number(ctx.actingAutomationId)
      : (fromConversation?.automationId ?? null);

  if (
    verifiedAutomationId == null ||
    !Number.isSafeInteger(verifiedAutomationId) ||
    verifiedAutomationId !== Number(requestedAutomationId)
  ) {
    throw new ToolUserError(
      'An Automation run may only call knowledge.read for its own automation_id.',
      403
    );
  }

  return null;
}

/**
 * Stamp `metadata.pending_proposal_count` onto every `change_set` content item,
 * counting the pending child runs still open for its source run. The change_set
 * event is permanent, so its batch Approve/Reject buttons can't derive their
 * visibility from the event alone — a resolved window would keep showing live
 * buttons that error on click. One batched query keeps this off the per-item
 * hot path; items with no run are left untouched.
 */
async function stampPendingProposalCounts(
  sql: ReturnType<typeof getDb>,
  organizationId: string,
  items: ContentItem[]
): Promise<void> {
  const runIds = new Set<number>();
  for (const item of items) {
    if (item.semantic_type !== 'change_set') continue;
    const runId = item.run_id;
    if (typeof runId === 'number') runIds.add(runId);
  }
  if (runIds.size === 0) return;

  const rows = await sql<{ parent_run_id: number; pending: number }>`
    SELECT parent_run_id, COUNT(*)::int AS pending
    FROM runs
    WHERE organization_id = ${organizationId}
      AND run_type = 'internal'
      AND approval_status = 'pending'
      AND parent_run_id = ANY(${pgBigintArray([...runIds])}::bigint[])
    GROUP BY parent_run_id
  `;
  const pendingByRun = new Map<number, number>();
  for (const r of rows) pendingByRun.set(Number(r.parent_run_id), Number(r.pending));

  for (const item of items) {
    if (item.semantic_type !== 'change_set') continue;
    const metadata = (item.metadata ?? {}) as Record<string, unknown>;
    const runId = item.run_id;
    if (typeof runId !== 'number') continue;
    item.metadata = {
      ...metadata,
      pending_proposal_count: pendingByRun.get(runId) ?? 0,
    };
  }
}

// ============================================
// Main Function
// ============================================

export const getContent = withValidatedArgs('read_knowledge', GetContentSchema, getContentImpl);

async function getContentImpl(
  args: GetContentArgs,
  env: Env,
  ctx: ToolContext
): Promise<GetContentResult> {
  // SDK delegates (`client.knowledge.get`/`read`) skip `checkToolAccess`, so
  // re-enforce the mcp:read scope here — but only for MCP token callers
  // (oauth/pat). Session/anonymous/system callers carry no MCP scope dimension
  // (they're gated by member role + public-readability at the query level), which
  // mirrors how extractAuthContext assigns scopes: real scopes for oauth/pat, a
  // not-applicable sentinel otherwise.
  const isMcpTokenCaller = ctx.tokenType === 'oauth' || ctx.tokenType === 'pat';
  if (isMcpTokenCaller && !hasRequiredMcpScope('read', ctx.scopes)) {
    throw withAccessRemedy(
      new ToolUserError(await workspaceScopeDenialMessage(ctx, 'read_knowledge', 'read'), 403),
      scopeRemedy(ctx, 'read')
    );
  }

  // Workspace-identity audit events record member/invitation lifecycle
  // (titles, member names, invitation status). Exclude them for everyone
  // EXCEPT owners/admins and trusted in-process system contexts — the $member
  // read policy reserves that lifecycle data for owner/admin. An Automation
  // script reads it only when its creator is an owner/admin.
  const excludeWorkspaceAudit = !canReadWorkspaceIdentity(ctx);
  // A public workspace publishes its knowledge, not its operational trail
  // (operation cards, approvals, notifications), to readers outside it.
  const excludeOperationalTrail = isPublicReader(ctx);

  // Dual client: PG for auth, PG for data
  const pgSql = createDbClientFromEnv(env);
  const sql = getDb();
  const baseUrl = getPublicWebUrl(ctx.requestUrl, ctx.baseUrl);

  const argumentErrors = [...getListingOnlyErrors(args), ...getRelevanceSearchErrors(args)];
  if (argumentErrors.length > 0) {
    throw new ToolUserError(argumentErrors.join(' '), 400);
  }

  const pendingOnly = args.indexing_status === 'pending';
  if (pendingOnly) {
    validatePendingRead(args);
    await requireOrgReadAccess(pgSql, ctx);
  }

  const resourceFiltered = args.resource_kind !== undefined || args.resource_id !== undefined;
  const eventFiltered = resourceFiltered || args.event_category !== undefined;
  if ((args.resource_kind === undefined) !== (args.resource_id === undefined)) {
    throw new ToolUserError('resource_kind and resource_id must be supplied together.', 400);
  }
  if (eventFiltered && (args.record || args.automation_id || args.view)) {
    throw new ToolUserError('Event resource filters require a stored workspace Events read.', 400);
  }

  if (args.view === 'changes') {
    if (ctx.memberRole === null && !isInProcessSystemCall(ctx)) {
      throw new ToolUserError('Change reads require workspace membership.', 403);
    }
    await requireOrgReadAccess(pgSql, ctx);
    const visibilityUserId = resolveAutomationVisibilityUserId(ctx, args.automation_id ?? 0);
    const actingAutomationId = ctx.sourceContext?.source === AUTOMATION_RUN_SOURCE ? args.automation_id : ctx.actingAutomationId;
    if (actingAutomationId != null && actingAutomationId !== args.automation_id) {
      throw new ToolUserError('An Automation run may only read changes for its own automation_id.', 403);
    }
    const principal = await resolveAutomationConnectionVisibilityUserId({
      ...ctx, userId: visibilityUserId, actingAutomationId,
    }, sql);
    return readAutomationChanges(sql, args, env, { ...ctx, userId: visibilityUserId,
      automationReadPrincipalId: principal, actingAutomationId });
  }
  if (args.cursor) throw new ToolUserError('cursor requires view=changes.', 400);

  if (args.record_cursor && !args.record) {
    throw new ToolUserError('record_cursor requires record.', 400);
  }

  // Validate entity access if entity_id provided (auth query stays on PG)
  if (args.entity_id) {
    await requireReadAccess(pgSql, args.entity_id, ctx);
  }

  const hasMcpActivityId = args.mcp_activity_id !== undefined;
  if (hasMcpActivityId && !args.client_ids?.length) {
    throw new ToolUserError('mcp_activity_id requires client_ids.', 400);
  }
  if (hasMcpActivityId && args.automation_id) {
    throw new ToolUserError(
      'mcp_activity_id cannot be combined with automation_id.',
      400
    );
  }
  if (hasMcpActivityId && args.content_ids?.length) {
    throw new ToolUserError(
      'mcp_activity_id cannot be combined with content_ids.',
      400
    );
  }
  if ((args.content_ids?.length ?? 0) > MAX_EXACT_CONTENT_IDS) {
    throw new ToolUserError(
      `read_knowledge accepts at most ${MAX_EXACT_CONTENT_IDS} content_ids per request.`,
      422
    );
  }

  // Agent/automation: entity read policy (same envelope as manage_entity /
  // search_memory). Humans skip — role ACL is separate. Every content strategy
  // below applies these in SQL, so an event linked to a blocked record never
  // reaches a page, a count, a supersede chain, or a thread parent.
  let readRestrictions: EntityReadRestrictions = [];
  if (ctx.agentId || ctx.actingAutomationId) {
    const actor = await resolveActingPrincipal(getDb(), {
      organizationId: ctx.organizationId,
      userId: ctx.userId,
      agentId: ctx.agentId,
      sessionAutomationId: ctx.actingAutomationId ?? null,
    });
    if (actor.kind !== 'user') {
      const restrictions = await entityReadRestrictions(sql, ctx, actor);
      readRestrictions = restrictions;
      const assertReadable = async (records: Array<{ id: number | string }>) => {
        if ((await filterEntityReadRows(sql, records, restrictions)).length !== records.length) {
          throw new ToolUserError('Policy denies reading one or more requested entities for this principal.', 403);
        }
      };
      const requestedRecords: Array<{ id: number | string }> = [];
      const typeSlugs = new Set<string>();
      if (args.record) typeSlugs.add(args.record.type);
      if (args.entity_types?.length) {
        for (const t of args.entity_types) {
          if (typeof t === 'string' && t.trim()) typeSlugs.add(t.trim());
        }
      }
      if (args.entity_id) {
        const typeRows = await sql<{ id: number; entity_type: string }>`
          SELECT e.id, et.slug AS entity_type
          FROM entities e
          JOIN entity_types et ON et.id = e.entity_type_id
          WHERE e.id = ${args.entity_id}
            AND e.organization_id = ${ctx.organizationId}
          LIMIT 1
        `;
        requestedRecords.push(...typeRows);
        if (typeRows[0]?.entity_type) {
          typeSlugs.add(String(typeRows[0].entity_type));
        }
      }
      if (args.content_ids?.length) {
        const eventTypeRows = await sql<{ id: number | null; entity_type: string | null }>`
          SELECT DISTINCT e.id, et.slug AS entity_type
          FROM events ev
          LEFT JOIN LATERAL unnest(ev.entity_ids) linked(entity_id) ON TRUE
          LEFT JOIN entities e
            ON e.id = linked.entity_id
           AND e.deleted_at IS NULL
          LEFT JOIN entity_types et
            ON et.id = e.entity_type_id
           AND et.deleted_at IS NULL
          WHERE ev.id = ANY(${pgBigintArray(args.content_ids)}::bigint[])
            AND ev.organization_id = ${ctx.organizationId}
        `;
        requestedRecords.push(...eventTypeRows.flatMap(row => row.id === null ? [] : [{ id: row.id }]));
        for (const row of eventTypeRows) {
          // Unbound events use the workspace-wide $member policy envelope.
          typeSlugs.add(row.entity_type ? String(row.entity_type) : '$member');
        }
      }
      for (const slug of typeSlugs) {
        if (restrictions.some(rule => rule.entity_id === null &&
          (rule.entity_type_slug === null || rule.entity_type_slug === slug))) {
          throw new ToolUserError(
            `Policy denies reading entities of type '${slug}' for this principal.`,
            403,
          );
        }
      }
      await assertReadable(requestedRecords);
    }
  }

  if (args.record) {
    await requireOrgReadAccess(pgSql, ctx);
    return readRecordContent(args, ctx);
  }

  // Confirm the caller owns the activity after every caller-specific read
  // policy, then thread its scope through every SQL strategy. `undefined`
  // means no filter.
  const mcpActivity = hasMcpActivityId
    ? await resolveMcpActivityScope(
        sql,
        ctx.userId,
        args.client_ids as string[],
        args.mcp_activity_id as string
      )
    : undefined;

  // Stats are now opt-in: callers must explicitly pass `include_classification=summary`
  // (the Atlas events page used to set this unconditionally, which fired a heavy
  // `WITH matching_content` CTE on every first paint — including empty entities).
  const includeClassificationSummary = !!args.include_classification
    ?.split(',')
    .map((v) => v.trim())
    .includes('summary');

  const limit = args.limit || 50;
  const offset = args.offset || 0;

    // If automation_id is provided, use automation mode: fetch content for all sources and generate window_token
    if (args.automation_id) {
      // Automation mode executes the Automation's authored SQL sources (which may
      // include `events` reads). Callers with NO membership in this workspace
      // have no legitimate reason to run another Automation's source read —
      // deny them outright. Ordinary members may read, but must not receive
      // workspace-audit rows (handled inside automation mode).
      if (ctx.memberRole === null && !isInProcessSystemCall(ctx)) {
        throw new ToolUserError(
          'Automation read mode requires workspace membership.',
          403
        );
      }
      const runIdentity = ctx.sourceContext?.conversationId
        ? parseAutomationRunConversationId(ctx.sourceContext.conversationId)
        : null;
      const claimedWindow =
        runIdentity && runIdentity.automationId === args.automation_id
          ? await loadClaimedAutomationWindow(sql, runIdentity.runId, args.automation_id)
          : undefined;
      return await handleAutomationMode(args, env, sql, {
        organizationId: ctx.organizationId,
        // Interactive reads keep the caller's private-connection scope.
        // Signed Automation runs act for the durable Automation *author*, but only
        // when the verified run identity matches the requested automation_id —
        // otherwise a same-org worker could pass another Automation's id and
        // inherit that author's private feeds.
        userId: resolveAutomationVisibilityUserId(ctx, args.automation_id),
        agentId: ctx.agentId,
        actingAutomationId: ctx.actingAutomationId,
        sourceContext: ctx.sourceContext,
        tokenType: ctx.tokenType,
        abortSignal: ctx.abortSignal,
        excludeWorkspaceAudit,
        claimedWindow,
      });
    }

    const entityId = args.entity_id;
    const sinceDate = args.since ? parseDateAlias(args.since).date : null;
    const untilDate = args.until ? parseUntilDate(args.until) : null;

    // Run org-slug lookup and entity-info lookup in parallel — they're
    // independent and on a high-RTT DB the serial form pays the round-trip
    // twice. view_url builds from both, and we still want it populated for
    // LLM consumers reading `read_knowledge` over MCP.
    const [ownerSlug, entityInfoRaw] = await Promise.all([
      getOrganizationSlug(ctx.organizationId),
      entityId
        ? sql`
          SELECT
            e.id,
            et.slug AS entity_type,
            e.slug,
            e.parent_id,
            parent.slug as parent_slug,
            pet.slug as parent_entity_type,
            e.organization_id
          FROM entities e
          JOIN entity_types et ON et.id = e.entity_type_id
          LEFT JOIN entities parent ON e.parent_id = parent.id
          LEFT JOIN entity_types pet ON pet.id = parent.entity_type_id
          WHERE e.id = ${entityId}
        `
        : Promise.resolve([] as Array<Record<string, unknown>>),
    ]);

    let entityInfo: EntityInfo | null = null;
    if (entityId && entityInfoRaw.length > 0) {
      entityInfo = ownerSlug
        ? {
            ownerSlug,
            entityType: entityInfoRaw[0].entity_type as string,
            slug: entityInfoRaw[0].slug as string,
            parentType: (entityInfoRaw[0].parent_entity_type as string) ?? null,
            parentSlug: (entityInfoRaw[0].parent_slug as string) ?? null,
          }
        : null;
    }

    // Visibility scope is folded into the SQL WHERE clause of every list/count
    // path (chronological list, content_ids, include_superseded, score) via
    // `buildConnectionVisibilityClause`. The legacy two-step "find private
    // connections, then find visible connections" round-trip is gone; events
    // with `connection_id IS NULL` (system events) stay visible to authed and
    // unauthed callers alike.
    const visibilityScope = {
      organizationId: ctx.organizationId,
      userId: authzScopeFromToolContext(ctx).principal,
      personalMemoryPrincipal: authzScopeFromToolContext(ctx).personalMemoryPrincipal,
    };

    // Log incoming classification filters for debugging
    if (args.classification_filters) {
      logger.debug(
        { classification_filters: args.classification_filters },
        '[get_content] Received classification_filters'
      );
    }

    const classificationFilters = args.classification_filters
      ? Object.entries(args.classification_filters).flatMap(([slug, values]) =>
          values.map((value) => ({ classifier_slug: String(slug), value: String(value) }))
        )
      : undefined;

    const platformFilters = (args.platforms ?? []).map((p) => String(p).trim()).filter(Boolean);

    let effectiveConnectionIds = args.connection_ids ? [...args.connection_ids] : undefined;

    let didPlatformFilter = false;
    if (platformFilters.length > 0) {
      didPlatformFilter = true;
      const placeholders = platformFilters.map((_, index) => `$${index + 2}`).join(', ');
      // When entity_id is provided, filter connections by feeds targeting that entity.
      // Otherwise, filter by organization.
      const platformQuery = entityId
        ? `SELECT DISTINCT c.id
           FROM connections c
           JOIN feeds f ON f.connection_id = c.id
           WHERE $1 = ANY(f.entity_ids)
             AND c.connector_key IN (${placeholders})
             AND c.deleted_at IS NULL
             AND f.deleted_at IS NULL`
        : `SELECT c.id
           FROM connections c
           WHERE c.organization_id = $1
             AND c.connector_key IN (${placeholders})
             AND c.deleted_at IS NULL`;
      const platformRows = await sql.unsafe(platformQuery, [
        entityId ?? ctx.organizationId,
        ...platformFilters,
      ]);
      const platformConnectionIds = (platformRows as unknown as IdRow[])
        .map((row) => Number(row.id))
        .filter((id) => !Number.isNaN(id));

      if (effectiveConnectionIds && effectiveConnectionIds.length > 0) {
        const platformConnectionSet = new Set(platformConnectionIds);
        effectiveConnectionIds = effectiveConnectionIds.filter((id) =>
          platformConnectionSet.has(id)
        );
      } else {
        effectiveConnectionIds = platformConnectionIds;
      }
    }

    const effectivePlatform = platformFilters.length === 1 ? platformFilters[0] : undefined;
    const shouldReturnEmpty =
      didPlatformFilter && (!effectiveConnectionIds || effectiveConnectionIds.length === 0);

    // Determine query strategy:
    // 0. If content_ids provided -> simple direct query by IDs (bypasses other filters except entity_id)
    // 1. If search query provided -> searchContentByText (chronological feed when sort_by=date+desc)
    // 2. If no query + sort_by=score -> use getNormalizedScoreContent
    // 3. If no query + sort_by=date|created -> use searchContentByText's listing
    //    (date: occurrence time, created: stored time)
    let rawContent: ContentRow[];
    // Exact-id and include_superseded reads always count; automation mode
    // handles its totals separately.
    let total: number | null;
    // Listings and date-sorted searches count only on request: the exact
    // count reads every match, and `page.has_more` already answers "is there
    // more". A relevance search never counts; validation refused the flag.
    const includeTotal = args.include_total === true;
    // Distinct-lineage count from the content_ids branch (one requested id can
    // resolve to a whole supersede chain). Surfaced as `chain_total` so callers
    // can distinguish "how many rows" (`total`) from "how many things I asked
    // resolved to" (`chain_total`).
    let chainTotal: number | undefined;
    let partialRecall = false;
    let pageInfo: GetContentResult['page'] = {
      limit,
      offset,
      has_more: false,
    };

    if (shouldReturnEmpty) {
      const result: GetContentResult = {
        content: [],
        total: 0,
        page: {
          limit,
          offset,
          has_more: false,
        },
      };
      if (includeClassificationSummary) {
        result.classification_stats = {};
      }
      if (entityInfo) {
        result.view_url = buildContentUrl(
          entityInfo,
          {
            platform: effectivePlatform,
            since: args.since,
            until: args.until,
          },
          baseUrl
        );
      }
      return result;
    }

    if (args.include_superseded) {
      const validationErrors = getIncludeSupersededValidationErrors(args);
      if (validationErrors.length > 0) {
        throw new ToolUserError(
          `include_superseded is only supported for entity-scoped chronological listings: ${validationErrors.join('; ')}`,
          400,
          'VALIDATION'
        );
      }
    }

    // One flag, two consumers: it picks the fetch strategy here and gates
    // verbatim-request hydration below. Kept as a single binding so the read
    // bound can never drift from the branch it is supposed to describe.
    const isExactIdRead = Boolean(args.content_ids?.length);

    if (pendingOnly) {
      ({ rawContent, total, pageInfo } = await fetchPendingContent({
        args, sql, visibilityScope, excludeWorkspaceAudit, excludeOperationalTrail,
        restrictions: readRestrictions, limit, offset, signal: ctx.abortSignal,
      }));
    } else if (isExactIdRead) {
      ({ rawContent, total, chainTotal, pageInfo } = await fetchByContentIds({
        args,
        sql,
        organizationId: ctx.organizationId,
        visibilityScope,
        excludeWorkspaceAudit,
        excludeOperationalTrail,
        restrictions: readRestrictions,
        limit,
        offset,
        signal: ctx.abortSignal,
      }));
    } else if (args.include_superseded) {
      ({ rawContent, total, pageInfo } = await fetchIncludeSuperseded({
        args,
        sql,
        organizationId: ctx.organizationId,
        entityId,
        effectiveConnectionIds,
        effectivePlatform,
        sinceDate,
        untilDate,
        visibilityScope,
        mcpActivity,
        excludeWorkspaceAudit,
        excludeOperationalTrail,
        restrictions: readRestrictions,
        limit,
        offset,
        signal: ctx.abortSignal,
      }));
    } else if (!args.query && args.sort_by === 'score' && entityId) {
      logger.info('[get_content] Using sophisticated multi-signal score ranking');

      const filters: Parameters<typeof getNormalizedScoreContent>[3] = {
        ...(effectiveConnectionIds?.length && { connection_ids: effectiveConnectionIds }),
        ...(args.feed_ids?.length && { feed_ids: args.feed_ids }),
        ...(args.run_ids?.length && { run_ids: args.run_ids }),
        ...(args.agent_id && { agent_id: args.agent_id }),
        ...(args.client_ids?.length && { client_id: args.client_ids }),
        ...(mcpActivity && { mcp_activity: mcpActivity }),
        ...(effectivePlatform && { platform: effectivePlatform }),
        ...(sinceDate && { since: sinceDate }),
        ...(untilDate && { until: untilDate }),
        ...(args.engagement_min !== undefined && { engagement_min: args.engagement_min }),
        ...(args.engagement_max !== undefined && { engagement_max: args.engagement_max }),
        ...(args.run_id !== undefined && { run_id: args.run_id }),
        ...(args.analyzed_by_automation_id !== undefined && {
          analyzed_by_automation_id: args.analyzed_by_automation_id,
        }),
        ...(args.exclude_automation_id !== undefined && {
          exclude_automation_id: args.exclude_automation_id,
        }),
        ...(args.produced_by_automation_id !== undefined && {
          produced_by_automation_id: args.produced_by_automation_id,
        }),
        ...(classificationFilters?.length && { classification_filters: classificationFilters }),
        ...(args.classification_source && { classification_source: args.classification_source }),
        ...(args.semantic_type && { semantic_type: args.semantic_type }),
        ...(args.interaction_status && { interaction_status: args.interaction_status }),
        ...(args.event_category && { event_category: args.event_category }),
        ...(args.resource_kind && { resource_kind: args.resource_kind }),
        ...(args.resource_id && { resource_id: args.resource_id }),
        ...(excludeWorkspaceAudit && {
          exclude_workspace_audit: true,
        }),
        ...(excludeOperationalTrail && {
          exclude_operational_trail: true,
        }),
        visibility_scope: visibilityScope,
        read_restrictions: readRestrictions,
        signal: ctx.abortSignal,
      };

      if (includeTotal) {
        const [contentResult, countResult] = await Promise.all([
          getNormalizedScoreContent(entityId, limit, offset, filters),
          getNormalizedScoreContentCount(entityId, filters),
        ]);

        rawContent = contentResult;
        total = countResult;
        pageInfo = {
          limit,
          offset,
          has_more: offset + rawContent.length < total,
        };
      } else {
        // No count: overfetch one row (same total order) as the has_more sentinel.
        const probe = await getNormalizedScoreContent(entityId, limit + 1, offset, filters);
        rawContent = probe.slice(0, limit);
        total = null;
        pageInfo = { limit, offset, has_more: probe.length > limit };
      }
    } else {
      logger.info(`[get_content] ${args.query ? 'Search query provided' : 'Listing content'}`);

      // A workspace relevance search ranks a bounded candidate pool (the one
      // search_memory reads) instead of every match in the workspace, so its
      // cost does not grow with history. Every page of the read takes the same
      // pool, and every filter below applies inside it. Entity and agent
      // searches keep their exact ranking; none of them counts.
      const rankedFromPool =
        !!args.query &&
        (args.sort_by ?? 'score') === 'score' &&
        entityId == null &&
        !args.agent_id;
      const searchOptions = {
        entity_id: args.entity_id,
        organization_id: ctx.organizationId,
        connection_ids: effectiveConnectionIds,
        feed_ids: args.feed_ids,
        run_ids: args.run_ids,
        ...(args.agent_id && { agent_id: args.agent_id }),
        ...(args.client_ids?.length && { client_id: args.client_ids }),
        ...(mcpActivity && { mcp_activity: mcpActivity }),
        visibility_scope: visibilityScope,
        read_restrictions: readRestrictions,
        run_id: args.run_id,
        analyzed_by_automation_id: args.analyzed_by_automation_id,
        exclude_automation_id: args.exclude_automation_id,
        produced_by_automation_id: args.produced_by_automation_id,
        platform: effectivePlatform,
        since: args.since,
        until: args.until,
        engagement_min: args.engagement_min,
        engagement_max: args.engagement_max,
        min_similarity: args.min_similarity,
        include_classifications: true,
        classification_filters: classificationFilters,
        classification_source: args.classification_source,
        semantic_type: args.semantic_type,
        event_category: args.event_category,
        resource_kind: args.resource_kind,
        resource_id: args.resource_id,
        entity_types: args.entity_types,
        interaction_status: args.interaction_status,
        // Keep the default non-owner/admin feed focused on content. This is
        // a discovery filter, not an access boundary: explicit semantic_type
        // reads still include the operational trail.
        ...(!args.semantic_type && excludeWorkspaceAudit && {
          exclude_internal_ops: true,
        }),
        // Workspace-identity audit events carry member emails / invitation
        // details; anonymous public-workspace readers must never retrieve them.
        ...(excludeWorkspaceAudit && {
          exclude_workspace_audit: true,
        }),
        ...(excludeOperationalTrail && {
          exclude_operational_trail: true,
        }),
        limit,
        offset,
        // When a query is provided and no explicit sort_by, rank by combined_score
        // (text + vector). Defaulting to 'date' here quietly bypasses semantic ranking
        // and orders results newest-first, which is not what most semantic callers want.
        // Callers can still request chronological by passing sort_by='date' explicitly.
        sort_by: args.sort_by || (args.query ? 'score' : 'date'),
        sort_order: args.sort_order,
        ...(args.vector_weight !== undefined && { vector_weight: args.vector_weight }),
        before_occurred_at: args.before_occurred_at,
        before_id: args.before_id,
        after_occurred_at: args.after_occurred_at,
        after_id: args.after_id,
        ...(!includeTotal && { include_total: false }),
        ...(rankedFromPool && { approximate_candidate_search: true }),
        signal: ctx.abortSignal,
      };

      // The substring arm of a bounded search can be skipped under load. The
      // keyword and vector arms still rank what they found, so their rows are
      // returned with a hint. Only an empty answer is refused: it cannot tell
      // "no match" from "the arm that would have matched did not run".
      const incompleteSearch = () =>
        new ToolUserError(
          'Search retrieval was incomplete. Retry shortly.',
          503,
          'UPSTREAM_UNAVAILABLE'
        );
      // A token caller (an agent or the SDK) reads the hint and can retry the
      // page. The web feed pages by offset and shows no partial state, so a
      // session or anonymous read keeps the retryable failure: paging on from
      // a partial page would skip the rows the skipped arm later returns.
      const acceptsPartial = ctx.tokenType === 'oauth' || ctx.tokenType === 'pat';
      const read = async (query: string | null, options: typeof searchOptions) => {
        const pending = ctx.pendingKnowledgeSearches;
        if (!pending || !rankedFromPool) return searchContentByText(query, options, env);
        // All calls in a query_sdk script share one lifetime. Key the actual
        // search after authorization, including workspace, visibility, filters
        // and pagination. Never reuse a completed read, even on failure.
        const key = JSON.stringify([query, options]);
        const existing = pending.get(key);
        if (existing) return structuredClone(await existing);
        const request = searchContentByText(query, options, env);
        pending.set(key, request);
        try {
          return await request;
        } finally {
          pending.delete(key);
        }
      };
      const search = async (query: string | null, options = searchOptions) => {
        const result = await read(query, options);
        if (result.partial_recall) {
          if (!acceptsPartial) throw incompleteSearch();
          partialRecall = true;
        }
        return result;
      };

      // Primary single-query search. A capable agent already phrases its own
      // search query, so this is the path the vast majority of calls take.
      const result = await search(args.query ?? null);
      if (partialRecall && result.content.length === 0) throw incompleteSearch();
      rawContent = result.content;
      total = result.total;
      pageInfo = result.page;

      // Auto recall-rescue: if a score-sorted text query found NOTHING on the
      // first page, the raw phrasing was likely too conversational/underspecified
      // to match. Expand it into LLM-rewritten keyword variants and fuse their
      // hits. Fires ONLY on a total miss, so the common (found-something) path
      // pays no extra LLM call or round-trip. Stateless per-request
      // (multi-replica-safe); date feeds, cursor pages, and deep windows keep
      // single-query semantics. Replaces the old opt-in `rewrite_query` param:
      // callers no longer reason about it — it self-heals on a miss.
      const FALLBACK_FETCH_CAP = 400;
      const fallbackEligible =
        rawContent.length === 0 &&
        !!args.query &&
        (args.sort_by ?? 'score') === 'score' &&
        !args.before_occurred_at &&
        !args.after_occurred_at &&
        offset === 0 &&
        limit <= FALLBACK_FETCH_CAP;
      const variants = fallbackEligible
        ? await rewriteQueries(args.query as string, ctx.organizationId)
        : [];

      if (variants.length > 0 && args.query) {
        // Over-fetch per variant so fusion has a real candidate pool to re-rank
        // (a variant's best hit may sit past the caller's `limit` in its own
        // ranking), capped so a large caller limit can't fan out into tens of
        // thousands of rows. The raw query already returned nothing, so only the
        // variants are searched here.
        const fetchLimit = Math.min(Math.max(limit * 4, 40), FALLBACK_FETCH_CAP);
        const fusionOptions = { ...searchOptions, limit: fetchLimit, offset: 0 };

        // candidate pool: event id -> best (max-score) row seen across variants.
        const pool = new Map<number, { row: ContentRow; score: number }>();
        const fuseInto = (rows: ContentRow[]) => {
          for (const row of rows) {
            const score = row.combined_score ?? row.similarity ?? 0;
            const existing = pool.get(row.id);
            if (!existing || score > existing.score) {
              pool.set(row.id, { row, score });
            }
          }
        };

        // Sentinel: a variant whose fetch came back full may have more matches
        // beyond the cap, so the pool is a LOWER BOUND on the true fused total
        // and deep pages must not be reported as exhausted.
        let poolTruncated = false;
        for (const variant of variants) {
          const variantResult = await search(variant, fusionOptions);
          fuseInto(variantResult.content);
          poolTruncated ||= variantResult.content.length >= fetchLimit;
        }

        const ranked = [...pool.values()].sort((a, b) => b.score - a.score).map((c) => c.row);

        // The caller's limit pages out of the FUSED ranking (offset is 0 here).
        rawContent = ranked.slice(0, limit);
        // A relevance search reports no total, rewritten or not.
        total = null;
        if (partialRecall && ranked.length === 0) throw incompleteSearch();
        pageInfo = { limit, offset: 0, has_more: poolTruncated || ranked.length > limit };
      }
    }

    // Optionally fetch classification statistics (aggregated across ALL matching content, not just paginated results)
    let classificationStats: GetContentResult['classification_stats'] | undefined;
    if (includeClassificationSummary) {
      classificationStats = await fetchClassificationStats({
        args,
        sql,
        effectiveConnectionIds,
        effectivePlatform,
        sinceDate,
        untilDate,
        visibilityScope,
        mcpActivity,
        excludeWorkspaceAudit,
        excludeOperationalTrail,
        restrictions: readRestrictions,
        signal: ctx.abortSignal,
      });
    }

    // Map to the canonical content item shape used across the app.
    const contentItems: ReadKnowledgeItem[] = await buildContentItems({
      sql,
      rawContent,
      organizationId: ctx.organizationId,
      ownerSlug,
      baseUrl,
      includePrivateAttribution: ctx.memberRole != null,
      readRestrictions,
      excludeOperationalTrail,
      ...(pendingOnly && { indexingStatus: 'pending' }),
    });
    refreshEventArtifactDownloadUrls({
      items: contentItems,
      organizationId: ctx.organizationId,
      publicGatewayUrl: resolvePublicGatewayUrl(),
      artifactStore:
        getLobuCoreServices()?.getArtifactStore() ?? new ArtifactStore(),
    });
    // Verbatim requests are served ONLY on an explicit `content_ids` read. A
    // list or search page is an ambient read — inlining every retained request
    // there would spray each caller's exact SQL/script across pages nobody
    // asked for it on, and would grow with the page size rather than with the
    // caller's intent.
    await hydrateToolInvocationRequests({
      sql,
      items: contentItems,
      userId: ctx.userId,
      restoreRequests: isExactIdRead,
    });

    // Stamp a LIVE pending-proposal count onto every change_set card. The
    // change_set event is permanent (it records what the run did), so its
    // batch Approve/Reject buttons must key off the CURRENT run state — not the
    // event itself — or they linger after every proposal is resolved and a
    // second click hits an already-decided run ("Run not found or not pending").
    // Skill approval events carry digested bodies; a reader allowed to see
    // skill bodies gets the full proposal back from its run.
    await revealSkillApprovalProposals(sql, ctx, contentItems);
    await stampPendingProposalCounts(sql, ctx.organizationId, contentItems);

    // A partial page never claims to be the last one: the skipped arm may hold
    // further matches. The hint tells the caller to retry this page first.
    if (partialRecall) pageInfo = { ...pageInfo, has_more: true };

    const result: GetContentResult = {
      content: contentItems,
      total,
      page: pageInfo,
    };

    if (chainTotal !== undefined) {
      result.chain_total = chainTotal;
    }

    if (classificationStats) {
      result.classification_stats = classificationStats;
    }

    // Add view URL when an entity is in scope. Consumed by LLM agents over MCP.
    if (entityInfo) {
      result.view_url = buildContentUrl(
        entityInfo,
        {
          platform: effectivePlatform,
          since: args.since,
          until: args.until,
        },
        baseUrl
      );
    }

    // Entity summary: when searching org-wide (query provided, no entity_id/automation_id)
    if (args.query && !args.entity_id && !args.automation_id && contentItems.length > 0) {
      const entityCountMap = new Map<number, number>();
      for (const item of contentItems) {
        for (const eid of item.entity_ids) {
          entityCountMap.set(eid, (entityCountMap.get(eid) || 0) + 1);
        }
      }

      if (entityCountMap.size > 1) {
        const uniqueEntityIds = Array.from(entityCountMap.keys());
        const idList = `{${uniqueEntityIds.join(',')}}`;
        const entityRows = await sql`
          SELECT e.id, e.name, et.slug AS entity_type
          FROM entities e
          JOIN entity_types et ON et.id = e.entity_type_id
          WHERE e.id = ANY(${idList}::int[])
        `;

        const entitySummary = entityRows
          .map((row: any) => ({
            entity_id: Number(row.id),
            name: row.name as string,
            entity_type: row.entity_type as string,
            result_count: entityCountMap.get(Number(row.id)) || 0,
          }))
          .sort((a, b) => b.result_count - a.result_count)
          .slice(0, 20);

        result.entity_summary = entitySummary;
      }
    }

    // Hints for the client
    const hints: string[] = [];
    if (total == null) {
      if (pageInfo.has_more) hints.push('More results available.');
    } else if (offset + contentItems.length < total) {
      hints.push(`${total - (offset + contentItems.length)} more results available.`);
    }
    if (partialRecall) {
      // The skipped substring scan is capped per statement, so a shorter
      // window is what lets it finish when a plain retry stays partial.
      hints.push(
        'Search was partial: some matches may be missing. Retry this page before reading the next one; if it stays partial, narrow the time window with since/until or read the range in smaller intervals.'
      );
    }
    if (result.entity_summary) {
      hints.push(`Results span ${result.entity_summary.length} entities. Use entity_id to focus.`);
    }
    if (hints.length > 0) result.hints = hints;

    const eventIds = interactiveEventIds(contentItems);
    if (eventIds.length > 0 && canIssueTemplateActionCapability(ctx)) {
      const issued = issueTemplateActionCapabilityWindow(eventIds, ctx);
      if (!issued) {
        result.hints = [
          ...(result.hints ?? []),
          'Interactive actions could not be enabled for this page: this host\'s session identifiers leave no room for the capability token.',
        ];
        return result;
      }
      if (issued.sourceEventIds.length < eventIds.length) {
        result.hints = [
          ...(result.hints ?? []),
          `Interactive actions are enabled for the first ${issued.sourceEventIds.length} interactive results. Paginate or narrow the result set to act on later items.`,
        ];
      }
      return attachMcpResultMeta(result, {
        [TEMPLATE_ACTION_CAPABILITY_META_KEY]: issued.token,
      });
    }
    return result;
}

/**
 * A source-backed record's events, read live. The record has no stored row,
 * so only connector/connection/feed selection applies alongside pagination.
 */
async function readRecordContent(args: GetContentArgs, ctx: ToolContext): Promise<GetContentResult> {
  const { record, record_cursor, limit, platforms, connection_ids, feed_ids, ...rest } = args;
  // Schema defaults arrive filled in; anything else the caller set is a filter
  // this read cannot honor, and is refused rather than silently ignored.
  const extra = Object.entries(rest).filter(([key, value]) => {
    const schema = GetContentSchema.properties[key as keyof typeof GetContentSchema.properties];
    return value !== undefined && (!schema || !('default' in schema) || value !== schema.default);
  });
  if (extra.length > 0) {
    throw new ToolUserError(`record cannot be combined with ${extra.map(([key]) => key).join(', ')}.`, 400);
  }
  const pageLimit = Math.max(1, Math.min(100, Math.trunc(limit ?? 50)));
  const result = await readSourceRecordActivity(sourceReadScopeFromToolContext(ctx), record!, {
    limit: pageLimit,
    cursor: record_cursor,
    platforms,
    connection_ids,
    feed_ids,
    signal: ctx.abortSignal,
    automationId: ctx.actingAutomationId,
  });
  return {
    // Live rows are never stored, so the embed backfill never indexes them.
    content: result.events.map((event) => ({
      ...event,
      indexing_status: 'not_applicable' as const,
      searchable: false,
    })),
    total: result.events.length,
    page: { limit: pageLimit, offset: 0, has_more: Boolean(result.next_cursor) },
    ...(result.next_cursor ? { record_cursor: result.next_cursor } : {}),
    ...(result.failures.length ? { record_failures: result.failures } : {}),
  };
}
