import { type EntityReadRestrictions, eventReadPolicySql, entityReadPolicySql, entityReadRestrictions, filterEntityReadRows } from "../authz/entity-read-policy";
/**
 * Tool: search_memory
 *
 * Search existing entities and saved memory in the database.
 * Searches all entity types when entity_type not specified.
 * For new entities, write a TS script for `run_sdk` that calls
 * `client.entities.create(...)` then `client.connections.create(...)`.
 */

import { EntityIdentitySchema, type EntityIdentity } from '@lobu/core/contracts/tools/manage-entity';
import { attachEntityIdentities, identityRootIdSql } from '../utils/entity-identity';
import { buildConnectionVisibilityClause } from '../utils/content-search/visibility';
import { FederatedPhrase } from '../utils/content-search/search-path';
import { type Static, Type } from '@sinclair/typebox';
import {
  hasRequiredMcpScope,
  resolveSdkMaxAccessLevel,
  type ToolAccessLevel,
} from '../auth/tool-access';
import {
  type GrantedMemberWorkspace,
  findUngrantedMemberWorkspace,
  formatUngrantedMemberMessage,
  listLiveGrantedMemberWorkspaces,
  resolveGrantedWorkspaceTarget,
} from '../auth/oauth/workspace-grants';
import { canReadWorkspaceIdentity, isInProcessSystemCall, isPublicReader, memberReadRole } from './access-control';
import { AUDIT_SEMANTIC_TYPE, MEMBER_ENTITY_TYPE_SLUG } from './constants';
import { canSeeMemberEmail, canSeeMemberList, redactMemberEmail, resolveMemberSchemaFieldsFromSchema } from '../utils/member-entity-type';
import { type EventReadScope, eventReadScopeFromToolContext, eventReadSql, eventReadSqlLiteral } from '../authz/event-read-scope';
import { type AuthzScope, authzScopeFromToolContext } from '../authz/scope';
import { compileConnectionRowVisibility } from '../authz/connection-visibility';
import { hasNoVisibleConnections } from '../utils/connections';
import { type DbClient, getDb, pgBigintArray, pgTextArray } from '../db/client';
import type { EntityResolutionRule } from '@lobu/core/contracts/tools/manage-entity-schema';
import { assessIdentityGroups, normalizedResolutionRuleKeys, readEntityResolutionRules, type ResolutionIdentity } from '../entity-resolution/policy';
import { loadLiveEntityIdentities } from '../entity-resolution/identities';
import { relationshipWorkspaces, type RelationshipPeers } from '../authz/relationship-read-policy';
import type { ResolvedEntityReference } from '../utils/entity-reference';
import type { Env } from '../index';
import type { ContentItem } from '@lobu/connector-sdk';
import {
  connectionLinkedEntityIdsSql,
  connectionLinkedToBusinessEntitySql,
} from '../authz/channel-about';
import { entityLinkMatchSql, searchContentByText } from '../utils/content-search';
import { wordSpellings } from '../utils/content-search/fts';
import {
  INTERNAL_OPS_EXCLUSION_SQL,
  operationalTrailExclusionSql,
  RECALL_BOOKKEEPING_EXCLUSION_SQL,
} from '../utils/content-search/sql-fragments';
import { boundedQuery, boundedRead, cancellable, readBoundsUntil } from '../utils/bounded-read';
import { toNumberOrUndefined } from '../utils/content-search/types';
import { CONTENT_RECALL_SNIPPET_CHARS } from '../utils/content-read-bounds';
import { resolveBoundChannelRows, stripPlatformPrefix } from '../gateway/channels/bound-channels';
import { filterChannelsForRequester } from '../authz/channel-visibility';
import { redactConnectionRows } from '../utils/connection-config-redaction';
import { toVectorLiteral } from '../utils/entity-management';
import { embeddableEventSql, generateQueryEmbedding, getConfiguredEmbeddingModel, needsEmbeddingSql } from '../utils/embeddings';
import { ToolUserError, toolErrorHttpStatus } from '../utils/errors';
import { raceAbort } from '../utils/race-abort';
import logger from '../utils/logger';
import { expandSearchQueries } from '../utils/query-expansion';
import { buildEntityUrl, getPublicWebUrl } from '../utils/url-builder';
import { getWorkspaceProvider } from '../workspace';
import { CrossOrgAccessDenied, requireWorkspaceContext, scopeRemedy, workspaceScopeDenialMessage } from './access-control';
import { withAccessRemedy } from './access-fix';
import { recordWorkspaceActivity } from '../sandbox/workspace-activity';
import { resolveCrossOrgToolContext } from '../sandbox/client-sdk';
import { enforceInboundPreToolGuardrails } from './inbound-guardrails';
import { getContent } from './get_content';
import type { AccountToolContext, ToolContext } from './registry';
import { markAcceptedInternalFields, withValidatedArgs } from './validate-args';
import { describeError, errorReportLogFields, getErrorMessage } from '@lobu/core';
import {
  PUBLIC_SEARCH_SCHEMA_INTERNAL_FIELDS,
  type SearchArgs,
  SearchSchema,
} from '@lobu/core/contracts/tools/search-memory';

// ============================================
// Typebox Schema
// ============================================
//
// `SearchSchema` lives in `@lobu/core/contracts/tools/search-memory` so the
// connector SDK can derive its published input type from the SAME declaration
// this handler enforces. Re-exported below because `registry.ts` imports it
// from this module.
//
// Inside the server, always import these from here rather than reaching for
// the core contract directly: the `markAcceptedInternalFields` stamp runs on
// THIS module's load, so a caller that bypasses it can validate against a
// schema that has not been stamped yet.

// Keeps `query_embedding` / `agent_id` VALID for the argument validator while
// omitting them from its "valid arguments are: …" error text — otherwise a
// mistyped arg teaches an agent that they exist. Which fields those are is
// contract data and lives with the schema; stamping them on is the
// validator's job and stays here.
markAcceptedInternalFields(SearchSchema, PUBLIC_SEARCH_SCHEMA_INTERNAL_FIELDS);

export {
  PublicSearchSchema,
  type PublicSearchArgs,
  SearchSchema,
} from '@lobu/core/contracts/tools/search-memory';

function resolveEntityLimit(args: SearchArgs): number {
  const defaultLimit = args.query_embedding?.length ? 20 : (args.fuzzy ?? true) ? 5 : 1;
  return Math.min(args.limit ?? defaultLimit, 100);
}

// ============================================
// Type Definitions
// ============================================

// Unified entity with all fields (nulls where not applicable)
export const EntitySchema = Type.Object({
  identity: Type.Optional(EntityIdentitySchema),
  id: Type.Integer(),
  type: Type.String(),
  name: Type.String(),
  slug: Type.String(),
  metadata: Type.Record(Type.String(), Type.Unknown()),
  parent_id: Type.Union([Type.Integer(), Type.Null()]),
  parent_name: Type.Union([Type.String(), Type.Null()]),
  parent_slug: Type.Union([Type.String(), Type.Null()]),
  parent_entity_type: Type.Union([Type.String(), Type.Null()]),
  organization_slug: Type.Union([Type.String(), Type.Null()]),
  workspace_slug: Type.Union([Type.String(), Type.Null()]),
  stats: Type.Object({
    content_count: Type.Integer(),
    connection_count: Type.Integer(),
    active_connection_count: Type.Integer(),
    children_count: Type.Integer(), // child count for root entities
    automation_count: Type.Integer(),
  }),
  match_score: Type.Number(),
  match_reason: Type.String(),
});
export type Entity = Static<typeof EntitySchema>;

const ConnectionInfoSchema = Type.Object({
  connection_id: Type.Integer(),
  connector_key: Type.String(),
  display_name: Type.Union([Type.String(), Type.Null()]),
  status: Type.String(),
  config: Type.Record(Type.String(), Type.Unknown()),
  entity_names: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  created_at: Type.String(),
  updated_at: Type.Union([Type.String(), Type.Null()]),
  content_count: Type.Integer(),
  entity_id: Type.Integer(),
  workspace_slug: Type.String(),
});
type ConnectionInfo = Static<typeof ConnectionInfoSchema>;

interface EntityQueryRow {
  identity?: EntityIdentity;
  id: number;
  organization_id: string;
  name: string;
  entity_type: string;
  slug: string;
  metadata: Record<string, unknown> | null;
  parent_id: number | null;
  parent_name: string | null;
  parent_slug: string | null;
  parent_entity_type: string | null;
  content_count: number;
  connection_count: number;
  active_connection_count: number;
  children_count: number;
  automation_count: number;
  match_score?: number;
  match_reason?: string;
  organization_slug?: string | null;
  vector_similarity?: number;
}

interface ChildEntityRow {
  id: number;
  name: string;
  entity_type: string;
  content_count: number;
}

const ContentSnippetSchema = Type.Object({
  id: Type.Integer(),
  title: Type.Union([Type.String(), Type.Null()]),
  text_content: Type.String(),
  author_name: Type.Union([Type.String(), Type.Null()]),
  source_url: Type.Union([Type.String(), Type.Null()]),
  platform: Type.String(),
  occurred_at: Type.Union([Type.String(), Type.Null()]),
  similarity: Type.Optional(Type.Number()),
  match_score: Type.Number({
    description:
      'Content ranking score, highest first: 0.7 x text relevance + 0.3 x vector similarity (text relevance alone when the query has no embedding). May be negative. Exact ID matches score 1; unranked listings score 0.',
  }),
  entity_ids: Type.Array(Type.Integer()),
  workspace_slug: Type.String(),
  /** Every granted workspace through which this stable event was visible. */
  workspace_slugs: Type.Array(Type.String()),
});
type ContentSnippet = Static<typeof ContentSnippetSchema>;

// A keyword/recency hit from the chat transcript (`channel_messages`). Distinct
// from ContentSnippet on purpose: these are NOT `events`, so their stable
// `message_id` is labeled explicitly (never pass it to get_content) and they
// carry no embedding similarity. They let search_memory surface past channel
// conversation without a separate get_channel_history tool.
const ConversationSnippetSchema = Type.Object({
  message_id: Type.Integer(),
  platform: Type.String(),
  channel_id: Type.String(),
  thread_id: Type.Union([Type.String(), Type.Null()]),
  author_name: Type.Union([Type.String(), Type.Null()]),
  /** The sender's resolved person/$member entity id (store-only attribution),
   * or null when unattributed (bot post / no team / unresolved). */
  author_entity_id: Type.Union([Type.Integer(), Type.Null()]),
  text: Type.String(),
  occurred_at: Type.Union([Type.String(), Type.Null()]),
  workspace_slug: Type.String(),
});
type ConversationSnippet = Static<typeof ConversationSnippetSchema>;

const SourceFeedCoverageSchema = Type.Object({
  feed_id: Type.Integer(),
  feed_key: Type.String(),
  connection_slug: Type.String(),
  connector_key: Type.String(),
  display_name: Type.Union([Type.String(), Type.Null()]),
  status: Type.Literal('not_queried'),
  workspace_slug: Type.String(),
});

/**
 * A live, source-backed entity type (`backing: { connection, sql }`) this
 * search deliberately did not query. Its records exist only in the connected
 * source, so local recall can never match them; the entry tells the client how
 * to look one up instead.
 */
const SourceEntityTypeCoverageSchema = Type.Object({
  workspace_slug: Type.String(),
  entity_type: Type.String(),
  display_name: Type.String(),
  status: Type.Literal('not_queried'),
  method: Type.Literal('entities.list'),
  name_search: Type.Union([
    Type.Literal('literal_ci_substring'),
    Type.Literal('unsupported'),
    Type.Literal('unknown'),
  ]),
});
type SourceEntityTypeCoverage = Static<typeof SourceEntityTypeCoverageSchema>;

const SourceEntityDiscoverySchema = Type.Union([
  Type.Literal('complete'),
  Type.Literal('partial'),
  Type.Literal('unavailable'),
]);
type SourceEntityDiscovery = Static<typeof SourceEntityDiscoverySchema>;

/** Present together whenever source entity-type discovery ran. */
const sourceEntityCoverageFields = {
  source_entity_types: Type.Optional(Type.Array(SourceEntityTypeCoverageSchema)),
  source_entity_discovery: Type.Optional(SourceEntityDiscoverySchema),
  more_source_entity_types: Type.Optional(Type.Boolean()),
};

const semanticPendingFields = {
  semantic_pending: Type.Optional(Type.Integer({
    minimum: 0,
    description: 'Readable events awaiting the configured semantic index, within the recall scope. Omitted while the backlog is being reconciled or the bounded count is unavailable.',
  })),
  semantic_pending_capped: Type.Optional(Type.Boolean({
    description: 'The pending count is a lower bound when true.',
  })),
};

const WorkspaceCoverageSchema = Type.Object({
  workspace_slug: Type.String(),
  status: Type.Union([
    Type.Literal('complete'),
    Type.Literal('partial'),
    Type.Literal('unavailable'),
  ]),
  reason: Type.Optional(Type.Literal('query_embedding_unavailable')),
  local_sources: Type.Array(
    Type.Union([Type.Literal('events'), Type.Literal('channel_messages')])
  ),
  source_queried: Type.Literal(false),
  source_feed_discovery: Type.Union([Type.Literal('complete'), Type.Literal('unavailable')]),
  source_feeds: Type.Array(SourceFeedCoverageSchema),
  more_source_feeds: Type.Boolean(),
  ...sourceEntityCoverageFields,
  ...semanticPendingFields,
  hits_found: Type.Optional(Type.Integer({
    minimum: 0,
    description: 'Number of result items this workspace search produced across entity matches, content and conversation messages.',
  })),
  hits_returned: Type.Optional(Type.Integer({
    minimum: 0,
    description: 'Number of items in the merged response that came from this workspace; an item merged from several workspaces counts for each.',
  })),
});
type WorkspaceCoverage = Static<typeof WorkspaceCoverageSchema>;

const SearchCoverageSchema = Type.Object({
  scope: Type.Union([
    Type.Literal('current_workspace'),
    Type.Literal('selected_workspace'),
    Type.Literal('all_granted'),
  ]),
  status: Type.Union([Type.Literal('complete'), Type.Literal('partial')]),
  /**
   * Why recall is partial when the cause is not visible in the other fields:
   * `query_embedding_unavailable` means no query embedding could be generated,
   * so content was ranked on text alone and carries no `similarity`.
   */
  reason: Type.Optional(Type.Literal('query_embedding_unavailable')),
  workspace_slug: Type.Optional(Type.String()),
  local_sources: Type.Array(
    Type.Union([Type.Literal('events'), Type.Literal('channel_messages')])
  ),
  source_queried: Type.Literal(false),
  source_feed_discovery: Type.Union([Type.Literal('complete'), Type.Literal('unavailable')]),
  source_feeds: Type.Array(SourceFeedCoverageSchema),
  more_source_feeds: Type.Boolean(),
  ...sourceEntityCoverageFields,
  ...semanticPendingFields,
  workspaces: Type.Optional(Type.Array(WorkspaceCoverageSchema)),
});
type SearchCoverage = Static<typeof SearchCoverageSchema>;

/**
 * Result of `search_memory`. TypeBox-first and the SINGLE source of truth:
 * `UnifiedSearchResult` is `Static<>`-derived from this schema, which is also
 * the tool's `outputSchema`. Every nested type (Entity, ConnectionInfo,
 * ContentSnippet, ConversationSnippet) is itself
 * schema-derived, so there is no hand-written interface that can drift.
 */
export const UnifiedSearchResultSchema = Type.Object({
  title: Type.Optional(
    Type.String({
      description: "The caller-supplied human-friendly heading for this result, echoed back for the UI.",
      maxLength: 200,
    })
  ),
  entity_type: Type.Union([Type.String(), Type.Null()]),
  entity: Type.Union([EntitySchema, Type.Null()]),
  matches: Type.Array(EntitySchema),
  connections: Type.Optional(Type.Array(ConnectionInfoSchema)),
  children: Type.Optional(
    Type.Array(
      Type.Object({
        id: Type.Integer(),
        name: Type.String(),
        type: Type.String(),
        content_count: Type.Integer(),
        parent_entity_id: Type.Integer(),
        workspace_slug: Type.String(),
      })
    )
  ),
  content: Type.Optional(Type.Array(ContentSnippetSchema)),
  /** Past chat-channel messages matching the query, scoped to the agent's own
   * bound channels. Replaces the get_channel_history tool — read past convos
   * through the same search call. */
  conversation_messages: Type.Optional(Type.Array(ConversationSnippetSchema)),
  /** Honest search boundary: local stores searched and visible source feeds that
   * were deliberately not queried. Use `feeds.readMany` for source access. */
  coverage: Type.Optional(SearchCoverageSchema),
  discovery_status: Type.Optional(
    Type.Union([Type.Literal('not_found'), Type.Literal('complete'), Type.Literal('discovering')])
  ),
  suggestion: Type.Optional(Type.String()),
  view_url: Type.Optional(Type.String()),
  metadata: Type.Object({
    total_matches: Type.Integer(),
    page_size: Type.Integer(),
  }),
});
export type UnifiedSearchResult = Static<typeof UnifiedSearchResultSchema>;

// ============================================
// Result Helpers
// ============================================

function emptyResult(overrides: Partial<UnifiedSearchResult> = {}): UnifiedSearchResult {
  return {
    entity_type: null,
    entity: null,
    matches: [],
    discovery_status: 'not_found',
    metadata: { total_matches: 0, page_size: 0 },
    ...overrides,
  };
}

function hasSearchHits(result: UnifiedSearchResult): boolean {
  return Boolean(
    result.entity ||
      result.matches.length ||
      result.content?.length ||
      result.conversation_messages?.length
  );
}

const QUERY_EMBEDDING_UNAVAILABLE_SUGGESTION =
  'Search returned partial results ranked on text only: the query embedding was unavailable, so semantic matches may be missing. Retry the search.';

const PARTIAL_RECALL_SUGGESTION =
  'Search returned partial results. Some memory or entity matches may be missing. Retry the search.';

// Deliberately generic: every tenant-specific value (workspace, type slug)
// reaches the client only through the structured coverage entries, never
// interpolated into instructions. The client model extracts the record name;
// the server never guesses one out of the question.
const SOURCE_ENTITY_HANDOFF =
  'Live source-backed records were not searched: `coverage.source_entity_types` lists the live entity types this search left unqueried. ' +
  "For a named record, call `client.entities.list({ entity_type, search: <the record's name, not the whole question>, limit: 5 })` through `query_sdk` in the entry's workspace (`client.org(workspace_slug)` when it is not the current one), then verify the candidates. " +
  "When the entry's `name_search` is `unsupported`, the source cannot filter by name: page through `entities.list({ entity_type })` instead. " +
  'Local matches or an empty local result do not show what the live source contains.';

const MORE_SOURCE_ENTITY_TYPES_HANDOFF =
  'More live entity types exist than are listed (`coverage.more_source_entity_types`); list them with `client.entitySchema.listTypes()`.';

/** The type list describes live sources left unqueried. Its display cap
 * never changes whether the local search completed. */
