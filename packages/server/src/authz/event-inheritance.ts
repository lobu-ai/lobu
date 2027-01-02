import { type DbClient, parsePgNumberArray, pgBigintArray } from '../db/client';
import { trustedSessionAutomation } from '../automations/automation-source';
import { encodeExternalAutomationClaimOwner } from '../automations/external-claim-owner';
import type { ToolContext } from '../tools/registry';
import { ToolUserError } from '../utils/errors';
import type { SourceWindowPage } from '../utils/jwt';
import { type EventReadScope, eventReadSql } from './event-read-scope';
import { chatConnectionSql, SOURCE_CONNECTIONS } from './resource-visibility';

interface SourceLimit {
  connection_id: number | null;
  private_to: string | null;
  restricted: boolean;
  owner_only_chat: boolean;
  additional_connections: { required: number[]; unstamped: number[] } | null;
  resources: number[];
}

interface EventSource extends SourceLimit {
  origin_id: string | null;
  origin_parent_id: string | null;
  document_origin: string | null;
  source_url: string | null;
}

// An unstamped chat and a resource-stamped message on the very same
// connection have different readers. Classify each input before unioning.
const sourceLimitsSql = () => `
  e.connection_id, e.metadata->'${SOURCE_CONNECTIONS}' AS additional_connections,
  c.visibility <> 'org' AS restricted, c.created_by AS private_to, ${chatConnectionSql('c')} AS owner_only_chat,
  ARRAY(SELECT r.id FROM entities r JOIN entity_types et ON et.id = r.entity_type_id
    AND et.organization_id = r.organization_id AND et.slug = '$resource'
    WHERE r.organization_id = e.organization_id AND r.id = ANY(e.entity_ids)) AS resources`;
const limitJoinSql = 'LEFT JOIN connections c ON c.id = e.connection_id AND c.organization_id = e.organization_id';

function sourceLimit<T extends SourceLimit>(row: T): T {
  const resources = parsePgNumberArray(row.resources);
  const ownerOnlyChat = row.owner_only_chat && resources.length === 0;
  if ((row.restricted || ownerOnlyChat) && row.private_to == null) {
    throw new ToolUserError('A restricted source has no recorded owner.', 409);
  }
  return {
    ...row, resources,
    connection_id: row.connection_id == null ? null : Number(row.connection_id),
    private_to: row.restricted || ownerOnlyChat ? row.private_to : null,
    owner_only_chat: ownerOnlyChat,
  };
}

/** Recheck the writer's current access, even for a previously issued window
 * token. Inherit only ACL entities, never unrelated business record links. */
export async function requireReadableEvent(sql: DbClient, read: EventReadScope, id: number): Promise<EventSource> {
  const params: unknown[] = [id];
  const readable = eventReadSql(read, 'e', params);
  const [row] = await sql.unsafe<EventSource>(`
    SELECT e.origin_id, e.source_url, e.origin_parent_id,
      e.metadata->>'_lobu_document_origin' AS document_origin, ${sourceLimitsSql()}
    FROM events e ${limitJoinSql}
    WHERE e.id = $1::bigint
      ${readable}`, params);
  if (!row) throw new ToolUserError('The memory was not found or is not readable by this caller.', 404, 'NOT_FOUND');
  return sourceLimit(row);
}

// Reduce once per run, even if it emits many rows.
function combineLimits(inputs: SourceLimit[]) {
  const connections = new Set<number>();
  const chats = new Set<number>();
  const required = new Set<number>();
  const unstamped = new Set<number>();
  const owners = new Set<string>();
  const resources = new Set<number>();
  for (const input of inputs) {
    for (const id of input.resources) resources.add(id);
    for (const id of input.additional_connections?.required ?? []) required.add(id);
    for (const id of input.additional_connections?.unstamped ?? []) unstamped.add(id);
    // Sharing can change between writing an event and delivering a notice.
    if (input.connection_id != null) {
      required.add(input.connection_id);
      if (input.resources.length === 0) unstamped.add(input.connection_id);
    }
    if (input.private_to != null && input.connection_id != null) {
      owners.add(input.private_to);
      (input.owner_only_chat ? chats : connections).add(input.connection_id);
    }
  }
  if (owners.size > 1) {
    throw new ToolUserError('An output cannot combine private connections of different people.', 409);
  }
  return { connections, chats, owners, resources, required, unstamped };
}

// A live read needs the groups of the feed and of its connection.
const liveFeedSql = `SELECT f.organization_id, f.connection_id,
    COALESCE(f.entity_ids, '{}') || COALESCE(c.entity_ids, '{}') AS entity_ids, NULL::jsonb AS metadata
  FROM feeds f JOIN connections c ON c.id = f.connection_id AND c.organization_id = f.organization_id`;

/**
 * The combined limits of a run's stored source events and live source feeds.
 * `readGroupIds` are the groups they had when they were read: either can be
 * linked elsewhere before the run writes what it learned from it.
 */
export async function loadRunSourceAccess(
  sql: DbClient, organizationId: string, eventIds: number[], feedIds: number[], readGroupIds: number[] = [],
) {
  if (eventIds.length === 0 && feedIds.length === 0) return combineLimits([]);
  const rows = await sql.unsafe<SourceLimit>(`
    SELECT ${sourceLimitsSql()}
    FROM (
      SELECT organization_id, connection_id, entity_ids, metadata FROM events
      WHERE organization_id = $1 AND id = ANY($2::bigint[])
      UNION ALL
      ${liveFeedSql} WHERE f.organization_id = $1 AND f.id = ANY($3::bigint[])
    ) e ${limitJoinSql} ORDER BY e.connection_id`, [organizationId, pgBigintArray(eventIds), pgBigintArray(feedIds)]);
  const access = combineLimits(rows.map(sourceLimit));
  for (const id of readGroupIds) access.resources.add(id);
  return access;
}

/** The feeds one page read live, with everything they and their connections were linked to. */
export interface LiveReads {
  feedIds: number[];
  linkedEntityIds: number[];
}

/** Server-owned `runs.run_metadata` key: what a run has read so far. */
export const RUN_READ_SOURCES_KEY = 'read_sources';

/**
 * `connection_ids` are the private connections the run looked up itself
 * (`private-reads.ts`). They are recorded only: no output limit reads them yet.
 */
interface RunReads { event_ids: number[]; feed_ids: number[]; group_ids: number[]; connection_ids: number[] }

/** A run's list. One that completed before the list existed has only its feed coverage. */
export const runReadsSql = (sql: DbClient) => sql`COALESCE(run_metadata -> ${RUN_READ_SOURCES_KEY}::text, jsonb_build_object(
  'feed_ids', jsonb_path_query_array(COALESCE(run_metadata, '{}'::jsonb), '$.source_coverage[*].feed_id')))`;

/** The `$resource` groups among the records a live source was linked to. */
async function groupsAmong(sql: DbClient, organizationId: string, entityIds: number[]): Promise<number[]> {
  if (entityIds.length === 0) return [];
  const rows = await sql<{ id: number }>`
    SELECT r.id FROM entities r JOIN entity_types et ON et.id = r.entity_type_id
      AND et.organization_id = r.organization_id AND et.slug = '$resource'
    WHERE r.organization_id = ${organizationId} AND r.id = ANY(${pgBigintArray(entityIds)}::bigint[])`;
  return rows.map((row) => Number(row.id));
}

/** A run's metadata with more reads on its list. Nothing is ever taken off. */
export function withReads(sql: DbClient, read: Partial<RunReads>) {
  const merged = (key: keyof RunReads) => sql`(
    SELECT COALESCE(jsonb_agg(DISTINCT item), '[]'::jsonb) FROM jsonb_array_elements(
      COALESCE(${runReadsSql(sql)} -> ${key}::text, '[]'::jsonb) || ${sql.json(read[key] ?? [])}::jsonb
    ) item)`;
  return sql`COALESCE(run_metadata, '{}'::jsonb) || jsonb_build_object(
    ${RUN_READ_SOURCES_KEY}::text, jsonb_build_object('event_ids', ${merged('event_ids')},
      'feed_ids', ${merged('feed_ids')}, 'group_ids', ${merged('group_ids')},
      'connection_ids', ${merged('connection_ids')}))`;
}