function withSourceEntityHandoff<T extends UnifiedSearchResult>(result: T): T {
  const coverage = result.coverage;
  if (!coverage?.source_entity_types?.length) return result;
  if (coverage.more_source_entity_types && coverage.status === 'complete' && !hasSearchHits(result)) {
    // Don't suggest creating a record that may exist in an unlisted live source.
    result.discovery_status = 'discovering';
    result.suggestion = undefined;
  }
  result.suggestion = [
    result.suggestion,
    SOURCE_ENTITY_HANDOFF,
    coverage.more_source_entity_types ? MORE_SOURCE_ENTITY_TYPES_HANDOFF : undefined,
  ]
    .filter(Boolean)
    .join('\n\n');
  return result;
}

function withRecall<T extends UnifiedSearchResult>(
  result: T,
  recall: Partial<UnifiedSearchResult>
): T {
  Object.assign(result, recall);
  if (recall.coverage?.status === 'partial') {
    result.suggestion =
      recall.coverage.reason === 'query_embedding_unavailable'
        ? QUERY_EMBEDDING_UNAVAILABLE_SUGGESTION
        : PARTIAL_RECALL_SUGGESTION;
    if (!hasSearchHits(result)) result.discovery_status = 'discovering';
  }
  return result;
}

interface WorkspaceSearchExecution {
  workspaceSlug: string;
  federatedPhrase?: FederatedPhrase;
  recallQueryEmbedding?: number[];
  /** The federation layer already attempted embedding generation once. */
  preventShardEmbeddingGeneration?: boolean;
  /** That attempt failed, so every shard recalls on text alone. */
  queryEmbeddingUnavailable?: boolean;
  /** Public-catalog entity resolved once and read in full on the first shard. */
  preResolvedEntity?: ResolvedEntity;
  /** Entity authorization shared with content-only shards. */
  authorizedEntityId?: number;
  coverageScope?: SearchCoverage['scope'];
}

function applyCoverageScope(
  result: UnifiedSearchResult,
  execution: WorkspaceSearchExecution
): UnifiedSearchResult {
  if (result.coverage) {
    result.coverage.scope = execution.coverageScope ?? 'current_workspace';
  }
  // Federated searches apply the list cap once across all workspaces.
  return execution.coverageScope === 'all_granted' ? result : withSourceEntityHandoff(result);
}

/**
 * One search has one deadline, which every store and every workspace it reads
 * shares. It stays below the 8 seconds a pre-turn recall waits
 * (`MEMORY_TOOL_TIMEOUT_MS` in @lobu/plugin-memory), so a slow store costs the
 * caller that store's matches and never the whole answer.
 */
const SEARCH_DEADLINE_MS = 7_000;
/** Time to assemble what the stores returned by the deadline. */
const SEARCH_ANSWER_GRACE_MS = 500;

/** An entity's connections and children stop this much sooner, so its match still makes the deadline. */
const ENTITY_DETAILS_MARGIN_MS = 250;

/** How long one search may keep reading: until its caller leaves or its deadline passes. */
type SearchLifetime = Pick<ToolContext, 'abortSignal' | 'deadlineAt'>;

function searchReadBounds(ctx: SearchLifetime) {
  return readBoundsUntil(ctx.deadlineAt ?? Date.now() + SEARCH_DEADLINE_MS, ctx.abortSignal);
}

function searchTimedOut(): ToolUserError {
  const code = 'UPSTREAM_TIMEOUT';
  return new ToolUserError(
    'The search ran out of time before it could answer. Retry shortly.',
    toolErrorHttpStatus(code),
    code
  );
}

const FEDERATED_SEARCH_CONCURRENCY = 4;
const MAX_CHILDREN = 20;
// Correlated per-entity content counts saturate here: the probe stops the
// scan after this many rows instead of walking the entity's full history.
// Stats above the cap read as the cap (saturating, not exact).
const CONTENT_COUNT_PROBE_LIMIT = 1001;

function workspaceUnavailable(): ToolUserError {
  // Deliberately identical for unknown, ungranted, and no-longer-member
  // targets. Do not turn the optional workspace selector into an org oracle.
  return new ToolUserError('Workspace is not available for this connection.', 403);
}

async function currentWorkspaceSlug(organizationId: string): Promise<string | null> {
  return getWorkspaceProvider().getOrgSlug(organizationId);
}

async function resolveSingleWorkspace(
  args: SearchArgs,
  ctx: ToolContext
): Promise<{ workspaceSlug: string; scope: SearchCoverage['scope'] }> {
  const workspaceSlug = await currentWorkspaceSlug(ctx.organizationId);
  if (!workspaceSlug) throw workspaceUnavailable();
  const requested = args.workspace?.trim();
  if (requested && requested !== workspaceSlug && requested !== ctx.organizationId) {
    throw workspaceUnavailable();
  }
  return {
    workspaceSlug,
    scope: requested ? 'selected_workspace' : 'current_workspace',
  };
}

async function resolveFederatedTargets(
  args: SearchArgs,
  ctx: AccountToolContext
): Promise<GrantedMemberWorkspace[]> {
  if (!ctx.userId) return [];
  const grantedOrganizationIds = ctx.grantedOrganizationIds ?? [];
  if (args.workspace?.trim()) {
    const target = await resolveGrantedWorkspaceTarget({
      userId: ctx.userId,
      grantedOrganizationIds,
      slugOrId: args.workspace,
    });
    if (!target) {
      // Member-but-ungranted gets a re-consent hint (visible only to members);
      // agent-bound sessions and non-members keep the indistinguishable answer.
      if (!ctx.agentId && ctx.actingAutomationId == null) {
        const ungranted = await findUngrantedMemberWorkspace({
          userId: ctx.userId,
          slugOrId: args.workspace,
        });
        if (ungranted) {
          throw withAccessRemedy(new ToolUserError(formatUngrantedMemberMessage(ungranted.slug), 403), {
            kind: 'grant_workspace',
            workspace: ungranted.slug,
          });
        }
      }
      throw workspaceUnavailable();
    }
    return [target];
  }
  return listLiveGrantedMemberWorkspaces({
    userId: ctx.userId,
    grantedOrganizationIds,
  });
}

async function sharedRecallEmbedding(
  args: SearchArgs,
  env: Env,
  ctx: SearchLifetime
): Promise<{ embedding?: number[]; attempted: boolean }> {
  if (
    args.query_embedding?.length ||
    !(args.include_content ?? true) ||
    !args.query?.trim() ||
    parseExactContentId(args.query) !== null ||
    !env.EMBEDDINGS_SERVICE_URL
  ) {
    return {
      ...(args.query_embedding?.length ? { embedding: args.query_embedding } : {}),
      attempted: false,
    };
  }
  const embedding = await generateQueryEmbedding(args.query.trim(), env, {
    signal: ctx.abortSignal,
    deadlineAt: ctx.deadlineAt,
  });
  return { ...(embedding ? { embedding } : {}), attempted: true };
}

async function settleWithConcurrency<T, R>(
  values: readonly T[],
  limit: number,
  fn: (value: T, index: number) => Promise<R>
): Promise<Array<PromiseSettledResult<R>>> {
  const results = new Array<PromiseSettledResult<R>>(values.length);
  let nextIndex = 0;
  async function worker(): Promise<void> {
    for (;;) {
      const index = nextIndex++;
      if (index >= values.length) return;
      try {
        results[index] = { status: 'fulfilled', value: await fn(values[index], index) };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(Math.max(1, limit), values.length) }, () => worker())
  );
  return results;
}

function deduplicateBy<T>(values: readonly T[], key: (value: T) => string): T[] {
  const seen = new Set<string>();
  const unique: T[] = [];
  for (const value of values) {
    const stableKey = key(value);
    if (seen.has(stableKey)) continue;
    seen.add(stableKey);
    unique.push(value);
  }
  return unique;
}

function mergeContentProvenance(values: readonly ContentSnippet[]): ContentSnippet[] {
  const byId = new Map<number, ContentSnippet>();
  for (const value of values) {
    const existing = byId.get(value.id);
    if (!existing) {
      byId.set(value.id, {
        ...value,
        workspace_slugs: Array.from(
          new Set([value.workspace_slug, ...(value.workspace_slugs ?? [])])
        ).sort(),
      });
      continue;
    }
    existing.workspace_slugs = Array.from(
      new Set([
        ...existing.workspace_slugs,
        existing.workspace_slug,
        value.workspace_slug,
        ...(value.workspace_slugs ?? []),
      ])
    ).sort();
  }
  return [...byId.values()];
}

function asWorkspaceCoverage(
  workspace: GrantedMemberWorkspace,
  result: UnifiedSearchResult
): WorkspaceCoverage {
  const coverage = result.coverage;
  return {
    workspace_slug: workspace.slug,
    status: coverage?.status ?? 'complete',
    ...(coverage?.reason ? { reason: coverage.reason } : {}),
    ...semanticPendingFieldsFrom(coverage),
    local_sources: coverage?.local_sources ?? [],
    source_queried: false,
    source_feed_discovery: coverage?.source_feed_discovery ?? 'complete',
    source_feeds: coverage?.source_feeds ?? [],
    more_source_feeds: coverage?.more_source_feeds ?? false,
    ...(coverage?.source_entity_discovery
      ? {
          source_entity_types: coverage.source_entity_types ?? [],
          source_entity_discovery: coverage.source_entity_discovery,
          more_source_entity_types: coverage.more_source_entity_types ?? false,
        }
      : {}),
  };
}

function unavailableWorkspaceCoverage(
  workspace: GrantedMemberWorkspace,
  sourceEntityDiscoveryRan: boolean
): WorkspaceCoverage {
  return {
    workspace_slug: workspace.slug,
    status: 'unavailable',
    local_sources: [],
    source_queried: false,
    source_feed_discovery: 'unavailable',
    source_feeds: [],
    more_source_feeds: false,
    // A failed shard never reads as "no live types here".
    ...(sourceEntityDiscoveryRan
      ? {
          source_entity_types: [],
          source_entity_discovery: 'unavailable' as const,
          more_source_entity_types: false,
        }
      : {}),
  };
}

/**
 * Apply the response-wide target ceiling across workspaces, in target order.
 * Each shard already capped its own list; a workspace whose list is cut here
 * reports the truncation exactly like a shard-level overflow.
 */
function capSourceEntityTypesAcrossWorkspaces(entries: WorkspaceCoverage[]): void {
  let remaining = MAX_SOURCE_ENTITY_TYPES_IN_COVERAGE;
  for (const entry of entries) {
    const types = entry.source_entity_types;
    if (!types) continue;
    const kept = types.slice(0, remaining);
    remaining -= kept.length;
    if (kept.length === types.length) continue;
    entry.source_entity_types = kept;
    entry.more_source_entity_types = true;
    if (entry.source_entity_discovery === 'complete') entry.source_entity_discovery = 'partial';
  }
}

function aggregateSourceEntityDiscovery(
  entries: readonly WorkspaceCoverage[]
): SourceEntityDiscovery | undefined {
  const states = entries.flatMap((entry) =>
    entry.source_entity_discovery ? [entry.source_entity_discovery] : []
  );
  if (states.length === 0) return undefined;
  if (states.includes('unavailable')) return 'unavailable';
  return states.includes('partial') ? 'partial' : 'complete';
}

/**
 * Access tier the empty-result guidance should speak to.
 *
 * In-process system callers (automation reactions) carry no user identity, so
 * `resolveSdkMaxAccessLevel` floors them at 'read' — but `save_content` and the
 * entity-write path bypass their gates for exactly those contexts, so read-only
 * copy would state a falsehood to a caller that CAN persist. Treat them as
 * write: they get the persist block, without the admin-only type-creation hop.
 */
function guidanceAccessTier(
  ctx: AccountToolContext,
  memberRole: string | null = ctx.memberRole ?? null
): ToolAccessLevel {
  if (isInProcessSystemCall(ctx)) return 'write';
  return resolveSdkMaxAccessLevel(memberRole, ctx.scopes);
}

/**
 * Best role the caller actually holds across the workspaces a federated merge
 * covers. The outer context carries no role on a bare cross-workspace grant, so
 * scoring it directly would floor every federated caller at read; coercing it to
 * 'owner' — as this did first — went the other way and offered admin-only type
 * creation to a caller who is merely a member everywhere. The real roles are on
 * the shard targets, so use the strongest one: if any workspace makes them an
 * admin, `entitySchema.createType` is reachable in at least one place.
 */
export function highestGrantedRole(
  targets: readonly GrantedMemberWorkspace[]
): string | null {
  let best: string | null = null;
  for (const target of targets) {
    if (target.role === 'owner') return 'owner';
    if (target.role === 'admin') best = 'admin';
    else if (target.role && best === null) best = target.role;
  }
  return best;
}

function entityIdNotFoundSuggestion(entityId: number): string {
  return (
    `Entity with ID ${entityId} not found. entity_id only accepts entity IDs. ` +
    `If this is a memory, event, or content ID, retry with query: "memory ${entityId}", ` +
    'include_content: true, and no entity_id, keeping the same workspace scope.'
  );
}

function emptyWorkspaceNextStep(isFederated: boolean, callerMax?: ToolAccessLevel): string {
  const where = isFederated ? 'in any workspace granted to this connection' : 'in this workspace';
  const access = callerMax === 'read' ? ' This connection has read-only access.' : '';
  return `No saved records matched and no connected source is visible ${where}.${access}`;
}

function buildEmptySearchSuggestion(
  query: string | null,
  args: SearchArgs,
  coverage?: SearchCoverage,
  callerMax?: ToolAccessLevel,
  noVisibleConnections = false
): string {
  if (args.entity_id) return entityIdNotFoundSuggestion(args.entity_id);

  const isFederated = coverage?.scope === 'all_granted';
  if (noVisibleConnections) return emptyWorkspaceNextStep(isFederated, callerMax);
  const queryLabel = !isFederated && query ? ` for "${query}"` : '';
  const scopeLabel = isFederated
    ? 'in the currently accessible workspaces granted to this connection'
    : 'in saved workspace memory';

  const lines: string[] = [`No matches found${queryLabel} ${scopeLabel}.`];

  lines.push('');
  lines.push('**Additional steps to read relevant data:**');

  const sourceFeeds = coverage?.source_feeds ?? [];
  if (sourceFeeds.length > 0) {
    const feedSamples = sourceFeeds
      .slice(0, 3)
      .map((f) => `\`${f.connection_slug}/${f.feed_key}\``)
      .join(', ');
    const moreSuffix = sourceFeeds.length > 3 ? ` and ${sourceFeeds.length - 3} more` : '';
    lines.push(
      `1. **Check unqueried source feeds:** Connected feeds are not queried automatically. Inspect \`coverage.source_feeds\` (${feedSamples}${moreSuffix}) and pass each entry's \`feed_id\` to \`client.feeds.readMany({ reads: [{ feed_id }] })\` via \`query_sdk\` to read external source data directly.`
    );
  } else {
    lines.push(
      '1. **Check connected source feeds:** Connected feeds are not queried automatically. List them with `client.feeds.list()` and read them with `client.feeds.readMany({ reads: [...] })` via `query_sdk`.'
    );
  }

  // The literals come from the shared constant so the SQL and the filter we
  // hand the agent cannot drift from the value audit events are written with.
  lines.push(
    `2. **Check activity, audit and run records:** tool invocations and other operational events are written to \`events\` with no body text and no embedding, so semantic recall cannot rank them and this tool leaves them out. It also leaves out run bookkeeping: interactive cards (operation runs, approvals), notifications, Automation receipts, and the platform change log ("Entity updated: …" and other \`change\` rows the platform records). Read them explicitly with \`query_sql\` (e.g. \`SELECT id, title, semantic_type, occurred_at FROM events WHERE semantic_type = '${AUDIT_SEMANTIC_TYPE}' ORDER BY occurred_at DESC LIMIT 50\`; use \`semantic_type = 'change'\` for the change log or \`interaction_type <> 'none'\` for cards) or with \`client.knowledge.read({ semantic_type: '${AUDIT_SEMANTIC_TYPE}' })\` through \`query_sdk\`.`
  );

  const filterRelaxations: string[] = [];
  if (args.entity_type) {
    filterRelaxations.push(`remove entity_type='${args.entity_type}'`);
  }
  if (args.workspace) {
    filterRelaxations.push(
      `omit workspace='${args.workspace}' to search every workspace this connection can reach`
    );
  }
  filterRelaxations.push('lower min_similarity (default 0.3)');
  filterRelaxations.push('try alternate keywords or synonyms');
  lines.push(
    `3. **Broaden the search:** retry with one of these relaxations: ${filterRelaxations.join('; ')}.`
  );

  lines.push('');
  // Every line below is write-tier: `save_memory` is a member-write action and
  // `run_sdk` — the only route to `entities.create` — requires write access
  // too, so a read-tier caller would be denied on both. Name the boundary
  // instead of handing it two calls that cannot run. An absent tier (the
  // exported merge helper called without one) keeps the write-tier text.
  if (callerMax === 'read') {
    lines.push(
      '**If this is new knowledge to persist:** this caller has read-only access to the workspace, so `save_memory` and entity creation would be denied. Reconnect with write access, or ask a workspace member to persist it.'
    );
    return lines.join('\n');
  }

  lines.push('**If this is new knowledge to persist:**');
  lines.push('- To save facts or notes: call `save_memory` with content and semantic_type.');
  // Only a single-workspace text search names one entity worth pre-filling:
  // federated results span workspaces, and an embedding-only call has no query
  // text at all. Both fall back to a placeholder in the SAME angle-bracket
  // shape as `<slug>` below — a bare `...` reads as copyable literal.
  const newEntityName = !isFederated && query ? query : '<entity_name>';
  // `entitySchema.createType` is admin-tier while `entities.create` is write.
  // Telling a member to create the type sends them at a call that will deny,
  // so below admin we name the reachable half and say who can do the rest.
  const canCreateEntityType = callerMax === 'admin';
  lines.push(
    canCreateEntityType
      ? `- To create a new entity: its type must exist first (\`client.entitySchema.listTypes()\` to check, \`client.entitySchema.createType(...)\` for a type new to this workspace), then call \`run_sdk\` with \`await client.entities.create({ entity_type: '<slug>', name: '${newEntityName}' })\`.`
      : `- To create a new entity: pick a type that already exists (\`client.entitySchema.listTypes()\`), then call \`run_sdk\` with \`await client.entities.create({ entity_type: '<slug>', name: '${newEntityName}' })\`. Creating a brand-new entity type needs admin access, so ask a workspace admin if none of the existing types fit.`
  );

  return lines.join('\n');
}

function fulfilledShards(
  settled: readonly PromiseSettledResult<UnifiedSearchResult>[]
): UnifiedSearchResult[] {
  return settled.flatMap((item) => (item.status === 'fulfilled' ? [item.value] : []));
}

function rankFederatedMatches(fulfilled: readonly UnifiedSearchResult[]): Entity[] {
  return deduplicateBy(
    fulfilled.flatMap((result) => result.matches),
    (entity) => String(entity.id)
  ).sort((a, b) => b.match_score - a.match_score);
}

/** Exact-name matches of the top hit, when they span more than one workspace. */
function crossWorkspaceTopTie(ranked: readonly Entity[]): Entity[] {
  const top = ranked[0];
  if (!top) return [];
  const name = top.name.trim().toLocaleLowerCase();
  const tie = ranked.filter((match) => match.name.trim().toLocaleLowerCase() === name);
  const workspaces = new Set(tie.map((match) => match.workspace_slug).filter(Boolean));
  return workspaces.size > 1 ? tie : [];
}