/**
 * Remember what an Automation run was given, before it is given it. Its event
 * links are only written at completion, but it can save earlier, and its
 * reaction can read on afterwards. Groups are kept as they were at the read, and
 * nothing is ever taken off the list. One event stands for every other with the
 * same limits, so this stays small.
 */
export async function recordRunReads(
  sql: DbClient,
  caller: Pick<ToolContext, 'organizationId' | 'userId' | 'agentId' | 'clientId' | 'actingAutomationId' | 'actingRunId' | 'sourceContext'>,
  automationId: number, runId: number, eventIds: number[], live: LiveReads,
): Promise<void> {
  const { organizationId } = caller;
  const session = trustedSessionAutomation(caller);
  const ownsSession = session?.automationId === automationId && session.runId === runId;
  const externalOwner = !ownsSession && (caller.userId || caller.agentId || caller.clientId)
    ? encodeExternalAutomationClaimOwner(caller) : null;
  if (!ownsSession && externalOwner == null) return;
  const events = new Map<string, number>();
  const groups = new Set(await groupsAmong(sql, organizationId, live.linkedEntityIds));
  if (eventIds.length > 0) {
    const rows = await sql.unsafe<SourceLimit & { id: number }>(`
      SELECT e.id, ${sourceLimitsSql()} FROM events e ${limitJoinSql}
      WHERE e.organization_id = $1 AND e.id = ANY($2::bigint[])`, [organizationId, pgBigintArray(eventIds)]);
    for (const row of rows) {
      const resources = parsePgNumberArray(row.resources).sort((a, b) => a - b);
      for (const id of resources) groups.add(id);
      if (row.connection_id == null && !row.additional_connections && resources.length === 0) continue;
      const limits = JSON.stringify([row.connection_id, row.additional_connections, resources]);
      if (!events.has(limits)) events.set(limits, Number(row.id));
    }
  }
  const read = { event_ids: [...events.values()], feed_ids: [...new Set(live.feedIds)], group_ids: [...groups] };
  if (read.event_ids.length === 0 && read.feed_ids.length === 0) return;
  await sql`
    UPDATE runs SET run_metadata = ${withReads(sql, read)}
    WHERE id = ${runId} AND organization_id = ${organizationId} AND run_type = 'automation'
      AND automation_id = ${automationId}
      ${ownsSession ? sql`` : sql`AND status = 'running' AND claimed_by = ${externalOwner} AND expires_at > current_timestamp`}
      AND NOT COALESCE(run_metadata -> ${RUN_READ_SOURCES_KEY}::text, '{}'::jsonb) @> ${sql.json(read)}::jsonb
  `;
}

/**
 * Add what a completed window's signed pages say was read live. A person can
 * read and complete a run without claiming it, so those pages may not be listed.
 */
export async function recordCompletedReads(
  tx: DbClient, organizationId: string, runId: number, pages: SourceWindowPage[],
): Promise<void> {
  const read = {
    event_ids: [], feed_ids: [...new Set(pages.map((page) => page.feed_id))],
    group_ids: await groupsAmong(tx, organizationId, pages.flatMap((page) => page.linked_entity_ids ?? [])),
  };
  await tx`UPDATE runs SET run_metadata = ${withReads(tx, read)} WHERE id = ${runId}`;
}

/** The combined limits of everything the server recorded an Automation run reading or producing. */
export async function loadAutomationRunAccess(
  sql: DbClient, organizationId: string, run: { automationId: number; runId: number },
) {
  const [row] = await sql<{ event_ids: unknown; read: Partial<RunReads> }>`
    SELECT ARRAY(
      SELECT event_id FROM automation_run_events WHERE run_id = r.id
      UNION ALL
      SELECT id FROM events WHERE run_id = r.id AND organization_id = r.organization_id
        AND metadata ? 'automation_output'
    ) AS event_ids, ${runReadsSql(sql)} AS read
    FROM runs r WHERE r.organization_id = ${organizationId}
      AND r.id = ${run.runId} AND r.automation_id = ${run.automationId}
      AND r.run_type = 'automation'
  `;
  if (!row) return null;
  return {
    sources: await loadRunSourceAccess(sql, organizationId,
      [...parsePgNumberArray(row.event_ids), ...(row.read.event_ids ?? [])], row.read.feed_ids ?? [], row.read.group_ids),
  };
}