/** What one tied record contributes to same-record resolution. */
interface ResolutionInput {
  rules: EntityResolutionRule[];
  /** Live identity claims, so scoped values never compare as unscoped. */
  identities: ResolutionIdentity[];
}

/**
 * The resolution rules each record's own entity type declares, plus the
 * record's live identity claims. Every id here is a match the caller was
 * already authorized to read; the claims only shape comparison keys and are
 * never rendered. Rules come from tenant schemas, never from shared code.
 */
async function loadResolutionInputs(
  entityIds: readonly number[]
): Promise<Map<number, ResolutionInput>> {
  const inputs = new Map<number, ResolutionInput>();
  if (entityIds.length === 0) return inputs;
  const db = getDb();
  const rows = await db<{ id: number | string; organization_id: string; resolution: unknown }>`
    SELECT e.id, e.organization_id, et.metadata_schema->'x-lobu-resolution' AS resolution
    FROM entities e
    JOIN entity_types et ON et.id = e.entity_type_id
    WHERE e.id = ANY(${pgBigintArray([...entityIds])}::bigint[])
      AND et.metadata_schema->'x-lobu-resolution' IS NOT NULL
  `;
  const idsByOrganization = new Map<string, number[]>();
  for (const row of rows) {
    try {
      const rules = readEntityResolutionRules({ 'x-lobu-resolution': row.resolution });
      inputs.set(Number(row.id), { rules, identities: [] });
      idsByOrganization.set(row.organization_id, [
        ...(idsByOrganization.get(row.organization_id) ?? []),
        Number(row.id),
      ]);
    } catch (error) {
      // Schema writes validate the policy; an unreadable one only costs this
      // read its same-record hint, never the search itself.
      if (!(error instanceof ToolUserError)) throw error;
    }
  }
  for (const [organizationId, ids] of idsByOrganization) {
    const identities = await loadLiveEntityIdentities(db, { organizationId, entityIds: ids });
    for (const [id, claims] of identities) {
      const input = inputs.get(id);
      if (input) input.identities = claims;
    }
  }
  return inputs;
}

/** What same-record resolution reads from a search match or a key-matched record. */
type ResolutionRecord = Pick<
  Entity,
  'id' | 'type' | 'metadata' | 'workspace_slug' | 'organization_slug'
>;

/** Upper bound on records one declared-key lookup may name in guidance. */
const MAX_SAME_KEY_RECORDS = 10;

/**
 * Every character String.prototype.trim removes (ECMAScript WhiteSpace and
 * LineTerminator), so SQL trimming agrees with normalizeScalar's trim().
 */
const JS_TRIM_CHARACTERS =
  '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006' +
  '\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';

/**
 * SQL rendering of a resolution normalizer over a text expression, so the
 * candidate read narrows on the same normalized values the rule compares.
 * A phone value is only valid when made of digits and `+() .-`
 * (normalizeScalar), so removing those characters leaves its digits.
 */
function normalizedValueSql(
  normalizer: EntityResolutionRule['normalizer'],
  value: string,
  trimCharacters: string
): string {
  const trimmed = `btrim(${value}, ${trimCharacters})`;
  if (normalizer === 'phone') return `translate(${trimmed}, '+() .-', '')`;
  // toLowerCase() maps the Kelvin sign to an ASCII k; every other character it
  // lowers to ASCII is A-Z, and a non-ASCII result fails the email check.
  if (normalizer === 'email') return `lower(translate(${trimmed}, '\u212a', 'k'))`;
  return trimmed;
}

/**
 * normalizeScalar reads a JSON number the way JavaScript does: as the nearest
 * double, printed by String(). jsonb keeps the written scale (`1042.0`), so
 * the candidate read compares that same double instead: float8 parses the
 * numeric to it.
 */
function normalizedNumberMatchSql(
  normalizer: EntityResolutionRule['normalizer'],
  value: string,
  keys: string,
  numericKeys: string
): string {
  const double = `(${value} #>> '{}')::float8`;
  if (normalizer === 'exact') return `${double} = ANY(${numericKeys})`;
  // Both print the same shortest significant digits; float8 may write them as
  // a mantissa and exponent where String() pads with zeroes, so compare the
  // digits without the exponent or leading zeroes. sameRecordGroups verifies.
  if (normalizer === 'phone') {
    return `ltrim(translate(split_part(${double}::text, 'e', 1), '-.', ''), '0')
      = ANY(SELECT ltrim(key, '0') FROM unnest(${keys}) AS key)`;
  }
  // No number passes the email check.
  return 'false';
}

/**
 * Records in the caller's other granted workspaces that share a declared
 * resolution key with the top match, whatever they are named. This read only
 * narrows candidates by the top match's normalized values; sameRecordGroups
 * still requires both entity types to declare the same rule and re-checks
 * normalized keys and scoped claims before anything is called the same.
 */
async function findSameKeyRecords(
  top: ResolutionRecord | undefined,
  topInput: ResolutionInput | undefined,
  targets: readonly Pick<GrantedMemberWorkspace, 'id' | 'slug' | 'role'>[],
  ctx: AccountToolContext,
  peers?: RelationshipPeers,
): Promise<ResolutionRecord[]> {
  if (!top || !topInput || topInput.rules.length === 0) return [];
  const others = targets.filter((target) => target.slug !== top.workspace_slug);
  if (others.length === 0) return [];
  const topRecord = { id: top.id, metadata: top.metadata, identities: topInput.identities };

  const params: unknown[] = [pgTextArray(others.map((target) => target.id)), JS_TRIM_CHARACTERS];
  const conditions: string[] = [];
  for (const rule of topInput.rules) {
    // Narrow on the rule's first field; composite keys are verified in full
    // afterwards, from each record's own values.
    const values = [
      ...new Set(
        normalizedResolutionRuleKeys(topRecord, rule).map(
          (key) => (JSON.parse(key) as [string, string | null][])[0][0]
        )
      ),
    ];
    if (values.length === 0) continue;
    // sql.json: a JSON.stringify string bound to ::jsonb arrives as a jsonb string.
    params.push(getDb().json([{ fields: rule.fields, normalizer: rule.normalizer }]));
    const declared = `$${params.length}::jsonb`;
    params.push(pgTextArray(rule.fields[0].split('.')));
    const path = `$${params.length}::text[]`;
    params.push(rule.fields[0]);
    const namespace = `$${params.length}`;
    params.push(pgTextArray(values));
    const keys = `$${params.length}::text[]`;
    let numericKeys = '';
    if (rule.normalizer === 'exact') {
      params.push(`{${values.map(Number).filter(Number.isFinite).join(',')}}`);
      numericKeys = `$${params.length}::float8[]`;
    }
    const stored = (value: string) => normalizedValueSql(rule.normalizer, value, '$2::text');
    // Scalars and array elements alike, as normalizedResolutionRuleKeys reads them.
    conditions.push(`(et.metadata_schema->'x-lobu-resolution'->'rules' @> ${declared} AND (
      EXISTS (
        SELECT 1 FROM jsonb_array_elements(
          CASE jsonb_typeof(e.metadata #> ${path})
            WHEN 'array' THEN e.metadata #> ${path}
            ELSE jsonb_build_array(e.metadata #> ${path})
          END) AS stored(value)
        WHERE CASE jsonb_typeof(stored.value)
          WHEN 'string' THEN ${stored("stored.value #>> '{}'")} = ANY(${keys})
          WHEN 'number' THEN ${normalizedNumberMatchSql(rule.normalizer, 'stored.value', keys, numericKeys)}
          ELSE false
        END
      )
      OR e.id IN (
        SELECT i.entity_id FROM entity_identities i
        WHERE i.organization_id = ANY($1::text[]) AND i.deleted_at IS NULL
          AND i.namespace = ${namespace} AND ${stored('i.identifier')} = ANY(${keys})
      )))`);
  }
  if (conditions.length === 0) return [];

  const rows = await getDb().unsafe<{
    id: number | string;
    organization_id: string;
    type: string;
    metadata: Record<string, unknown> | null;
  }>(
    `SELECT e.id, e.organization_id, et.slug AS type, e.metadata
     FROM entities e
     JOIN entity_types et ON et.id = e.entity_type_id
     WHERE e.organization_id = ANY($1::text[])
       AND e.deleted_at IS NULL AND et.deleted_at IS NULL
       AND (${conditions.join(' OR ')})
     ORDER BY e.id
     LIMIT ${MAX_SAME_KEY_RECORDS * 2}`,
    params
  );

  const records: ResolutionRecord[] = [];
  for (const target of others) {
    const own = rows.filter((row) => row.organization_id === target.id);
    if (own.length === 0) continue;
    // Each workspace's own read restrictions apply, exactly as on its shard.
    const readable = await filterEntitiesByReadPolicy(
      { ...ctx, organizationId: target.id, memberRole: target.role, allowCrossOrg: false },
      own.map((row) => ({ ...row, id: Number(row.id), entity_type: row.type })),
      peers?.get(target.id)?.restrictions,
    );
    for (const row of readable) {
      records.push({
        id: row.id,
        type: row.type,
        metadata: row.metadata ?? {},
        workspace_slug: target.slug,
        organization_slug: target.slug,
      });
    }
  }
  return records.slice(0, MAX_SAME_KEY_RECORDS);
}

interface SameRecordGroup {
  members: ResolutionRecord[];
  fields: string[];
  decision: EntityResolutionRule['onMatch'];
}

/**
 * Group records that share a normalized key under a rule both entity types
 * declare with the same fields and normalizer. A rule declared on only one
 * side never identifies anything: a key is identity only by agreement.
 */
function sameRecordGroups(
  tie: readonly ResolutionRecord[],
  inputs: ReadonlyMap<number, ResolutionInput>
): SameRecordGroup[] {
  const toRecord = (match: ResolutionRecord) => ({
    id: match.id,
    metadata: match.metadata,
    identities: inputs.get(match.id)?.identities ?? [],
  });
  const ruleKey = (rule: EntityResolutionRule) => JSON.stringify([rule.fields, rule.normalizer]);
  const keyed = new Map<string, number[]>();
  for (const match of tie) {
    for (const rule of inputs.get(match.id)?.rules ?? []) {
      for (const value of normalizedResolutionRuleKeys(toRecord(match), rule)) {
        const key = `${ruleKey(rule)}\u0000${value}`;
        keyed.set(key, [...(keyed.get(key) ?? []), match.id]);
      }
    }
  }

  const parent = new Map(tie.map((match) => [match.id, match.id]));
  const root = (id: number): number => {
    let current = id;
    while (parent.get(current) !== current) current = parent.get(current) as number;
    return current;
  };
  for (const ids of keyed.values()) {
    for (const id of ids) parent.set(root(id), root(ids[0]));
  }

  const groups: SameRecordGroup[] = [];
  for (const groupRoot of new Set(tie.map((match) => root(match.id)))) {
    const members = tie.filter((match) => root(match.id) === groupRoot);
    if (members.length < 2) continue;
    // Judge the group under the rules every member's type declares, with the
    // weaker onMatch when they disagree. The shared assessment then applies
    // the same contract as duplicate discovery: a populated, conflicting
    // auto_link key downgrades a match to review.
    const memberRules = members.map((match) => inputs.get(match.id)?.rules ?? []);
    const rules = memberRules[0].flatMap((rule) => {
      const declared = memberRules.map((own) => own.find((other) => ruleKey(other) === ruleKey(rule)));
      if (declared.some((other) => other === undefined)) return [];
      const onMatch = declared.every((other) => other?.onMatch === 'auto_link') ? 'auto_link' : 'review';
      return [{ ...rule, onMatch } as EntityResolutionRule];
    });
    const [first, ...rest] = members;
    const assessment = assessIdentityGroups({
      metadataSchema: { 'x-lobu-resolution': { rules } },
      left: [toRecord(first)],
      right: rest.map(toRecord),
    });
    // A chain linked through a rule only some members declare proves nothing
    // under the rules they all share; make no claim about it.
    if (assessment.evidence.length === 0) continue;
    groups.push({
      members,
      fields: [...new Set(assessment.evidence.map((item) => item.kind))].sort(),
      decision: assessment.decision,
    });
  }
  return groups;
}

/** An explicit anchor needs evidence per pair, not the combined evidence of a search group. */
export async function findRelationshipMatches(
  anchor: ResolvedEntityReference, ctx: ToolContext, peers: RelationshipPeers, restrictions: EntityReadRestrictions,
) {
  if (anchor.entityId === null || anchor.entityType.startsWith('$')) return [];
  // A foreign anchor reverses the search: the author's records are now
  // candidates too. Keep the verified app policy on both sides.
  const scopes = new Map(peers).set(ctx.organizationId, { ctx, restrictions });
  const targets = (await relationshipWorkspaces(ctx)).filter(w => scopes.has(w.id));
  const home = targets.find(target => target.id === anchor.organizationId);
  if (!home || targets.length < 2) return [];
  const top: ResolutionRecord = { id: anchor.entityId, type: anchor.entityType, metadata: anchor.metadata,
    workspace_slug: home.slug, organization_slug: home.slug };
  const inputs = await loadResolutionInputs([top.id]);
  const candidates = await findSameKeyRecords(top, inputs.get(top.id), targets, ctx, scopes);
  const others = await loadResolutionInputs(candidates.map(candidate => candidate.id));
  for (const [id, input] of others) inputs.set(id, input);
  return candidates.flatMap(candidate => {
    if (!candidate.workspace_slug || candidate.type.startsWith('$')) return [];
    const [group] = sameRecordGroups([top, candidate], inputs);
    return group ? [{
      workspace: candidate.workspace_slug, entity_id: candidate.id, fields: group.fields,
      decision: group.decision === 'auto_link' ? 'same' as const : 'review' as const,
    }] : [];
  });
}

/** One sentence per same-record group, then how to use them. */
function sameRecordGuidance(groups: readonly SameRecordGroup[]): string[] {
  const lines: string[] = [];
  for (const group of groups) {
    const types = new Set(group.members.map((match) => match.type));
    const noun = types.size === 1 ? group.members[0].type : 'record';
    const records = group.members
      .map((match) => `id ${match.id} in ${match.workspace_slug ?? match.organization_slug ?? 'a public catalog'}`)
      .join(', ');
    const matching = `matching ${group.fields.join(', ')}`;
    lines.push(
      group.decision === 'auto_link'
        ? `These are the same ${noun} (${matching}): ${records}.`
        : `These are likely the same ${noun} (${matching}); confirm from the records before treating them as one: ${records}.`
    );
  }
  lines.push(
    'Read each of them for the full picture; pass workspace only to choose where to write.'
  );
  return lines;
}

function crossWorkspaceTieSuggestion(
  name: string,
  tie: readonly ResolutionRecord[],
  groups: readonly SameRecordGroup[]
): string {
  const narrow = 'Pass workspace to narrow before acting.';
  if (groups.length === 0) return `Found "${name}" in more than one workspace. ${narrow}`;
  const lines = [`Found "${name}" in more than one workspace.`, ...sameRecordGuidance(groups)];
  const grouped = new Set(groups.flatMap((group) => group.members.map((member) => member.id)));
  if (tie.some((match) => !grouped.has(match.id))) {
    lines.push(`Other matches with this name are separate records. ${narrow}`);
  }
  return lines.join(' ');
}

export function mergeFederatedSearchResults(
  args: SearchArgs,
  targets: readonly GrantedMemberWorkspace[],
  settled: readonly PromiseSettledResult<UnifiedSearchResult>[],
  callerMax?: ToolAccessLevel,
  /** Resolution inputs for the top match, its name tie, and sameKeyRecords. */
  resolutionInputs: ReadonlyMap<number, ResolutionInput> = new Map(),
  /**
   * Records elsewhere sharing a declared key with the top match (findSameKeyRecords).
   * Null when they could not be checked, which makes the coverage partial.
   */
  sameKeyRecords: readonly ResolutionRecord[] | null = [],
  /** No granted workspace holds a connection the caller can see (hasNoVisibleConnections). */
  noVisibleConnections = false
): UnifiedSearchResult {
  const fulfilled = fulfilledShards(settled);
  if (fulfilled.length === 0) {
    throw new ToolUserError(
      'Search is temporarily unavailable for this connection.',
      503,
      'UPSTREAM_UNAVAILABLE'
    );
  }

  const entityLimit = resolveEntityLimit(args);
  const contentLimit = Math.min(args.content_limit ?? 5, 50);
  const allMatches = rankFederatedMatches(fulfilled);
  const top = allMatches[0] ?? null;
  const topNameMatches = crossWorkspaceTopTie(allMatches);
  const ambiguousTop = topNameMatches.length > 0;
  // A name tie is judged as a whole; otherwise only the top match's own
  // group matters. Either way a record found only by its declared key joins.
  const resolutionCandidates = deduplicateBy<ResolutionRecord>(
    [...(ambiguousTop ? topNameMatches : top ? [top] : []), ...(sameKeyRecords ?? [])],
    (record) => String(record.id)
  );
  const groups = sameRecordGroups(resolutionCandidates, resolutionInputs).filter(
    (group) => ambiguousTop || group.members.some((member) => member.id === top?.id)
  );
  // Treat cross-workspace exact-name ambiguity like LIMIT ... WITH TIES. The
  // ordinary global limit still bounds unrelated results, but it must not hide
  // the candidates the caller needs in order to choose a workspace safely.
  const matches = ambiguousTop
    ? deduplicateBy(
        [...allMatches.slice(0, entityLimit), ...topNameMatches],
        (match) => String(match.id)
      ).slice(0, 50)
    : allMatches.slice(0, entityLimit);
  const content = mergeContentProvenance(fulfilled.flatMap((result) => result.content ?? []))
    .sort((a, b) => {
      const score = b.match_score - a.match_score;
      if (score !== 0) return score;
      return String(b.occurred_at ?? '').localeCompare(String(a.occurred_at ?? ''));
    })
    .slice(0, contentLimit);
  const conversationMessages = deduplicateBy(
    fulfilled.flatMap((result) => result.conversation_messages ?? []),
    (item) => `${item.workspace_slug}:${item.message_id}`
  )
    .sort((a, b) => {
      const occurred = String(b.occurred_at ?? '').localeCompare(String(a.occurred_at ?? ''));
      return occurred !== 0 ? occurred : b.message_id - a.message_id;
    })
    .slice(0, contentLimit);
  const connections = deduplicateBy(
    fulfilled.flatMap((result) => result.connections ?? []),
    (item) => String(item.connection_id)
  ).slice(0, 20);
  const children = deduplicateBy(
    fulfilled.flatMap((result) => result.children ?? []),
    (item) => String(item.id)
  ).slice(0, MAX_CHILDREN);

  const entity = ambiguousTop ? null : top;
  const selectedResult = entity
    ? fulfilled.find((result) => result.entity?.id === entity.id)
    : undefined;

  // Every shard runs the same arguments, so discovery either ran on all of
  // them or on none (numeric entity-id reads skip it).
  const sourceEntityDiscoveryRan = fulfilled.some(
    (result) => result.coverage?.source_entity_discovery !== undefined
  );
  const workspaceCoverage = settled.map((item, index) =>
    item.status === 'fulfilled'
      ? asWorkspaceCoverage(targets[index], item.value)
      : unavailableWorkspaceCoverage(targets[index], sourceEntityDiscoveryRan)
  );
  capSourceEntityTypesAcrossWorkspaces(workspaceCoverage);
  if (workspaceCoverage.length > 1) {
    const fulfilledCoverageBySlug = new Map<string, WorkspaceCoverage>();
    settled.forEach((item, index) => {
      if (item.status !== 'fulfilled') return;
      const entry = workspaceCoverage[index];
      if (!entry || entry.status === 'unavailable') return;
      entry.hits_found =
        item.value.matches.length +
        (item.value.content?.length ?? 0) +
        (item.value.conversation_messages?.length ?? 0);
      entry.hits_returned = 0;
      fulfilledCoverageBySlug.set(entry.workspace_slug, entry);
    });
    const addReturned = (workspaceSlug: string | null | undefined) => {
      if (!workspaceSlug) return;
      const entry = fulfilledCoverageBySlug.get(workspaceSlug);
      if (entry) entry.hits_returned = (entry.hits_returned ?? 0) + 1;
    };
    for (const match of matches) addReturned(match.workspace_slug);
    if (args.include_content ?? true) {
      for (const snippet of content) {
        for (const workspaceSlug of new Set([
          snippet.workspace_slug,
          ...(snippet.workspace_slugs ?? []),
        ])) {
          addReturned(workspaceSlug);
        }
      }
    }
    for (const message of conversationMessages) addReturned(message.workspace_slug);
  }
  const status =
    sameKeyRecords === null || workspaceCoverage.some((entry) => entry.status !== 'complete')
      ? 'partial'
      : 'complete';
  const sourceEntityDiscovery = aggregateSourceEntityDiscovery(workspaceCoverage);
  const localSources = Array.from(
    new Set(workspaceCoverage.flatMap((entry) => entry.local_sources))
  ) as SearchCoverage['local_sources'];
  const sourceFeeds = deduplicateBy(
    workspaceCoverage.flatMap((entry) => entry.source_feeds),
    (feed) => String(feed.feed_id)
  ).slice(0, MAX_SOURCE_FEEDS_IN_COVERAGE);
  const coverage: SearchCoverage = {
    scope: args.workspace ? 'selected_workspace' : 'all_granted',
    status,
    ...(workspaceCoverage.some((entry) => entry.reason === 'query_embedding_unavailable')
      ? { reason: 'query_embedding_unavailable' as const }
      : {}),
    local_sources: localSources,
    source_queried: false,
    source_feed_discovery: workspaceCoverage.every(
      (entry) => entry.source_feed_discovery === 'complete'
    )
      ? 'complete'
      : 'unavailable',
    source_feeds: sourceFeeds,
    more_source_feeds:
      workspaceCoverage.some((entry) => entry.more_source_feeds) ||
      workspaceCoverage.reduce((count, entry) => count + entry.source_feeds.length, 0) >
        sourceFeeds.length,
    ...(sourceEntityDiscovery
      ? {
          // Already within the response-wide ceiling after the per-workspace cap.
          source_entity_types: workspaceCoverage.flatMap((entry) => entry.source_entity_types ?? []),
          source_entity_discovery: sourceEntityDiscovery,
          more_source_entity_types: workspaceCoverage.some(
            (entry) => entry.more_source_entity_types === true
          ),
        }
      : {}),
    ...(workspaceCoverage.length === 1 ? semanticPendingFieldsFrom(workspaceCoverage[0]) : {}),
    workspaces: workspaceCoverage,
  };

  const hasAnyRecall = content.length > 0 || conversationMessages.length > 0;
  const hasAnyResult = matches.length > 0 || hasAnyRecall;
  const title = args.title?.trim() || undefined;
  const result: UnifiedSearchResult = {
    ...(title ? { title } : {}),
    entity_type:
      entity?.type ??
      args.entity_type ??
      (matches.length > 0 && matches.every((match) => match.type === matches[0].type)
        ? matches[0].type
        : null),
    entity,
    matches,
    ...(connections.length > 0 ? { connections } : {}),
    ...(children.length > 0 ? { children } : {}),
    ...((args.include_content ?? true) ? { content } : {}),
    ...(conversationMessages.length > 0 ? { conversation_messages: conversationMessages } : {}),
    coverage,
    // A failed shard means absence is not established. Keep the result
    // non-final so callers cannot turn a partial read into create/write
    // coaching for an entity that may exist in the unavailable workspace.
    discovery_status: hasAnyResult ? 'complete' : status === 'partial' ? 'discovering' : 'not_found',
    suggestion: ambiguousTop
      ? crossWorkspaceTieSuggestion(top?.name ?? '', topNameMatches, groups)
      : [
          ...(groups.length > 0 ? sameRecordGuidance(groups) : []),
          status === 'partial'
            ? coverage.reason === 'query_embedding_unavailable'
              ? QUERY_EMBEDDING_UNAVAILABLE_SUGGESTION
              : workspaceCoverage.some((entry) => entry.status === 'unavailable')
                ? 'Search returned partial results; one or more granted workspaces was temporarily unavailable.'
                : PARTIAL_RECALL_SUGGESTION
            : matches.length === 0 && !hasAnyRecall
              ? buildEmptySearchSuggestion(args.query ?? null, args, coverage, callerMax, noVisibleConnections)
              : selectedResult?.suggestion,
        ]
          .filter((line): line is string => Boolean(line))
          .join(' ') || undefined,
    ...(entity && selectedResult?.view_url ? { view_url: selectedResult.view_url } : {}),
    metadata: {
      total_matches: allMatches.length,
      page_size: matches.length,
    },
  };
  return withSourceEntityHandoff(result);
}