/** Older saves retained the parent's origin without its connection. Only
 * fill that gap on a new version explicitly linked to the same origin. */
export function canRestoreParentConnection(
  prior: { connection_id: number | string | null; origin_parent_id: number | string | null },
  parentOrigin: number | string | null,
): boolean {
  return prior.connection_id == null && !!parentOrigin && prior.origin_parent_id === parentOrigin;
}

/**
 * The access of a new event: its named parent's, plus the version's it replaces.
 * `sources` adds what an Automation run read. Keep a named parent's connection
 * namespace and enforce the other source limits alongside it. With
 * `attribute` off a source connection is required of every reader but never
 * becomes the event's own: a save is not something that connection collected.
 */
export async function inheritEventAccess(
  sql: DbClient, organizationId: string, entityIds: number[], parent?: EventSource, predecessor?: EventSource,
  sources = combineLimits([]), attribute = true,
) {
  const held = combineLimits([parent, predecessor].filter((event): event is EventSource => !!event));
  // Never promote a secondary requirement to the FK: an inherited chat
  // must still require its owner even when the new event has resource stamps.
  const primary = attribute
    ? sources.connections.values().next().value ?? sources.chats.values().next().value : undefined;
  if (new Set([...held.owners, ...sources.owners]).size > 1 ||
    (primary == null && parent?.connection_id != null && predecessor && parent.connection_id !== predecessor.connection_id
      && !canRestoreParentConnection(predecessor, parent.origin_id))) {
    throw new ToolUserError('A replacement cannot inherit a different source connection.', 409);
  }

  const resources = [...held.resources, ...sources.resources];
  // A private replacement can inherit its source's own resources alongside
  // the old chat gate. Never let the draft itself replace that gate with a group.
  const currentChat = sources.chats.size > 0 || parent?.owner_only_chat;
  if (currentChat || predecessor?.owner_only_chat) {
    const unsafeMix = resources.length > 0 && (currentChat || !sources.connections.size);
    if (unsafeMix || (entityIds.length && (await sql`
      SELECT 1 FROM entities r JOIN entity_types et ON et.id = r.entity_type_id
        AND et.organization_id = r.organization_id AND et.slug = '$resource'
      WHERE r.organization_id = ${organizationId} AND r.id = ANY(${pgBigintArray(entityIds)}::bigint[])
      LIMIT 1`).length)) {
      throw new ToolUserError('An output cannot combine owner-only chat content with resource stamps.', 409);
    }
  }
  // origin_parent_id is inherited when a revision omits its parent. Its
  // connection namespace must survive too, even when another source is private.
  const threadSource = parent ?? (predecessor?.origin_parent_id ? predecessor : undefined);
  const connectionId = threadSource ? threadSource.connection_id : primary ?? predecessor?.connection_id ?? null;
  const required = new Set([...held.required, ...sources.required]);
  const unstamped = new Set([...held.unstamped, ...sources.unstamped]);
  // The primary FK is already enforced on every read. Preserve an unstamped
  // source's separate gate if adding a resource would disable it.
  if (connectionId != null) {
    required.delete(connectionId);
    if (!resources.length) unstamped.delete(connectionId);
  }
  const sorted = (ids: Set<number>) => [...ids].sort((a, b) => a - b);
  return {
    entityIds: [...new Set([...entityIds, ...resources])],
    connectionId,
    metadata: required.size || unstamped.size
      ? { [SOURCE_CONNECTIONS]: { required: sorted(required), unstamped: sorted(unstamped) } } : {},
  };
}