function parseExactContentId(query: string | undefined): number | null {
  if (!query) return null;
  const trimmed = query.trim();
  // Exact-id mode must consume the WHOLE query. A phrase such as "compare
  // event 123 with Acme" is semantic search, not permission to discard the
  // rest of the user's words and open one record directly.
  const match = trimmed.match(
    /^(?:#?(\d+)|(?:memory|content(?:\s+id)?|event(?:\s+id)?)\s*(?:#|:)?\s*(\d+))$/i
  );
  if (!match) return null;
  const id = Number(match[1] ?? match[2]);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function toExactContentSnippet(item: ContentItem, workspaceSlug: string): ContentSnippet | null {
  const id = Number(item.id);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return {
    id,
    title: typeof item.title === 'string' ? item.title : null,
    text_content:
      typeof item.text_content === 'string'
        ? item.text_content
        : typeof item.payload_text === 'string'
          ? item.payload_text
          : '',
    author_name: typeof item.author_name === 'string' ? item.author_name : null,
    source_url: typeof item.source_url === 'string' ? item.source_url : null,
    platform:
      typeof item.platform === 'string' && item.platform.length > 0 ? item.platform : 'lobu',
    occurred_at: typeof item.occurred_at === 'string' ? item.occurred_at : null,
    similarity: 1,
    match_score: 1,
    entity_ids: Array.isArray(item.entity_ids)
      ? item.entity_ids.map(Number).filter((value) => Number.isSafeInteger(value) && value > 0)
      : [],
    workspace_slug: workspaceSlug,
    workspace_slugs: [workspaceSlug],
  };
}

async function recallExactContentId(
  contentId: number,
  env: Env,
  ctx: ToolContext,
  workspaceSlug: string
): Promise<UnifiedSearchResult | null> {
  const exact = await getContent({ content_ids: [contentId], limit: 50 }, env, ctx);
  const exactItems = (Array.isArray(exact.content) ? exact.content : []) as unknown[] as ContentItem[];
  const content = exactItems
    .filter((item) => Number(item.id) === contentId)
    .map((item) => toExactContentSnippet(item, workspaceSlug))
    .filter((item): item is ContentSnippet => item !== null);
  if (content.length === 0) return null;

  return emptyResult({
    content,
    discovery_status: 'complete',
    metadata: { total_matches: content.length, page_size: content.length },
  });
}

// ============================================
// Main Function
// ============================================

async function fetchContentSnippets(
  gate: AuthzScope,
  workspaceSlug: string,
  query: string | null,
  contentLimit: number,
  readRestrictions: EntityReadRestrictions,
  env?: Env,
  queryEmbedding?: number[],
  agentId?: string,
  minSimilarity?: number,
  excludeWorkspaceAudit?: boolean,
  excludeOperationalTrail?: boolean,
  entityId?: number,
  signal?: AbortSignal,
  federatedPhrase?: FederatedPhrase,
  deadlineAt?: number
): Promise<{ snippets: ContentSnippet[]; queryEmbeddingUnavailable: boolean; partialRecall: boolean }> {
  const result = await searchContentByText(
    query,
    {
      organization_id: gate.organizationId,
      signal,
      deadline_at: deadlineAt,
      federatedPhrase,
      ...(entityId != null && { entity_id: entityId }),
      ...(excludeWorkspaceAudit && { exclude_workspace_audit: true }),
      ...(excludeOperationalTrail && { exclude_operational_trail: true }),
      // Recall is a memory surface, not an ops console: internal tool-invocation
      // audit rows and config/lifecycle state-change rows only title-match into
      // noise here (duplicate Automation titles, "query_sql completed" for an
      // unrelated query). Explicit reads via get_content / query_sql unaffected.
      exclude_internal_ops: true,
      // Run bookkeeping — interactive cards, notifications, Automation receipts
      // and the platform change log ("Entity updated: band, health, …") —
      // names the entities it touched, so it outranks the memory a query is
      // after. Matched on platform-written markers, never on titles.
      exclude_recall_bookkeeping: true,
      // Enforce the org/private-connection visibility boundary on the recall
      // path, exactly as get_content does. Without visibility_scope the
      // connection-visibility clause is skipped entirely, so search_memory
      // (publicly readable) would expose another member's private-connection
      // content. See get-content-visibility / search-cross-org tests.
      visibility_scope: {
        organizationId: gate.organizationId,
        userId: gate.principal,
        personalMemoryPrincipal: gate.personalMemoryPrincipal,
      },
      // An agent's or Automation's record read blocks withhold linked events
      // from the candidate set, so a blocked event cannot take a recall slot.
      read_restrictions: readRestrictions,
      limit: contentLimit,
      // The caller's `min_similarity` is the advertised recall floor (schema:
      // 0.0-1.0, default 0.3). It used to be hardcoded to 0.4 here, so the knob
      // was completely inert: sweeping 0 → 1.0 never changed the result set, and
      // the documented default was silently overridden. Pass `undefined` through
      // rather than defaulting here — `search-path.ts` already applies the SAME
      // documented 0.3 (and clamps it to [0,1]); a second copy of the constant
      // could silently drift from the one that actually reaches the SQL.
      min_similarity: minSimilarity,
      query_embedding: queryEmbedding,
      agent_id: agentId,
      // Recall wants the most *relevant* matching content, not the most recent.
      // This also opts into the bounded recall-only candidate path (the implicit
      // default is a chronological date feed).
      sort_by: 'score',
      approximate_candidate_search: true,
      include_recall_snippet: true,
      // Copies of one notice or page visit (distinct source items, identical
      // title + text) would otherwise fill every recall slot.
      collapse_identical_content: true,
    },
    env
  );

  const snippets = result.content.map((c) => {
    // payload_text is `string | null` (a content row can have no text body).
    // Coalesce to '' — both to avoid `.length`/`.slice` throwing on null and to
    // keep the (non-nullable) `text_content` schema field honest: "" is the
    // correct representation of no text, so structuredContent stays valid.
    const text = c.payload_text ?? '';
    // Postgres counts code points; preserve the existing UTF-16 response cap
    // without ending a passage on half of a surrogate pair.
    const passage = c.recall_snippet?.slice(0, CONTENT_RECALL_SNIPPET_CHARS)
      .replace(/[\uD800-\uDBFF]$/, '');
    // `platform` is COALESCE(events.connector_key, connections.connector_key):
    // system rows (e.g. "Connection needs authorization") have neither, so it
    // can be null. Fall back to 'lobu' — same as toExactContentSnippet — to
    // keep the non-nullable schema field honest.
    const platform = c.platform || 'lobu';
    return {
      id: c.id,
      title: c.title,
      text_content: passage != null
        ? `…${passage}…`
        : text.length > CONTENT_RECALL_SNIPPET_CHARS
          ? `${text.slice(0, CONTENT_RECALL_SNIPPET_CHARS)}...`
          : text,
      author_name: c.author_name,
      source_url: c.source_url,
      platform,
      occurred_at: c.occurred_at,
      similarity: toNumberOrUndefined(c.similarity),
      // `combined_score` is the SQL ranking key; Postgres numeric arrives as a string.
      match_score: Number(c.combined_score ?? 0),
      entity_ids: Array.isArray(c.entity_ids) ? c.entity_ids.map(Number) : [],
      workspace_slug: workspaceSlug,
      workspace_slugs: [workspaceSlug],
    };
  });
  return {
    snippets,
    queryEmbeddingUnavailable: result.query_embedding_unavailable === true,
    partialRecall: result.partial_recall === true,
  };
}

// Generic "what did we talk about" recall words carry no signal against a
// transcript — if a prompt is ONLY these, keyword matching would return nothing,
// so we fall back to recency (the "catch me up" case get_channel_history served).
const RECALL_STOPWORDS = new Set([
  'the',
  'and',
  'you',
  'our',
  'what',
  'did',
  'was',
  'were',
  'are',
  'has',
  'had',
  'about',
  'talk',
  'talked',
  'talking',
  'discuss',
  'discussed',
  'discussion',
  'earlier',
  'previous',
  'prev',
  'past',
  'before',
  'recent',
  'recently',
  'lately',
  'message',
  'messages',
  'thread',
  'threads',
  'conversation',
  'conversations',
  'history',
  'said',
  'say',
  'tell',
  'told',
  'catch',
  'again',
  'this',
  'that',
  'they',
  'them',
  'here',
  'there',
  'with',
  'from',
  'your',
  'mine',
  'last',
  'into',
]);

/**
 * Keyword/recency hits from the chat transcript (`channel_messages`) — no
 * embeddings. Scoped HARD to the channels the calling agent is bound to
 * (`resolveBoundChannelRows`), which IS the per-agent tenant fence:
 * channel_messages has no agent_id/user_id of its own, so an agent may only
 * recall its own conversations, exactly like read_conversation. channel_messages
 * carries only the recency index, so the scan is bounded to those channels.
 *
 * The bound-channel set is then INTERSECTED with what the requesting USER may
 * read (`filterChannelsForRequester`): for a connection whose channel-ACL graph
 * is materialized + fresh, a channel survives only if the user is `member_of`
 * it, so an agent acting for a user never surfaces a channel the user isn't in.
 * Connections with no ACL state are readable only by their recorded owner;
 * stale ones fail closed. See authz/channel-visibility.
 *
 * Distinctive terms are AND-matched (ILIKE). A prompt with NO distinctive term
 * ("what did we talk about earlier") falls back to the most recent messages in
 * the agent's channels rather than returning nothing.
 */
async function fetchConversationSnippets(
  gate: AuthzScope,
  workspaceSlug: string,
  query: string,
  limit: number,
  lifetime: SearchLifetime
): Promise<ConversationSnippet[]> {
  const bounds = searchReadBounds(lifetime);
  return boundedRead(getDb(), bounds, (sql) =>
    readConversationSnippets(sql, gate, workspaceSlug, query, limit, bounds.signal)
  );
}

async function readConversationSnippets(
  sql: DbClient,
  gate: AuthzScope,
  workspaceSlug: string,
  query: string,
  limit: number,
  signal: AbortSignal
): Promise<ConversationSnippet[]> {
  // The calling agent (the transcript tenant fence) MUST be present — the
  // conversation reader guards on it before calling, and we defend here too.
  if (!gate.agentId) return [];
  const boundChannels = await resolveBoundChannelRows(sql, {
    organizationId: gate.organizationId,
    agentId: gate.agentId,
  });
  if (boundChannels.length === 0) return [];
  // Per-user ACL gate: drop channels the requester isn't a member of, for
  // connections that have a fresh channel-ACL graph, and channels on ungraphed
  // connections the requester doesn't own.
  const channels = await filterChannelsForRequester(sql, {
    organizationId: gate.organizationId,
    userId: gate.principal,
    rows: boundChannels,
  });
  if (channels.length === 0) return [];

  // Distinctive >2-char terms (generic recall words dropped). Tokenize on word
  // characters, NOT whitespace — otherwise trailing punctuation ("earlier?",
  // "revenue?") survives as an unmatchable term that both defeats the stopword
  // filter and makes the ILIKE miss. Tokens are alphanumeric, so no LIKE
  // metacharacter (`%` `_` `\`) can appear and no escaping is needed.
  const terms = (query.match(/[\p{L}\p{M}\p{N}]+/gu) ?? [])
    .filter((t) => t.length > 2 && !RECALL_STOPWORDS.has(t.toLowerCase()))
    .slice(0, 8);

  // (connection_id, channel_id) pairs the agent can see. A binding's channel_id
  // may be platform-prefixed (`slack:C…`); channel_messages stores the bare id.
  let pairFilter = sql``;
  channels.forEach((c, i) => {
    const channelId = stripPlatformPrefix(c.platform, c.channel_id);
    const clause = sql`(cm.connection_id = ${c.id} AND cm.channel_id = ${channelId})`;
    pairFilter = i === 0 ? clause : sql`${pairFilter} OR ${clause}`;
  });

  // No distinctive term → recency fallback (all channels), else AND of ILIKEs.
  let termFilter = sql`TRUE`;
  terms.forEach((t, i) => {
    const patterns = pgTextArray(wordSpellings(t).map((spelling) => `%${spelling}%`));
    const clause = sql`cm.text ILIKE ANY(${patterns}::text[])`;
    termFilter = i === 0 ? clause : sql`${termFilter} AND ${clause}`;
  });

  const rows = (await cancellable(sql`
    SELECT cm.id, cm.platform, cm.channel_id, cm.thread_id, cm.author_name,
           cm.author_entity_id, cm.text, cm.occurred_at
    FROM channel_messages cm
    WHERE cm.organization_id = ${gate.organizationId}
      AND (${pairFilter})
      AND (${termFilter})
    ORDER BY cm.occurred_at DESC
    LIMIT ${limit}
  `, signal)) as Array<{
    id: number | string;
    platform: string;
    channel_id: string;
    thread_id: string | null;
    author_name: string | null;
    author_entity_id: number | string | null;
    text: string;
    occurred_at: Date | null;
  }>;

  return rows.map((r) => ({
    message_id: Number(r.id),
    platform: r.platform,
    channel_id: r.channel_id,
    thread_id: r.thread_id,
    author_name: r.author_name,
    author_entity_id: r.author_entity_id == null ? null : Number(r.author_entity_id),
    text: r.text.length > 500 ? `${r.text.slice(0, 500)}...` : r.text,
    occurred_at: r.occurred_at ? new Date(r.occurred_at).toISOString() : null,
    workspace_slug: workspaceSlug,
  }));
}

export interface RecallContext {
  query: string | null;
  federatedPhrase?: FederatedPhrase;
  signal?: AbortSignal;
  /** The search's deadline (epoch milliseconds), shared by every store. */
  deadlineAt?: number;
  /** Memory-scope filter for events content — the caller-supplied agent_id arg.
   * This is a CONTENT filter (which agent's memory), NOT a gate field; the
   * tenant/principal/calling-agent identity travels on the {@link AuthzScope}. */
  contentAgentId: string | undefined;
  contentLimit: number;
  env?: Env;
  queryEmbedding?: number[];
  /** A shared embedding attempt already failed; report recall as text-only. */
  queryEmbeddingUnavailable?: boolean;
  /** Caller-supplied similarity floor for recalled content (schema 0.0-1.0,
   * default 0.3). Undefined means "use the documented default". */
  minSimilarity?: number;
  /** Exclude workspace-identity audit events (metadata.category='workspace')
   * for non-member readers of public workspaces. */
  excludeWorkspaceAudit?: boolean;
  /** Hide the operational trail from readers outside a public workspace. */
  excludeOperationalTrail?: boolean;
  /** Conjunctive entity scope for `{ entity_id, query }` recall. */
  entityId?: number;
  /** Workspace provenance attached to every returned local row. */
  workspaceSlug: string;
  /**
   * The caller's entity read policy. Recalled content linked to a record it
   * may not read is withheld, and an unreadable type is never named in
   * coverage. Humans pass `[]`.
   */
  readRestrictions: EntityReadRestrictions;
  /**
   * List live source-backed entity types in coverage. Omitted (no discovery)
   * for entity-id reads.
   */
  sourceEntityTypes?: {
    /** An explicit `entity_type` argument narrows discovery to that type. */
    entityType?: string;
  };
}

const MAX_SOURCE_FEEDS_IN_COVERAGE = 10;

async function discoverSourceFeeds(gate: AuthzScope, workspaceSlug: string, lifetime: SearchLifetime) {
  const vis = compileConnectionRowVisibility(gate, 'c');
  const rows = (await boundedQuery(
    getDb(),
    `SELECT f.id AS feed_id, f.feed_key, f.display_name,
            c.slug AS connection_slug, c.connector_key
     FROM feeds f
     JOIN connections c ON c.id = f.connection_id
     WHERE f.organization_id = $1
       AND f.deleted_at IS NULL
       AND f.status = 'active'
       AND c.deleted_at IS NULL
       AND c.status = 'active'
       AND COALESCE((
         SELECT definition.feeds_schema -> f.feed_key -> 'operations'
         FROM connector_definitions definition
         WHERE definition.key = c.connector_key
           AND definition.organization_id = f.organization_id
           -- Same definition selection as readSourceFeed: a pinned artifact may
           -- have no matching definition row after a device-manifest upgrade, so
           -- the active definition for the key remains capability truth.
           AND (
             (f.pinned_version IS NULL AND definition.status = 'active')
             OR (
               f.pinned_version IS NOT NULL
               AND (definition.version = f.pinned_version OR definition.status = 'active')
             )
           )
         ORDER BY (definition.version = f.pinned_version) DESC,
                  (definition.status = 'active') DESC,
                  definition.updated_at DESC,
                  definition.id DESC
         LIMIT 1
       ), '[]'::jsonb) @> '["read"]'::jsonb
       ${vis}
     ORDER BY f.id
     LIMIT ${MAX_SOURCE_FEEDS_IN_COVERAGE + 1}`,
    [gate.organizationId],
    searchReadBounds(lifetime)
  )) as unknown as Array<{
    feed_id: number;
    feed_key: string;
    display_name: string | null;
    connection_slug: string;
    connector_key: string;
  }>;
  return {
    feeds: rows.slice(0, MAX_SOURCE_FEEDS_IN_COVERAGE).map((row) => ({
      ...row,
      feed_id: Number(row.feed_id),
      status: 'not_queried' as const,
      workspace_slug: workspaceSlug,
    })),
    more: rows.length > MAX_SOURCE_FEEDS_IN_COVERAGE,
  };
}

// Response-wide ceiling on live entity-type handoff targets, federated
// searches included (the merge re-applies it across workspaces).
const MAX_SOURCE_ENTITY_TYPES_IN_COVERAGE = 10;
// Discovery is one statement over bounded config tables (entity_types by its
// (organization_id, slug) index, connections by org + slug), so a healthy read
// is single-digit milliseconds. It runs beside recall, whose events scan alone
// usually takes longer, so 250ms never delays a normal search; it only caps
// how long a contended pool can hold the response before the handoff is
// reported `unavailable` instead.
const SOURCE_ENTITY_DISCOVERY_BUDGET_MS = 250;

type SourceEntityTypeDiscovery = { types: SourceEntityTypeCoverage[]; more: boolean };

/**
 * Live source-backed entity types the principal may read, without querying
 * them: no backing SQL, no counts, no connector execution. A type qualifies
 * when its backing connection is active and visible to the principal under the
 * same visibility compiler source-feed discovery uses, and no type-level entity
 * read restriction denies it. Anything else is silently left out.
 */
async function discoverSourceEntityTypes(
  gate: AuthzScope,
  workspaceSlug: string,
  readRestrictions: EntityReadRestrictions,
  options: NonNullable<RecallContext['sourceEntityTypes']>,
  signal?: AbortSignal
): Promise<SourceEntityTypeDiscovery> {
  const { entityType } = options;
  if (readRestrictions.some((rule) => rule.entity_id === null && rule.entity_type_slug === null)) {
    return { types: [], more: false };
  }
  const params: unknown[] = [gate.organizationId];
  const deniedTypes = readRestrictions.flatMap((rule) =>
    rule.entity_id === null && rule.entity_type_slug !== null ? [rule.entity_type_slug] : []
  );
  let filters = '';
  if (deniedTypes.length > 0) {
    params.push(pgTextArray(deniedTypes));
    filters += ` AND et.slug <> ALL($${params.length}::text[])`;
  }
  if (entityType) {
    params.push(entityType);
    filters += ` AND et.slug = $${params.length}`;
  }
  const vis = compileConnectionRowVisibility(gate, 'c');
  const budget = AbortSignal.timeout(SOURCE_ENTITY_DISCOVERY_BUDGET_MS);
  const rows = await boundedQuery<{ slug: string; name: string }>(
    getDb(),
    `SELECT et.slug, et.name
     FROM entity_types et
     WHERE et.organization_id = $1
       AND et.deleted_at IS NULL
       AND et.backing_sql IS NOT NULL
       AND et.backing_source IS NOT NULL
       AND left(et.slug, 1) <> '$'${filters}
       AND EXISTS (
         SELECT 1 FROM connections c
         WHERE c.organization_id = et.organization_id
           AND c.slug = et.backing_source
           AND c.deleted_at IS NULL
           AND c.status = 'active'
           ${vis}
       )
     ORDER BY et.id
     LIMIT ${MAX_SOURCE_ENTITY_TYPES_IN_COVERAGE + 1}`,
    params,
    {
      signal: signal ? AbortSignal.any([signal, budget]) : budget,
      statementTimeoutMs: SOURCE_ENTITY_DISCOVERY_BUDGET_MS,
    }
  );
  return {
    types: rows.slice(0, MAX_SOURCE_ENTITY_TYPES_IN_COVERAGE).map((row) => ({
      workspace_slug: workspaceSlug,
      entity_type: row.slug,
      display_name: row.name,
      status: 'not_queried' as const,
      method: 'entities.list' as const,
      // Query capabilities exist only on the compiled connector runtime: the
      // definition install path persists feeds, actions and auth metadata but
      // not `queryCapabilities`, so stored definition data cannot say whether
      // the source supports `selection.search`. Never infer it from the
      // connector key.
      name_search: 'unknown' as const,
    })),
    more: rows.length > MAX_SOURCE_ENTITY_TYPES_IN_COVERAGE,
  };
}

/**
 * Assemble the coverage facet. `discovered` is the settled result of
 * {@link discoverSourceFeeds}: a rejection degrades discovery to `unavailable`
 * rather than failing the search, since coverage is metadata about the answer,
 * not the answer. `entityTypes`, when discovery ran, follows the same rule:
 * a rejection or timeout reports `unavailable`, never an empty list, and an
 * overflow reports `partial`.
 */
function buildCoverage(
  workspaceSlug: string,
  local_sources: SearchCoverage['local_sources'],
  discovered: PromiseSettledResult<Awaited<ReturnType<typeof discoverSourceFeeds>>>,
  localRecallPartial = false,
  queryEmbeddingUnavailable = false,
  entityTypes?: PromiseSettledResult<SourceEntityTypeDiscovery>
): SearchCoverage {
  const reason = queryEmbeddingUnavailable
    ? ({ reason: 'query_embedding_unavailable' } as const)
    : {};
  if (discovered.status === 'rejected') {
    logger.warn(
      `[search] source feed coverage lookup failed: ${getErrorMessage(discovered.reason)}`
    );
  }
  if (entityTypes?.status === 'rejected') {
    logger.warn(
      `[search] source entity type coverage lookup failed: ${getErrorMessage(entityTypes.reason)}`
    );
  }
  const sourceEntityFields: Pick<
    SearchCoverage,
    'source_entity_types' | 'source_entity_discovery' | 'more_source_entity_types'
  > = !entityTypes
    ? {}
    : entityTypes.status === 'rejected'
      ? { source_entity_types: [], source_entity_discovery: 'unavailable', more_source_entity_types: false }
      : {
          source_entity_types: entityTypes.value.types,
          source_entity_discovery: entityTypes.value.more ? 'partial' : 'complete',
          more_source_entity_types: entityTypes.value.more,
        };
  const partial =
    localRecallPartial ||
    queryEmbeddingUnavailable ||
    discovered.status === 'rejected' ||
    sourceEntityFields.source_entity_discovery === 'unavailable';
  return {
    scope: 'current_workspace',
    status: partial ? 'partial' : 'complete',
    ...reason,
    workspace_slug: workspaceSlug,
    local_sources,
    source_queried: false,
    source_feed_discovery: discovered.status === 'rejected' ? 'unavailable' : 'complete',
    source_feeds: discovered.status === 'rejected' ? [] : discovered.value.feeds,
    more_source_feeds: discovered.status === 'rejected' ? false : discovered.value.more,
    ...sourceEntityFields,
  };
}

async function coverageForLocalSources(
  gate: AuthzScope,
  workspaceSlug: string,
  local_sources: SearchCoverage['local_sources'],
  lifetime: SearchLifetime
): Promise<SearchCoverage> {
  const [discovered] = await Promise.allSettled([discoverSourceFeeds(gate, workspaceSlug, lifetime)]);
  return buildCoverage(workspaceSlug, local_sources, discovered);
}

type SemanticPendingCoverage = Pick<SearchCoverage, 'semantic_pending' | 'semantic_pending_capped'>;

const SEMANTIC_PENDING_LIMIT = 1_000;
const SEMANTIC_PENDING_TIMEOUT_MS = 200;

function semanticPendingFieldsFrom(coverage?: SemanticPendingCoverage): SemanticPendingCoverage {
  return coverage?.semantic_pending === undefined ? {} : {
    semantic_pending: coverage.semantic_pending,
    semantic_pending_capped: coverage.semantic_pending_capped,
  };
}

/** Bound the count to queued work. Publish it only after the current model's history is reconciled. */
async function countSemanticPending(gate: AuthzScope, ctx: RecallContext): Promise<SemanticPendingCoverage> {
  if (!ctx.sourceEntityTypes) return {};
  const restrictions = ctx.readRestrictions;
  const model = getConfiguredEmbeddingModel();
  const params: unknown[] = [gate.organizationId, model, ctx.contentAgentId ?? null];
  const visibility = buildConnectionVisibilityClause({
    organizationId: gate.organizationId,
    userId: gate.principal,
    personalMemoryPrincipal: gate.personalMemoryPrincipal,
    excludeWorkspaceAudit: ctx.excludeWorkspaceAudit,
    baseParamIndex: params.length + 1,
  });
  params.push(...visibility.params);
  const entityPredicate = ctx.entityId == null ? '' : `AND ${entityLinkMatchSql(`$${params.push(ctx.entityId)}::bigint`)}`;
  const readPredicate = eventReadPolicySql(restrictions, 'f', params);
  const timeout = AbortSignal.timeout(SEMANTIC_PENDING_TIMEOUT_MS);
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
  // LIMIT inside the lateral lookup keeps the workspace queue on the outside
  // of the join. Stale statistics can otherwise put all historical events first.
  // It also fences the lookup so its only predicate is the primary key: with
  // the filters inside, fresh queued rows led the planner to probe
  // idx_events_live_org_agent, walking the agent's live rows per queued row.
  try {
    const [row] = await boundedQuery<{ count: number }>(getDb(), `
      SELECT (SELECT count(*)::int FROM (
        SELECT 1 FROM event_embedding_outbox q
        CROSS JOIN LATERAL (
          SELECT e.* FROM events e
          WHERE e.id = q.event_id AND e.organization_id = q.organization_id
          LIMIT 1
        ) f
        WHERE q.organization_id = $1
          AND f.superseded_by IS NULL
          AND ($3::text IS NULL OR f.metadata->>'agent_id' = $3::text)
          AND ${embeddableEventSql('f')}
          AND ${needsEmbeddingSql('f', model)}
          AND ${INTERNAL_OPS_EXCLUSION_SQL}
          AND ${RECALL_BOOKKEEPING_EXCLUSION_SQL}
          ${ctx.excludeOperationalTrail ? `AND ${operationalTrailExclusionSql('f')}` : ''}
          AND ${readPredicate}
          ${visibility.sql}
          ${entityPredicate}
        ORDER BY q.next_attempt_at, q.enqueued_at, q.event_id
        LIMIT ${SEMANTIC_PENDING_LIMIT + 1}
      ) visible) AS count
      FROM event_embedding_reconcile
      WHERE embedding_model = $2 AND completed_at IS NOT NULL
    `, params, { signal, statementTimeoutMs: SEMANTIC_PENDING_TIMEOUT_MS });
    return row ? {
      semantic_pending: Math.min(row.count, SEMANTIC_PENDING_LIMIT),
      semantic_pending_capped: row.count > SEMANTIC_PENDING_LIMIT,
    } : {};
  } catch {
    return {};
  }
}

/**
 * Report a local store that failed while the search still answered from the
 * rest. The caller gets partial coverage and no error reaches a span, so this
 * error-level record is the only thing that makes the lost recall an issue.
 * It groups on structure alone (the store, the error's class and its SQLSTATE
 * or code) under a fixed message, as `scriptFailureTelemetry` does. Describing
 * the raw error would group on Postgres's wording instead: a recall query runs
 * through `unsafe`, whose stack holds no frame of ours to group by.
 */
function reportLocalRecallFailure(
  gate: AuthzScope,
  store: 'events' | 'conversation' | 'entities',
  reason: unknown
): void {
  const { name, code } = (reason ?? {}) as { name?: unknown; code?: unknown };
  const report = describeError(
    { name, code, message: `Local ${store} recall failed` },
    { scope: `search_memory ${store} recall` }
  );
  logger.error(
    { organization_id: gate.organizationId, ...errorReportLogFields(report) },
    `[search] local ${store} recall failed (pg_code=${report.code ?? 'none'}): ${getErrorMessage(reason)}`
  );
}

/** Search local stores only. Source-backed feeds are enumerated in coverage but
 * never queried implicitly; each local store fails independently. */
export async function gatherLocalRecall(
  gate: AuthzScope,
  ctx: RecallContext
): Promise<Partial<UnifiedSearchResult>> {
  // Transcript rows have no entity_ids, so an entity-scoped query cannot
  // truthfully include them. Treat `{ entity_id, query }` as conjunctive.
  const shouldSearchConversation = Boolean(ctx.query && gate.agentId && ctx.entityId == null);
  const deadlineAt = ctx.deadlineAt ?? Date.now() + SEARCH_DEADLINE_MS;
  const lifetime: SearchLifetime = { abortSignal: ctx.signal, deadlineAt };
  // The bounded reads stop themselves. This also releases an arm that is held
  // up by one of its small unbounded lookups.
  const { signal } = searchReadBounds(lifetime);
  const contentPromise = fetchContentSnippets(
    gate,
    ctx.workspaceSlug,
    ctx.query,
    ctx.contentLimit,
    ctx.readRestrictions,
    ctx.env,
    ctx.queryEmbedding,
    ctx.contentAgentId,
    ctx.minSimilarity,
    ctx.excludeWorkspaceAudit,
    ctx.excludeOperationalTrail,
    ctx.entityId,
    ctx.signal,
    ctx.federatedPhrase,
    deadlineAt
  );
  const conversationPromise = shouldSearchConversation
    ? fetchConversationSnippets(gate, ctx.workspaceSlug, ctx.query as string, ctx.contentLimit, lifetime)
    : Promise.resolve(null);
  const coveragePromise = discoverSourceFeeds(gate, ctx.workspaceSlug, lifetime);
  // Entity-scoped recall is an id read: it names no live type to hand off.
  const sourceEntityTypesPromise =
    ctx.sourceEntityTypes && ctx.entityId == null
      ? discoverSourceEntityTypes(gate, ctx.workspaceSlug, ctx.readRestrictions, ctx.sourceEntityTypes, ctx.signal)
      : null;
  const [contentResult, conversationResult, sourceFeedsResult, sourceEntityTypesResult, semanticPending] =
    await Promise.allSettled([
      raceAbort(contentPromise, signal),
      conversationPromise,
      coveragePromise,
      sourceEntityTypesPromise,
      countSemanticPending(gate, ctx),
    ]);
  ctx.signal?.throwIfAborted();

  const result: Partial<UnifiedSearchResult> = {};
  const local_sources: SearchCoverage['local_sources'] = [];
  let localRecallPartial = false;
  let queryEmbeddingUnavailable = ctx.queryEmbeddingUnavailable === true;
  if (contentResult.status === 'fulfilled') {
    result.content = contentResult.value.snippets;
    queryEmbeddingUnavailable ||= contentResult.value.queryEmbeddingUnavailable;
    localRecallPartial = contentResult.value.partialRecall;
    local_sources.push('events');
  } else {
    localRecallPartial = true;
    reportLocalRecallFailure(gate, 'events', contentResult.reason);
  }
  if (shouldSearchConversation && conversationResult.status === 'fulfilled') {
    local_sources.push('channel_messages');
    if (conversationResult.value && conversationResult.value.length > 0) {
      result.conversation_messages = conversationResult.value;
    }
  } else if (conversationResult.status === 'rejected') {
    localRecallPartial = true;
    reportLocalRecallFailure(gate, 'conversation', conversationResult.reason);
  }

  result.coverage = buildCoverage(
    ctx.workspaceSlug,
    local_sources,
    sourceFeedsResult,
    localRecallPartial,
    queryEmbeddingUnavailable,
    sourceEntityTypesPromise
      ? (sourceEntityTypesResult as PromiseSettledResult<SourceEntityTypeDiscovery>)
      : undefined
  );
  if (contentResult.status === 'fulfilled' && semanticPending.status === 'fulfilled') {
    Object.assign(result.coverage, semanticPending.value);
  }
  return result;
}

export const search = withValidatedArgs('search_memory', SearchSchema, searchImpl);

/** A search needs something to search for: a query, an entity id or an embedding. */
function requireSearchSubject(args: SearchArgs): void {
  if (!args.query && !args.entity_id && !args.query_embedding?.length) {
    throw new ToolUserError('Must provide either query, entity_id, or query_embedding', 400);
  }
}

/** What the entity lookup answered. `partial` means a part of it could not be read. */
interface EntityLookup {
  result: UnifiedSearchResult | null;
  partial: boolean;
}

/**
 * Settle the entity lookup beside recall, like any other local store. A failed
 * or late lookup leaves what recall found and marks its coverage partial. When
 * entities were the only store asked, its failure is the answer.
 */
async function settleEntityLookup(
  ctx: ToolContext,
  gate: AuthzScope,
  workspaceSlug: string,
  lookup: Promise<EntityLookup>,
  recalling: Promise<Partial<UnifiedSearchResult>>
): Promise<{ entities: UnifiedSearchResult | null; recall: Partial<UnifiedSearchResult> }> {
  const [found, recalled] = await Promise.allSettled([
    raceAbort(lookup, searchReadBounds(ctx).signal),
    recalling,
  ]);
  ctx.abortSignal?.throwIfAborted();
  if (recalled.status === 'rejected') throw recalled.reason;
  const recall = recalled.value;
  if (found.status === 'rejected') {
    if (!recall.coverage) throw found.reason;
    reportLocalRecallFailure(gate, 'entities', found.reason);
  }
  const { result, partial } =
    found.status === 'fulfilled' ? found.value : { result: null, partial: true };
  if (partial) {
    const coverage =
      recall.coverage ?? (await coverageForLocalSources(gate, workspaceSlug, [], ctx));
    recall.coverage = { ...coverage, status: 'partial' };
  }
  return { entities: result, recall };
}

async function searchImpl(
  args: SearchArgs,
  env: Env,
  ctx: AccountToolContext
): Promise<UnifiedSearchResult> {
  const deadlineAt = Math.min(
    ctx.deadlineAt ?? Number.POSITIVE_INFINITY,
    Date.now() + SEARCH_DEADLINE_MS
  );
  // Every store answers or gives up by the deadline. This releases the caller
  // when a read before or after them (grants, guardrails, read policy) hangs.
  const { signal } = readBoundsUntil(deadlineAt + SEARCH_ANSWER_GRACE_MS, ctx.abortSignal);
  try {
    return await raceAbort(searchBeforeDeadline(args, env, { ...ctx, deadlineAt }), signal);
  } catch (error) {
    ctx.abortSignal?.throwIfAborted();
    if (error instanceof DOMException && error.name === 'TimeoutError') throw searchTimedOut();
    throw error;
  }
}

async function searchBeforeDeadline(
  args: SearchArgs,
  env: Env,
  ctx: AccountToolContext & { deadlineAt: number }
): Promise<UnifiedSearchResult> {
  // Federation is deliberately narrower than "OAuth can address another
  // org". Only a DIRECT search call on bare `/mcp` receives this bit from the
  // request boundary; scoped endpoints, PAT/session calls, agent/Automation
  // runs, and nested SDK calls stay on their existing single-workspace path.
  if (
    !ctx.directSearchFederation ||
    ctx.agentId ||
    ctx.actingAutomationId ||
    ctx.headlessResult
  ) {
    // A chat turn that reaches its sender's workspaces may name one; the
    // selection re-reads the sender's membership there. Unqualified search
    // stays in the turn's own workspace.
    const workspaceCtx =
      ctx.chatSenderReach && args.workspace?.trim()
        ? await resolveCrossOrgToolContext(args.workspace, ctx).catch((error: unknown) => {
            if (error instanceof CrossOrgAccessDenied) throw workspaceUnavailable();
            throw error;
          })
        : requireWorkspaceContext(ctx);
    const target = await resolveSingleWorkspace(args, workspaceCtx);
    const result = await searchWorkspaceImpl(args, env, workspaceCtx, {
      workspaceSlug: target.workspaceSlug,
      coverageScope: target.scope,
    });
    if (workspaceCtx.organizationId !== ctx.organizationId) {
      recordWorkspaceActivity(ctx, workspaceCtx.organizationId, 'search');
    }
    return result;
  }

  // Refuse an empty search before the fan-out: every shard would reject it,
  // and the merge reports an all-rejected fan-out as a 503 outage.
  requireSearchSubject(args);
  const targets = await resolveFederatedTargets(args, ctx);
  if (targets.length === 0) {
    return emptyResult({
      ...(args.title?.trim() ? { title: args.title.trim() } : {}),
      suggestion: 'No accessible workspaces are granted to this connection.',
    });
  }
  // Every workspace this search reads runs its inbound guardrails first; a
  // block in any of them refuses the call rather than silently narrowing it.
  await Promise.all(
    targets.map((target) =>
      enforceInboundPreToolGuardrails({ ...ctx, organizationId: target.id, memberRole: target.role })
    )
  );
  const sharedEmbedding = await sharedRecallEmbedding(args, env, ctx);

  // A narrowed direct search is still routed through the grant resolver, but
  // does not need aggregation. This preserves the mature single-workspace
  // response while labeling its coverage as explicitly selected.
  if (targets.length === 1 && args.workspace) {
    const target = targets[0];
    const result = await searchWorkspaceImpl(
      args,
      env,
      {
        ...ctx,
        organizationId: target.id,
        memberRole: target.role,
        allowCrossOrg: false,
        directSearchFederation: false,
      },
      {
        workspaceSlug: target.slug,
        recallQueryEmbedding: sharedEmbedding.embedding,
        preventShardEmbeddingGeneration: sharedEmbedding.attempted,
        queryEmbeddingUnavailable: sharedEmbedding.attempted && !sharedEmbedding.embedding,
        coverageScope: 'selected_workspace',
      }
    );
    recordWorkspaceActivity(ctx, target.id, 'search');
    return result;
  }

  // An explicit public entity is global reference data, so resolve it once.
  // Every granted workspace may then search only its own events for
  // that already-authorized id without repeatedly querying the public catalog.
  const publicEntity =
    args.entity_id && (args.include_public_catalogs ?? true)
      ? await resolveEntityById(args.entity_id, null, true, [], ctx)
      : null;

  // Short, common literals are likely to fill the shared window. Keep those
  // on the per-workspace path, with no speculative query ahead of it.
  const phrase = args.query?.trim();
  const federatedPhrase = targets.length > 1 && phrase && phrase.length >= 16
    ? new FederatedPhrase(phrase, targets.map(target => target.id), ctx.abortSignal)
    : undefined;
  const settled = await settleWithConcurrency(
    targets,
    FEDERATED_SEARCH_CONCURRENCY,
    async (target, index) => {
      // Too late to read anything: report the workspace as not searched.
      if (Date.now() >= ctx.deadlineAt) throw searchTimedOut();
      return searchWorkspaceImpl(
        {
          ...args,
          // Public catalogs are global reference data. Query them on exactly
          // one shard, then stable-id dedupe with the workspace-local results.
          include_public_catalogs: args.entity_id
            ? false
            : index === 0
              ? (args.include_public_catalogs ?? true)
              : false,
        },
        env,
        {
          ...ctx,
          organizationId: target.id,
          memberRole: target.role,
          allowCrossOrg: false,
          directSearchFederation: false,
        },
        {
          workspaceSlug: target.slug,
          federatedPhrase,
          recallQueryEmbedding: sharedEmbedding.embedding,
          preventShardEmbeddingGeneration: sharedEmbedding.attempted,
          queryEmbeddingUnavailable: sharedEmbedding.attempted && !sharedEmbedding.embedding,
          ...(index === 0 && publicEntity ? { preResolvedEntity: publicEntity } : {}),
          ...(publicEntity ? { authorizedEntityId: args.entity_id } : {}),
          coverageScope: 'all_granted',
        }
      );
    }
  );
  ctx.abortSignal?.throwIfAborted();

  settled.forEach((item, index) => {
    // Recent lists a federated search only in the workspaces it found
    // something in; every granted workspace is searched, most return nothing.
    if (item.status === 'fulfilled' && hasSearchHits(item.value)) {
      recordWorkspaceActivity(ctx, targets[index].id, 'search');
    }
  });
  for (const item of settled) {
    if (item.status === 'rejected') {
      // The response exposes only a sanitized availability state. Full errors
      // remain server-side, where they are actionable without becoming a
      // cross-workspace data side channel.
      logger.warn({ err: getErrorMessage(item.reason) }, '[search] workspace shard failed');
    }
  }
  const ranked = rankFederatedMatches(fulfilledShards(settled));
  const tie = crossWorkspaceTopTie(ranked);
  // Same-record guidance describes the matches; without it they still stand.
  const { resolutionInputs, sameKeyRecords } = await raceAbort(
    loadSameRecordEvidence(ranked[0], tie, targets, ctx),
    searchReadBounds(ctx).signal
  ).catch((error: unknown) => {
    ctx.abortSignal?.throwIfAborted();
    logger.warn({ err: getErrorMessage(error) }, '[search] same-record guidance unavailable');
    return { resolutionInputs: undefined, sameKeyRecords: null };
  });
  // Probe only when every shard came back empty and complete; any hit makes the
  // first-source guidance moot, and a partial search says to retry instead.
  const noVisibleConnections =
    settled.every(
      (item) =>
        item.status === 'fulfilled' &&
        !hasSearchHits(item.value) &&
        item.value.coverage?.status !== 'partial'
    ) &&
    (await hasNoVisibleConnections(
      authzScopeFromToolContext({ ...ctx, organizationId: targets[0].id }),
      targets.map((target) => target.id)
    ));
  return mergeFederatedSearchResults(
    args,
    targets,
    settled,
    guidanceAccessTier(ctx, highestGrantedRole(targets)),
    resolutionInputs,
    sameKeyRecords,
    noVisibleConnections
  );
}

/** What the merge needs to name records that are the same across workspaces. */
async function loadSameRecordEvidence(
  top: Entity | undefined,
  tie: readonly Entity[],
  targets: readonly GrantedMemberWorkspace[],
  ctx: AccountToolContext
): Promise<{ resolutionInputs: Map<number, ResolutionInput>; sameKeyRecords: ResolutionRecord[] }> {
  const resolutionInputs = await loadResolutionInputs(
    [...new Set([...(top ? [top.id] : []), ...tie.map((match) => match.id)])]
  );
  const sameKeyRecords = await findSameKeyRecords(
    top,
    top ? resolutionInputs.get(top.id) : undefined,
    targets,
    ctx
  );
  const keyedInputs = await loadResolutionInputs(
    sameKeyRecords.map((record) => record.id).filter((id) => !resolutionInputs.has(id))
  );
  return { resolutionInputs: new Map([...resolutionInputs, ...keyedInputs]), sameKeyRecords };
}

/**
 * Drop entity hits the acting agent/automation is not allowed to read. Humans skip.
 * Default entity read is auto (unrestricted); a type-scoped deny removes those
 * results so search can't leak around manage_entity get/list.
 */
async function filterEntitiesByReadPolicy<T extends { id?: number | string; entity_type: string }>(
  ctx: ToolContext,
  entities: T[],
  readRestrictions?: EntityReadRestrictions,
): Promise<T[]> {
  if (entities.length === 0 || !ctx.organizationId) return entities;
  const db = getDb();
  const restrictions = readRestrictions ?? await entityReadRestrictions(db, ctx);
  const scoped = entities.filter(entity => !restrictions.some(rule => rule.entity_id === null &&
    (rule.entity_type_slug === null || rule.entity_type_slug === entity.entity_type)));
  const records = scoped.filter((entity): entity is T & { id: number | string } => entity.id !== undefined);
  const allowed = new Set((await filterEntityReadRows(db, records, restrictions)).map(row => Number(row.id)));
  return scoped.filter(entity => entity.id === undefined || allowed.has(Number(entity.id)));
}

async function searchWorkspaceImpl(
  args: SearchArgs,
  env: Env,
  ctx: ToolContext,
  execution: WorkspaceSearchExecution
): Promise<UnifiedSearchResult> {
  // SDK delegates (`client.knowledge.search`) skip `checkToolAccess`, so
  // re-enforce the mcp:read scope here — but only for MCP token callers
  // (oauth/pat). Session/anonymous/system callers carry no MCP scope dimension
  // (they're gated by member role + public-readability at the query level), which
  // mirrors how extractAuthContext assigns scopes: real scopes for oauth/pat, a
  // not-applicable sentinel otherwise.
  const isMcpTokenCaller = ctx.tokenType === 'oauth' || ctx.tokenType === 'pat';
  if (isMcpTokenCaller && !hasRequiredMcpScope('read', ctx.scopes)) {
    throw withAccessRemedy(
      new ToolUserError(await workspaceScopeDenialMessage(ctx, 'search_memory', 'read'), 403),
      scopeRemedy(ctx, 'read')
    );
  }

  const title = args.title?.trim() || undefined;
  const workspaceSlug = execution.workspaceSlug;

  const includeContent = args.include_content ?? true;
  const contentLimit = Math.min(args.content_limit ?? 5, 50);

  if (!ctx.organizationId) {
    return emptyResult({
      ...(title ? { title } : {}),
      suggestion: 'No accessible entities found in this workspace scope',
    });
  }

  requireSearchSubject(args);

  const readRestrictions = await raceAbort(
    entityReadRestrictions(getDb(), ctx),
    searchReadBounds(ctx).signal
  );

  // Type-scoped search: fail closed before querying when the agent can't read that type.
  if (args.entity_type) {
    const probe = await filterEntitiesByReadPolicy(ctx, [{ entity_type: args.entity_type }], readRestrictions);
    if (probe.length === 0) {
      throw new ToolUserError(
        `Policy denies reading entities of type '${args.entity_type}' for this principal.`,
        403
      );
    }
  }

  const connectionScope: AuthzScope = authzScopeFromToolContext(ctx);
  const eventRead: EventReadScope = { ...(await eventReadScopeFromToolContext(getDb(), ctx)), restrictions: readRestrictions };

  // Preserve compatibility with reviewer prompts and user language such as
  // "open memory 1234". The public schema already accepts a query string,
  // so this server-side exact-read fast path fixes existing clients without a
  // metadata rescan. The canonical knowledge reader enforces tenant, connector,
  // entity-policy, and supersede-chain visibility before anything is returned.
  const exactContentId = includeContent && !args.entity_id ? parseExactContentId(args.query) : null;
  const exactContent =
    exactContentId === null
      ? null
      : await recallExactContentId(exactContentId, env, ctx, workspaceSlug);
  if (exactContent) {
    const result = title && !exactContent.title ? { ...exactContent, title } : exactContent;
    const withCoverage = withRecall(result, {
      coverage: await coverageForLocalSources(connectionScope, workspaceSlug, ['events'], ctx),
    });
    if (withCoverage.coverage) {
      withCoverage.coverage.scope = execution.coverageScope ?? 'current_workspace';
    }
    return withCoverage;
  }
  if (exactContentId !== null) {
    // Exact syntax is an exact read, even when the row is missing or outside
    // this workspace's visibility boundary. Never reinterpret `event 123` as
    // semantic text and accidentally return unrelated recall. The outward
    // shape deliberately does not distinguish missing from inaccessible.
    const result = emptyResult({
      ...(title ? { title } : {}),
      suggestion:
        `No readable memory record matches id ${exactContentId} in this workspace. ` +
        'To run a text search instead, add words around the number.',
    });
    return applyCoverageScope(
      withRecall(result, {
        coverage: await coverageForLocalSources(connectionScope, workspaceSlug, ['events'], ctx),
      }),
      execution
    );
  }

  // Helper to run content search in parallel. Runs when we have either a text
  // query or a pre-computed embedding — forwarding the embedding lets the
  // content layer skip regenerating it from text.
  const hasContentSignal = Boolean(args.query || args.query_embedding?.length);
  // The caller's bound agent (from auth context) scopes recall by default; an
  // explicit `agent_id` arg is still honored for server-internal cross-agent
  // recall, but is no longer advertised to clients (see PublicSearchSchema).
  // NOTE: deliberately NOT reading `metadata_filter.agent_id` — `metadata_filter`
  // is on the public schema, so honoring it would re-expose the very footgun
  // `PublicSearchSchema` hides.
  const agentIdScope = args.agent_id ?? ctx.agentId ?? undefined;
  // Channel recall is fenced to the CALLING agent's own bindings (ctx.agentId),
  // never a caller-supplied filter — that's the tenant boundary for transcript
  // rows, which have no agent_id of their own. Local stores fail independently.
  const recallFor = (entityId?: number): Promise<Partial<UnifiedSearchResult>> =>
    includeContent && hasContentSignal
      ? gatherLocalRecall(connectionScope, {
          query: args.query ?? null,
          signal: ctx.abortSignal,
          deadlineAt: ctx.deadlineAt,
          federatedPhrase: execution.federatedPhrase,
          contentAgentId: agentIdScope,
          contentLimit,
          // Federation owns the single embedding attempt. When it already ran
          // (successfully or not), omit the service env so content-search does
          // not retry independently on every shard after a shared failure.
          env: execution.preventShardEmbeddingGeneration ? undefined : env,
          // Explicit caller vectors retain their entity-ranking semantics;
          // federation's shared vector is recall-only so enabling federation
          // cannot silently change fuzzy entity ranking/default limits.
          queryEmbedding: args.query_embedding ?? execution.recallQueryEmbedding,
          queryEmbeddingUnavailable: execution.queryEmbeddingUnavailable,
          minSimilarity: args.min_similarity,
          entityId,
          workspaceSlug,
          // Workspace-identity audit events record member/invitation
          // lifecycle; only owners/admins and in-process system contexts may
          // recall them (ordinary members do not see another member's
          // invitation lifecycle — the $member read policy reserves that for
          // owner/admin).
          excludeWorkspaceAudit: !canReadWorkspaceIdentity(ctx),
          excludeOperationalTrail: isPublicReader(ctx),
          readRestrictions,
          sourceEntityTypes: args.entity_type ? { entityType: args.entity_type } : {},
        })
      : Promise.resolve({});
  // ========================================
  // ID-BASED LOOKUP (highest priority)
  // ========================================

  if (args.entity_id) {
    // Resolve and authorize the entity BEFORE starting recall. Starting an
    // org-wide recall in parallel here used to return unrelated content even
    // when the requested entity was absent/inaccessible. Only this keyed read
    // comes first: the entity's activity counts can be slow, so they load
    // beside recall.
    const entity =
      (await resolveEntityById(
        args.entity_id,
        ctx.organizationId,
        args.include_public_catalogs ?? true,
        readRestrictions,
        ctx
      )) ?? execution.preResolvedEntity ?? null;
    if (entity) {
      // $member entities follow the manage_entity read policy, not the agent
      // read policy: invisible member rows fail closed here (no entity, no
      // recall) instead of flowing into formatEntityResult.
      if (
        entity.entity_type === MEMBER_ENTITY_TYPE_SLUG &&
        (entity.organization_id !== ctx.organizationId || !canSeeMemberList(memberReadRole(ctx)))
      ) {
        return emptyResult({
          ...(title ? { title } : {}),
          entity_type: entity.entity_type,
          suggestion: entityIdNotFoundSuggestion(args.entity_id),
        });
      }
      const readable = await filterEntitiesByReadPolicy(ctx, [entity], readRestrictions);
      if (readable.length === 0) {
        return emptyResult({
          ...(title ? { title } : {}),
          entity_type: entity.entity_type,
          suggestion: `Entity with ID ${args.entity_id} is not readable under this agent's entity read policy`,
        });
      }
      const lookupEntity = async (): Promise<EntityLookup> =>
        formatEntityResult(
          await fetchEntityById(entity, eventRead, ctx),
          args, ctx, eventRead
        );
      const { entities, recall } = await settleEntityLookup(
        ctx, connectionScope, workspaceSlug, lookupEntity(), recallFor(args.entity_id)
      );
      return applyCoverageScope(
        withRecall(
          // The entity exists; reading it in full failed or ran out of time.
          entities ??
            emptyResult({
              ...(title ? { title } : {}),
              entity_type: entity.entity_type,
              discovery_status: 'complete',
            }),
          recall
        ),
        execution
      );
    }
    if (execution.authorizedEntityId === args.entity_id) {
      // The public entity was authorized once above. This shard contributes
      // only strictly workspace-scoped recall; it does not re-query or format
      // the public catalog entity.
      return applyCoverageScope(
        withRecall(
          emptyResult({
            ...(title ? { title } : {}),
            entity_type: args.entity_type || null,
          }),
          await recallFor(args.entity_id)
        ),
        execution
      );
    }
    return emptyResult({
      ...(title ? { title } : {}),
      entity_type: args.entity_type || null,
      suggestion: entityIdNotFoundSuggestion(args.entity_id),
    });
  }

  // ========================================
  // TIER 1 CACHE: Name-based search
  // ========================================

  // Truncate query for search — long texts break websearch_to_tsquery and don't improve results
  const query = args.query ? args.query.slice(0, 200).trim() || null : null;
  if (!query && !args.query_embedding?.length) {
    throw new ToolUserError('Must provide a query or query_embedding', 400);
  }

  logger.info(
    `[search] Querying entities for "${query ?? '(vector)'}" (entity_type=${args.entity_type}, fuzzy=${args.fuzzy}, has_embedding=${!!args.query_embedding})`
  );

  const lookupEntities = async (): Promise<EntityLookup> => {
    // Matching a member on an email the response redacts confirms that email, so
    // callers who cannot read member emails match members by name only.
    const hiddenMemberEmailField = canSeeMemberEmail(memberReadRole(ctx))
      ? null
      : resolveMemberSchemaFieldsFromSchema(
          args.metadata_filter ? await loadMemberMetadataSchema(ctx.organizationId) : null
        ).emailField;
    const rows = await queryEntities(
      query, args, env, eventRead, hiddenMemberEmailField, ctx
    );
    const readable = await filterEntitiesByReadPolicy(ctx, [...rows], readRestrictions);
    return readable.length > 0
      ? formatEntityResult(readable, args, ctx, eventRead)
      : { result: null, partial: false };
  };

  const { entities, recall } = await settleEntityLookup(
    ctx, connectionScope, workspaceSlug, lookupEntities(), recallFor()
  );
  if (entities) return applyCoverageScope(withRecall(entities, recall), execution);

  // ========================================
  // NOT FOUND (or recall-only hit)
  // ========================================
  const hasRecallHits =
    (recall.content != null && recall.content.length > 0) ||
    (recall.conversation_messages != null && recall.conversation_messages.length > 0);

  if (hasRecallHits) {
    logger.info(`[search] Recalled memory hits for "${query}" with no entity match`);
  } else if (recall.coverage?.status !== 'partial') {
    logger.info(`[search] No matches found for "${query}" in existing database`);
  }

  // A federated shard's suggestion is replaced by the merge, which runs its
  // own probe across every granted workspace.
  const suggestionText = hasRecallHits
    ? 'No matching entities found, but related memory content was recalled below.'
    : buildEmptySearchSuggestion(
        query,
        args,
        recall.coverage,
        guidanceAccessTier(ctx),
        execution.coverageScope !== 'all_granted' &&
          recall.coverage?.status !== 'partial' &&
          (await hasNoVisibleConnections(connectionScope, [ctx.organizationId]))
      );

  const result = withRecall(
    emptyResult({
      ...(title ? { title } : {}),
      discovery_status: hasRecallHits ? 'complete' : 'not_found',
      suggestion: suggestionText,
    }),
    recall
  );
  return applyCoverageScope(result, execution);
}

// ============================================
// Query Helper Functions
// ============================================

// Build the entity SELECT projection. The count subqueries (events,
// connections, automations, children) are tenant-private operational data:
// running them globally for a public-catalog entity would leak other
// tenants' activity volumes through aggregate counts. Each count is
// gated on `e.organization_id = $callerOrg` so we return zeros for
// cross-org rows. Connection counts additionally apply per-user visibility.
function entitySelectColumns(callerOrgParamIdx: number, scope: AuthzScope, readableSql: string, childReadPredicate = 'TRUE'): string {
  const ownOrg = `e.organization_id = $${callerOrgParamIdx}`;
  const connectionVisibility = compileConnectionRowVisibility(scope, 'cn');
  return `
  e.id, e.organization_id, e.name, et.slug AS entity_type, e.slug, e.metadata, pe.id AS parent_id,
  pe.name as parent_name, pe.slug as parent_slug, pet.slug as parent_entity_type,
  CASE WHEN ${ownOrg} THEN
    COALESCE((
      SELECT COUNT(*) FROM (
        SELECT 1 FROM current_event_records ev
        WHERE ${entityLinkMatchSql('e.id::bigint', 'ev')}
          AND ev.organization_id = e.organization_id ${readableSql}
        LIMIT ${CONTENT_COUNT_PROBE_LIMIT}
      ) content_probe
    ), 0)
  ELSE 0 END as content_count,
  CASE WHEN ${ownOrg} THEN
    COALESCE((
      SELECT COUNT(DISTINCT cn.connector_key)
      FROM feeds f
      JOIN connections cn ON cn.id = f.connection_id
      WHERE e.id = ANY(f.entity_ids)
        AND f.organization_id = e.organization_id
        AND cn.organization_id = e.organization_id
        AND f.deleted_at IS NULL
        AND cn.deleted_at IS NULL
        ${connectionVisibility}
    ), 0)
  ELSE 0 END as connection_count,
  CASE WHEN ${ownOrg} THEN
    COALESCE((
      SELECT COUNT(DISTINCT cn.connector_key)
      FROM feeds f
      JOIN connections cn ON cn.id = f.connection_id
      WHERE e.id = ANY(f.entity_ids)
        AND f.organization_id = e.organization_id
        AND cn.organization_id = e.organization_id
        AND f.deleted_at IS NULL
        AND cn.deleted_at IS NULL
        ${connectionVisibility}
        AND cn.status = 'active'
    ), 0)
  ELSE 0 END as active_connection_count,
  CASE WHEN ${ownOrg} THEN
    COALESCE((SELECT COUNT(*) FROM entities c WHERE c.parent_id = e.id AND c.organization_id = e.organization_id AND ${childReadPredicate}), 0)
  ELSE 0 END as children_count,
  CASE WHEN ${ownOrg} THEN
    COALESCE((SELECT COUNT(*) FROM automations i WHERE e.id = ANY(i.entity_ids) AND i.organization_id = e.organization_id), 0)
  ELSE 0 END as automation_count`;
}

const entityJoinsSql = (parentReadPredicate = 'TRUE') => `
  FROM entities e
  JOIN entity_types et ON et.id = e.entity_type_id
  LEFT JOIN entities pe ON e.parent_id = pe.id AND ${parentReadPredicate}
  LEFT JOIN entity_types pet ON pet.id = pe.entity_type_id`;

/**
 * Case-folded text for comparing names. The cluster's C locale folds ASCII only,
 * so `LOWER` alone leaves `Çağrı` and `ДОГОВОР` as typed. Turkish writes the
 * capital of `ı` as `I`, which folds to `i`.
 */
function foldedSql(text: string): string {
  return `TRANSLATE(LOWER(${text} COLLATE pg_c_utf8), 'ı', 'i')`;
}

/**
 * Query entities by name with optional filters
 * - entity_type: filter by specific type
 * - parent_id: filter by specific parent
 * - query_embedding: vector similarity search
 * - metadata_filter: key-value metadata conditions
 * - eventRead: the caller's read scope, for the records and their event totals
 */
async function queryEntities(
  query: string | null,
  args: SearchArgs,
  _env: Env,
  eventRead: EventReadScope,
  hiddenMemberEmailField: string | null,
  lifetime: SearchLifetime,
) {
  const { scope, restrictions: readRestrictions } = eventRead;
  const fuzzyEnabled = args.fuzzy ?? true;
  const embedding = args.query_embedding;
  const hasEmbedding = !!embedding?.length;
  const limit = resolveEntityLimit(args);

  // Build dynamic WHERE conditions
  const conditions: string[] = ['e.deleted_at IS NULL'];
  const params: unknown[] = [];
  let paramIdx = 1;

  const addParam = (value: unknown): number => {
    params.push(value);
    return paramIdx++;
  };

  // The full query is first. Exact and vector searches never try partial names.
  const { terms, namePhrases } = query && fuzzyEnabled && !hasEmbedding
    ? expandSearchQueries(query, { maxVariants: 8 })
    : { terms: [], namePhrases: [] };
  const variantsIdx = terms.length > 1 ? addParam(pgTextArray(terms)) : null;
  const querySql = variantsIdx ? 'variant.term' : query ? `$${addParam(query)}` : null;
  // Stored identifiers are matched through their `lower(identifier)` index.
  const lowerQuery = variantsIdx ? 'parsed.lowered' : `LOWER(${querySql})`;
  // An accented letter can be one character or a letter and a mark, in the query
  // and in a stored name, which can also mix the two. Compare names with the
  // query in either form and as typed.
  const composed = query?.normalize('NFC') ?? null;
  const decomposed = query?.normalize('NFD') ?? null;
  const hasAccents = composed !== decomposed;
  const foldedQuery = variantsIdx
    ? 'parsed.folded'
    : foldedSql(hasAccents ? `NORMALIZE(${querySql}::text, NFC)` : `${querySql}`);
  const foldedName = foldedSql('e.name');
  const foldedForms = [foldedQuery];
  if (hasAccents) {
    foldedForms.push(variantsIdx ? 'parsed.folded_nfd' : foldedSql(`NORMALIZE(${querySql}::text, NFD)`));
    if (query !== composed && query !== decomposed) {
      foldedForms.push(variantsIdx ? 'parsed.folded_typed' : foldedSql(`${querySql}`));
    }
  }
  const anyForm = (condition: (form: string) => string) =>
    `(${foldedForms.map(condition).join(' OR ')})`;
  const nameEquals = anyForm((form) => `${foldedName} = ${form}`);

  // Embedding param — only push when we have an embedding (avoids null::vector type error)
  const embeddingParamIdx = embedding?.length ? addParam(toVectorLiteral(embedding)) : null;

  // Org param is bound up front (not at the org-filter block below) because the
  // identifier arm of the query match condition also needs it. Placeholder
  // indices all reference these variables, so the order shift is safe.
  const orgParamIdx = addParam(scope.organizationId);

  // Exact-identifier arm: a query that IS one of the entity's claimed
  // identifiers (email, phone, ...) matches that entity at full score.
  // Without this, an exact-email query only trigram-matched other members'
  // NAMES ("instinct-agent-test2@mail.instinct.com" ranked "Instinct Agent"
  // above the email's actual owner). Identity rows are tenant-private, so the
  // EXISTS is scoped to the caller's org - cross-org public entities never
  // match it, which is correct: their identifiers aren't the caller's to query.
  const memberSlugIdx = hiddenMemberEmailField === null ? null : addParam(MEMBER_ENTITY_TYPE_SLUG);
  const hiddenMemberEmailIdentitySql =
    memberSlugIdx === null ? '' : ` AND NOT (ei.namespace = 'email' AND et.slug = $${memberSlugIdx})`;
  const identifierExactSql =
    querySql !== null
      ? `EXISTS (SELECT 1 FROM entity_identities ei WHERE ei.entity_id = e.id AND ei.organization_id = $${orgParamIdx} AND lower(ei.identifier) = ${lowerQuery} AND ei.deleted_at IS NULL${hiddenMemberEmailIdentitySql})`
      : 'FALSE';

  // Query match condition: text match OR vector match
  if (querySql) {
    if (fuzzyEnabled) {
      // `min_similarity` is the caller-facing knob whose schema declares it
      // applies to BOTH fuzzy entity-name matching and recalled content. This
      // predicate is the entity-name half, so it must read the caller's value
      // rather than a hardcoded constant. Clamped to [0,1] (an out-of-range
      // value would make the arm always-true / always-false) and defaulted to
      // the SAME 0.3 the schema advertises, so an omitted value keeps today's
      // query contract exactly.
      //
      // Bound as a param with an explicit `::numeric` cast, mirroring
      // content-search/search-path.ts: `packages/server` runs `fetch_types:
      // false`, so an uncast placeholder leaves postgres.js without a type to
      // infer. `similarity()` returns `real`; `real > numeric` resolves fine.
      // No index is lost by parameterizing: the only trigram indexes in the
      // schema are on `events.payload_text`, and
      // the sole index on this column, `idx_entities_name`, is a BTREE over
      // `lower(name)` — a btree can never serve `similarity()` at any
      // threshold, literal or bound, nor any other arm of this OR.
      const rawMinSimilarity = Number(args.min_similarity ?? 0.3);
      const nameSimFloor = Number.isFinite(rawMinSimilarity)
        ? Math.max(0, Math.min(1, rawMinSimilarity))
        : 0.3;
      const minSimParamIdx = addParam(nameSimFloor);
      // A trigram hit must also be NAMED by the query: every word of the
      // entity name appears in the query, or every word of the query appears
      // in the name. Whole-string similarity cannot tell a typo from a word
      // substitution, so shared topic words alone carried an unrelated name
      // over the floor ("<account> renewal risk" vs "Sample Renewal Risk"
      // scores 0.4). Requiring one side's words to be covered by the other
      // rejects a match where BOTH sides carry a word the other lacks. Words
      // come from Postgres's own `simple` text-search parser (no stemming, no
      // stopwords); each is matched with pg_trgm word_similarity at the same
      // floor, so typos still match. Exact, substring, full-text and
      // identifier arms are explicit evidence and stay ungated.
      const wordsCoveredSql = (words: string, text: string) =>
        `NOT EXISTS (SELECT 1 FROM unnest(tsvector_to_array(to_tsvector('simple', ${words}))) AS term(word) WHERE word_similarity(term.word, ${text}) < $${minSimParamIdx}::numeric)`;
      const coversQuery = wordsCoveredSql(foldedQuery, foldedName);
      const namedByQuerySql = `(${wordsCoveredSql(foldedName, foldedQuery)} OR ${coversQuery})`;
      const tsQuery = variantsIdx ? 'parsed.tsquery' : `websearch_to_tsquery('english', ${querySql})`;
      const contains = (form: string) => `strpos(${foldedName}, ${form}) > 0`;
      const similar = `similarity(${foldedName}, ${foldedQuery}) > $${minSimParamIdx}::numeric`;
      const fullMatch = `(${anyForm(contains)} OR e.content_tsv @@ ${tsQuery}
        OR (${similar} AND ${namedByQuerySql}))`;
      // Only the original query can match free text or a name fragment.
      // An extracted phrase can contain typos, but every word must match
      // and at least one word of a multiword phrase must be exact. Otherwise
      // two unrelated fragments can clear both trigram floors together.
      const match = variantsIdx
        ? `CASE WHEN variant.position = 1 THEN ${fullMatch}
             WHEN variant.term = ANY($${addParam(pgTextArray(namePhrases))}::text[]) THEN
               ${anyForm((form) => `(${contains(form)} AND strict_word_similarity(${form}, ${foldedName}) = 1)`)}
               OR (${similar} AND ${coversQuery} AND (cardinality(parsed.words) = 1
                 OR parsed.words && tsvector_to_array(to_tsvector('simple', ${foldedName}))))
             ELSE FALSE END`
        : fullMatch;
      const textCondition = `(${nameEquals} OR ${match} OR ${identifierExactSql})`;
      conditions.push(
        hasEmbedding ? `(${textCondition} OR e.embedding IS NOT NULL)` : textCondition
      );
    } else {
      conditions.push(
        `(${nameEquals} OR ${identifierExactSql})`
      );
    }
  } else if (hasEmbedding) {
    conditions.push('e.embedding IS NOT NULL');
  }

  // Organization filter — caller's org always; public-catalog orgs when the
  // flag is on (default), so an agent looking up "Apple" finds tenant-local
  // and canonical hits in one call. The result row carries the org_id so the
  // agent can tell which is which. The same param index is reused by the
  // count subqueries in entitySelectColumns(orgParamIdx, scope), which gate
  // operational counts (events, connections, automations) on caller-org rows
  // so cross-org public results don't leak other tenants' activity.
  const includePublic = args.include_public_catalogs ?? true;
  if (includePublic) {
    conditions.push(
      `(e.organization_id = $${orgParamIdx} OR EXISTS (SELECT 1 FROM organization o WHERE o.id = e.organization_id AND o.visibility = 'public'))`
    );
  } else {
    conditions.push(`e.organization_id = $${orgParamIdx}`);
  }

  if (args.entity_type) conditions.push(`et.slug = $${addParam(args.entity_type)}`);
  if (args.parent_id) conditions.push(`e.parent_id = $${addParam(args.parent_id)}`);
  // Metadata filter: arbitrary key-value conditions
  if (args.metadata_filter) {
    for (const [key, value] of Object.entries(args.metadata_filter)) {
      conditions.push(`e.metadata->>'${key.replace(/'/g, "''")}' = $${addParam(value)}`);
      if (memberSlugIdx !== null && key === hiddenMemberEmailField) conditions.push(`et.slug <> $${memberSlugIdx}`);
    }
  }

  // NOTE: `agent_id` is deliberately NOT an entity filter. It is a MEMORY-SCOPE
  // axis over `events.metadata->>'agent_id'` (which agent WROTE a memory) — see
  // RecallContext.contentAgentId, where it is applied. Entities are workspace
  // nouns with no writing agent, so almost none carry `metadata.agent_id`;
  // applying it here matched ~nothing and made an exact-name lookup for an
  // entity that DOES exist return `not_found` plus "call client.entities.create()"
  // coaching — turning a read-scope filter into DUPLICATE WRITES.
  // Do NOT honor `metadata_filter.agent_id` here either: `metadata_filter` is on
  // the public schema, so honoring it would re-expose the cross-agent footgun.

  conditions.push(entityReadPolicySql(readRestrictions, 'e', params));
  const whereClause = conditions.join(' AND ');

  // Build scoring expression
  let scoreExpr: string;
  let matchReason: string;
  let vectorSimExpr: string;

  if (hasEmbedding) {
    // Blended scoring: 0.6 vector + 0.3 text + 0.1 name. Normalization 32
    // bounds text rank to [0, 1] via rank / (rank + 1), so repeated terms
    // cannot overwhelm cosine similarity (which ranges from -1 to 1).
    vectorSimExpr = `CASE WHEN e.embedding IS NOT NULL THEN 1 - (e.embedding <=> $${embeddingParamIdx}::vector) ELSE 0 END`;
    const textRankExpr =
      querySql !== null
        ? `COALESCE(ts_rank_cd(e.content_tsv, websearch_to_tsquery('english', ${querySql}), 32), 0)`
        : '0';
    const nameSimExpr =
      querySql !== null ? `similarity(${foldedName}, ${foldedQuery})` : '0';
    scoreExpr = `CASE WHEN ${identifierExactSql} THEN 1.0 ELSE (${vectorSimExpr}) * 0.6 + (${textRankExpr}) * 0.3 + (${nameSimExpr}) * 0.1 END`;
    matchReason = 'vector_blend';
  } else if (fuzzyEnabled && querySql !== null) {
    vectorSimExpr = 'NULL';
    scoreExpr = `CASE WHEN ${nameEquals} OR ${identifierExactSql} THEN 1.0 ELSE similarity(${foldedName}, ${foldedQuery}) END`;
    matchReason = 'fuzzy_match';
  } else {
    vectorSimExpr = 'NULL';
    scoreExpr = '1.0';
    matchReason = 'exact_name';
  }

  const readable = eventReadSql(eventRead, 'ev', params);
  const parentReadPredicate = entityReadPolicySql(readRestrictions, 'pe', params);
  const childReadPredicate = entityReadPolicySql(readRestrictions, 'c', params);
  // Rank actual matching records within their group before paging. The selected
  // record keeps its own name and metadata; the descriptor identifies its root.
  const rankedPage = `WITH candidates AS MATERIALIZED (
      SELECT e.id, e.organization_id, ${identityRootIdSql('e.id')} AS identity_root_id,
        ${scoreExpr} AS match_score, ${vectorSimExpr} AS vector_similarity
      ${entityJoinsSql(parentReadPredicate)} WHERE ${whereClause}
    ), ranked AS (
      SELECT *, row_number() OVER (PARTITION BY identity_root_id ORDER BY match_score DESC, id ASC) AS group_rank
      FROM candidates
    )
    SELECT * FROM ranked WHERE group_rank = 1
    ORDER BY (organization_id = $${orgParamIdx}) DESC, match_score DESC, id ASC LIMIT ${limit}`;

  // Plan the identity and visibility joins once. Each nonempty variant yields
  // one bounded page so LIMIT 1 can stop at the first hit without mixing scores
  // across variants. OFFSET 0 keeps Postgres from inlining the parse into the
  // entity scan and rebuilding the tsquery for every row.
  const page = variantsIdx
    ? `SELECT hit.id, hit.match_score, NULL AS vector_similarity
       FROM (
         SELECT hits.*
         FROM unnest($${variantsIdx}::text[]) WITH ORDINALITY AS variant(term, position)
         CROSS JOIN LATERAL (
           SELECT lower(variant.term) AS lowered, ${foldedSql('NORMALIZE(variant.term, NFC)')} AS folded,
             ${foldedSql('NORMALIZE(variant.term, NFD)')} AS folded_nfd, ${foldedSql('variant.term')} AS folded_typed,
             tsvector_to_array(to_tsvector('simple', ${foldedSql('NORMALIZE(variant.term, NFC)')})) AS words,
             CASE WHEN variant.position = 1 THEN websearch_to_tsquery('english', variant.term) END AS tsquery
           OFFSET 0
         ) parsed
         CROSS JOIN LATERAL (
           SELECT array_agg(id ORDER BY id) AS ids, array_agg(match_score ORDER BY id) AS scores
           FROM (${rankedPage}) matches
           HAVING count(*) > 0
         ) hits
         ORDER BY variant.position LIMIT 1
       ) winner
       CROSS JOIN LATERAL unnest(winner.ids, winner.scores) AS hit(id, match_score)`
    : rankedPage;
  const rows = await boundedQuery<EntityQueryRow>(
    getDb(),
    `WITH page AS (${page})
    SELECT ${entitySelectColumns(orgParamIdx, scope, readable, childReadPredicate)}, page.match_score,
      '${matchReason}' AS match_reason, page.vector_similarity
    ${entityJoinsSql(parentReadPredicate)} JOIN page ON page.id = e.id
    ORDER BY (e.organization_id = $${orgParamIdx}) DESC, page.match_score DESC, e.id ASC`,
    params,
    searchReadBounds(lifetime)
  );

  await attachOrganizationSlugs(rows);

  return rows;
}

/** Who an entity id names, before anything about its activity is read. */
type ResolvedEntity = Pick<EntityQueryRow, 'id' | 'organization_id' | 'entity_type'>;

/** `$1` = entity id, `$2` = the caller's organization, `$3` = whether public catalogs count. */
const readableEntityByIdSql = (readPredicate: string) => `
    LEFT JOIN organization eo ON eo.id = e.organization_id
    WHERE e.id = $1
      AND (e.organization_id = $2 OR ($3::boolean AND eo.visibility = 'public'))
      AND e.deleted_at IS NULL AND ${readPredicate}`;

/**
 * Resolve an entity id in the caller's org or any visibility=public catalog, or
 * in public catalogs alone when `organizationId` is null. Lets entity_id lookup
 * find canonical entities (HMRC, banks) the agent has discovered via search.
 */
async function resolveEntityById(
  entityId: number,
  organizationId: string | null,
  includePublic: boolean,
  readRestrictions: EntityReadRestrictions,
  lifetime: SearchLifetime,
): Promise<ResolvedEntity | null> {
  const params: unknown[] = [entityId, organizationId, includePublic];
  const readPredicate = entityReadPolicySql(readRestrictions, 'e', params);
  const rows = await boundedQuery<ResolvedEntity>(
    getDb(),
    `SELECT e.id, e.organization_id, et.slug AS entity_type
    FROM entities e
    JOIN entity_types et ON et.id = e.entity_type_id
    ${readableEntityByIdSql(readPredicate)}`,
    params,
    searchReadBounds(lifetime)
  );
  return rows[0] ?? null;
}

/**
 * Read a resolved entity in full. Operational counts are gated on caller org;
 * connection counts also use the caller's row-visibility predicate.
 */
async function fetchEntityById(
  entity: ResolvedEntity,
  eventRead: EventReadScope,
  lifetime: SearchLifetime,
): Promise<EntityQueryRow[]> {
  const { scope, restrictions: readRestrictions } = eventRead;
  const isPublic = entity.organization_id !== scope.organizationId;
  const params: unknown[] = [entity.id, scope.organizationId, isPublic];
  const readable = eventReadSql(eventRead, 'ev', params);
  const readPredicate = entityReadPolicySql(readRestrictions, 'e', params);
  const parentReadPredicate = entityReadPolicySql(readRestrictions, 'pe', params);
  const childReadPredicate = entityReadPolicySql(readRestrictions, 'c', params);
  const rows = await boundedQuery<EntityQueryRow>(
    getDb(),
    `SELECT ${entitySelectColumns(2, scope, readable, childReadPredicate)}
    ${entityJoinsSql(parentReadPredicate)}
    ${readableEntityByIdSql(readPredicate)}`,
    params,
    searchReadBounds(lifetime)
  );
  await attachOrganizationSlugs(rows);
  return rows;
}

// ============================================
// Formatting Helper Functions
// ============================================

/** $member metadata_schema for email-field resolution (null = default 'email'). */
async function loadMemberMetadataSchema(
  organizationId: string | null
): Promise<Record<string, unknown> | null> {
  if (!organizationId) return null;
  const rows = await getDb()`
    SELECT metadata_schema FROM entity_types
    WHERE slug = ${MEMBER_ENTITY_TYPE_SLUG} AND organization_id = ${organizationId} AND deleted_at IS NULL
    LIMIT 1
  `;
  return (rows[0]?.metadata_schema as Record<string, unknown> | null) ?? null;
}

async function formatEntityResult(
  entityRows: EntityQueryRow[],
  args: SearchArgs,
  ctx: ToolContext,
  eventRead: EventReadScope,
): Promise<EntityLookup> {
  const { scope: connectionScope, restrictions: readRestrictions } = eventRead;
  const title = args.title?.trim() || undefined;
  // $member read policy mirrors manage_entity list/get: callers who are not
  // members of the row's workspace never see member entities (this closed an
  // anonymous-email leak on public orgs — search served $member metadata with
  // emails while manage_entity denied the same list), and non-admin members
  // see them with the email field redacted. Cross-workspace $member rows are
  // never visible: a member list belongs to its own workspace.
  const memberRows = entityRows.filter((row) => row.entity_type === MEMBER_ENTITY_TYPE_SLUG);
  let visibleRows = entityRows;
  if (memberRows.length > 0) {
    if (!canSeeMemberList(memberReadRole(ctx))) {
      visibleRows = entityRows.filter((row) => row.entity_type !== MEMBER_ENTITY_TYPE_SLUG);
    } else {
      visibleRows = entityRows.filter(
        (row) => row.entity_type !== MEMBER_ENTITY_TYPE_SLUG || row.organization_id === ctx.organizationId
      );
    }
    if (!canSeeMemberEmail(memberReadRole(ctx))) {
      const memberSchema = await loadMemberMetadataSchema(ctx.organizationId);
      visibleRows = visibleRows.map((row) =>
        row.entity_type === MEMBER_ENTITY_TYPE_SLUG
          ? { ...row, metadata: redactMemberEmail((row.metadata ?? {}) as Record<string, unknown>, memberSchema) }
          : row
      );
    }
  }
  const identifiedRows = await filterEntityReadRows(getDb(), await attachEntityIdentities(getDb(), visibleRows), readRestrictions);
  if (identifiedRows.length === 0) {
    return {
      result: emptyResult({ ...(title ? { title } : {}), entity_type: args.entity_type || null }),
      partial: false,
    };
  }
  // Map rows to unified Entity format (all fields, nulls where not applicable)
  const matches: Entity[] = identifiedRows.map((row) => ({
    ...(row.identity ? { identity: row.identity } : {}),
    id: Number(row.id),
    type: row.entity_type,
    name: row.name,
    slug: row.slug,
    metadata: row.metadata ?? {},
    parent_id: row.parent_id != null ? Number(row.parent_id) : null,
    parent_name: row.parent_name ?? null,
    parent_slug: row.parent_slug ?? null,
    parent_entity_type: row.parent_entity_type ?? null,
    organization_slug: row.organization_slug ?? null,
    workspace_slug: row.organization_slug ?? null,
    stats: {
      content_count: Number(row.content_count) || 0,
      connection_count: Number(row.connection_count) || 0,
      active_connection_count: Number(row.active_connection_count) || 0,
      children_count: Number(row.children_count) || 0,
      automation_count: Number(row.automation_count) || 0,
    },
    // An id lookup has no score. A content-only match can have zero name similarity.
    match_score: Number(row.match_score ?? 1),
    match_reason: row.match_reason || 'exact_name',
  }));

  const baseUrl = getPublicWebUrl(ctx.requestUrl, ctx.baseUrl);
  const primaryEntity = matches[0];
  const primaryRow = identifiedRows[0];
  const entityType = primaryEntity.type;
  const isRootEntity = !primaryEntity.parent_id;

  // Fetch connections if requested (default: true). Public-catalog entities
  // are referenced by many tenants; running fetchConnectionsForEntity on
  // them would surface other tenants' private connection metadata
  // (display_name, config, feed entity names). Connections are per-tenant
  // operational data, never canonical, so skip them entirely for cross-org
  // public results.
  const primaryIsCallerOrg = String(primaryRow.organization_id) === ctx.organizationId;
  const detailsLifetime: SearchLifetime = {
    abortSignal: ctx.abortSignal,
    deadlineAt: (ctx.deadlineAt ?? Date.now() + SEARCH_DEADLINE_MS) - ENTITY_DETAILS_MARGIN_MS,
  };
  const loadConnections = async (): Promise<ConnectionInfo[] | undefined> =>
    (args.include_connections ?? true) && primaryIsCallerOrg
      ? fetchConnectionsForEntity(
          primaryEntity.id,
          primaryEntity.workspace_slug ?? primaryEntity.organization_slug ?? '',
          eventRead,
          detailsLifetime
        )
      : undefined;

  // Fetch children for root entities (no parent). Children are scoped to
  // the primary's own org — preserves the parent-org boundary and stops
  // tenant-private "child of HMRC"-style rows from leaking when the primary
  // is a cross-org public entity. content_count is zeroed for cross-org
  // primaries to match the same invariant the parent's stats follow.
  const loadChildren = async (): Promise<UnifiedSearchResult['children']> => {
    if (!isRootEntity) return undefined;
    const childParams: unknown[] = [primaryIsCallerOrg, primaryEntity.id, primaryRow.organization_id];
    const readable = eventReadSql(eventRead, 'ev', childParams);
    const childReadPredicate = entityReadPolicySql(readRestrictions, 'e', childParams);
    const childRows = await boundedQuery<ChildEntityRow>(getDb(), `
      SELECT
        e.id,
        e.name,
        et.slug AS entity_type,
        CASE WHEN $1::boolean THEN
          COALESCE(
            (SELECT COUNT(*) FROM (
              SELECT 1 FROM current_event_records ev
              WHERE ${entityLinkMatchSql('e.id::bigint', 'ev')}
                AND ev.organization_id = e.organization_id ${readable}
              LIMIT ${CONTENT_COUNT_PROBE_LIMIT}
            ) child_content_probe),
            0
          )
        ELSE 0 END as content_count
      FROM entities e
      JOIN entity_types et ON et.id = e.entity_type_id
      WHERE e.parent_id = $2
        AND e.organization_id = $3 AND ${childReadPredicate}
      ORDER BY e.created_at DESC
      LIMIT ${MAX_CHILDREN}
    `, childParams, searchReadBounds(detailsLifetime));
    return childRows.map((row) => ({
      id: Number(row.id),
      name: row.name,
      type: row.entity_type,
      content_count: Number(row.content_count),
      parent_entity_id: primaryEntity.id,
      workspace_slug:
        primaryEntity.workspace_slug ?? primaryEntity.organization_slug ?? '',
    }));
  };

  // The match stands without its connections or children: a failed or late
  // read of either leaves that list out and marks the answer partial.
  const { signal } = searchReadBounds(detailsLifetime);
  const details = await Promise.allSettled([
    raceAbort(loadConnections(), signal),
    raceAbort(loadChildren(), signal),
  ]);
  ctx.abortSignal?.throwIfAborted();
  for (const detail of details) {
    if (detail.status === 'rejected') {
      reportLocalRecallFailure(connectionScope, 'entities', detail.reason);
    }
  }
  const connections = details[0].status === 'fulfilled' ? details[0].value : undefined;
  const children = details[1].status === 'fulfilled' ? details[1].value : undefined;

  // Generate helpful suggestion based on connection status. Source setup is
  // admin-tier (`feeds.create`) and belongs to the entity's own workspace, so
  // only that caller gets the steps; anyone else is told who can do it.
  const canManageSources = primaryIsCallerOrg && guidanceAccessTier(ctx) === 'admin';
  let suggestion: string;
  if (matches.length === 1) {
    const activeConnections =
      connections?.filter((c) => c.status === 'active').length ||
      primaryEntity.stats.active_connection_count;
    const pausedConnections = connections?.filter((c) => c.status === 'paused').length || 0;

    if (activeConnections === 0 && pausedConnections === 0) {
      suggestion = canManageSources
        ? `Entity "${primaryEntity.name}" found with no connections. Use search_sdk to choose a connector and feed, then run_sdk with client.connections.connect({ connector_key: '<connector_key>' }), client.feeds.create({ connection_id: <connection_id>, feed_key: '<feed_key>', entity_ids: [${primaryEntity.id}], config: {} }) to target this entity, and client.feeds.trigger({ feed_id: <feed_id> }) to collect now.`
        : `Entity "${primaryEntity.name}" found with no connections. A workspace admin can connect a source to collect more about it.`;
    } else if (activeConnections === 0 && pausedConnections > 0) {
      suggestion = canManageSources
        ? `Entity "${primaryEntity.name}" has ${pausedConnections} paused connection(s). Reactivate a connection to resume collection.`
        : `Entity "${primaryEntity.name}" has ${pausedConnections} paused connection(s). A workspace admin can resume collection.`;
    } else {
      suggestion = `Entity "${primaryEntity.name}" found with ${activeConnections} active connection(s).`;
    }
  } else {
    suggestion = `Found ${matches.length} matching entities.`;
  }

  // Build view URL for the primary entity
  let viewUrl: string | undefined;
  if (primaryEntity.organization_slug) {
    viewUrl = buildEntityUrl(
      {
        ownerSlug: primaryEntity.organization_slug,
        entityType: entityType,
        slug: primaryEntity.slug,
        parentType: primaryEntity.parent_entity_type ?? null,
        parentSlug: primaryEntity.parent_slug ?? null,
      },
      baseUrl
    );
  }

  return {
    result: {
      ...(title ? { title } : {}),
      entity_type: entityType,
      entity: primaryEntity,
      matches,
      connections,
      children,
      discovery_status: 'complete',
      suggestion,
      view_url: viewUrl,
      metadata: {
        total_matches: matches.length,
        page_size: matches.length,
      },
    },
    partial: details.some((detail) => detail.status === 'rejected'),
  };
}

/**
 * `c.config` here is the same verbatim jsonb the manage_connections read paths
 * serve, so it can carry connector secrets such as bot tokens and connection
 * strings. Redacted on the way out; the field stays present so callers can
 * still see which options are configured.
 */
async function fetchConnectionsForEntity(
  entityId: number,
  workspaceSlug: string,
  eventRead: EventReadScope,
  lifetime: SearchLifetime
): Promise<ConnectionInfo[]> {
  const { scope } = eventRead;
  const bounds = searchReadBounds(lifetime);
  const result = await boundedRead(getDb(), bounds, (sql) => cancellable(sql`
    SELECT
      c.id as connection_id,
      c.connector_key,
      c.display_name,
      c.status,
      c.config,
      (
        SELECT string_agg(DISTINCT ent.name, ', ' ORDER BY ent.name)
        FROM entities ent
        WHERE ent.deleted_at IS NULL
          AND ent.id IN ${sql.unsafe(connectionLinkedEntityIdsSql('c'))}
      ) as entity_names,
      c.created_at,
      c.updated_at,
      COALESCE(COUNT(f.id), 0) as content_count
    FROM connections c
    LEFT JOIN current_event_records f ON f.connection_id = c.id ${sql.unsafe(eventReadSqlLiteral(eventRead, 'f'))}
    WHERE ${sql.unsafe(connectionLinkedToBusinessEntitySql(String(entityId), 'c', 'c.organization_id'))}
      AND c.organization_id = ${scope.organizationId}
      AND c.deleted_at IS NULL
      ${sql.unsafe(compileConnectionRowVisibility(scope, 'c'))}
    GROUP BY c.id, c.connector_key, c.display_name, c.status, c.config, c.created_at, c.updated_at
    ORDER BY
      CASE c.status
        WHEN 'active' THEN 1
        WHEN 'paused' THEN 2
        ELSE 4
      END,
      c.created_at DESC
    LIMIT 20
  `, bounds.signal));

  const redacted = (await redactConnectionRows(
    scope.organizationId,
    result as unknown as Array<Record<string, unknown>>
  )) as unknown as Array<Omit<ConnectionInfo, 'entity_id' | 'workspace_slug'>>;
  return redacted.map((row) => ({
    ...row,
    config: row.config ?? {},
    created_at: new Date(row.created_at).toISOString(),
    updated_at: row.updated_at ? new Date(row.updated_at).toISOString() : null,
    entity_id: entityId,
    workspace_slug: workspaceSlug,
  }));
}

async function attachOrganizationSlugs(rows: EntityQueryRow[]): Promise<void> {
  if (rows.length === 0) return;

  const orgIds = Array.from(new Set(rows.map((row) => row.organization_id))).filter(Boolean);
  if (orgIds.length === 0) return;

  const slugById = await getWorkspaceProvider().getOrgSlugs(orgIds);

  for (const row of rows) {
    row.organization_slug = slugById.get(row.organization_id) ?? null;
  }
}
