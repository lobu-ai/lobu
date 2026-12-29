import { type DbClient, parsePgNumberArray, pgBigintArray } from '../db/client';
import { ToolUserError } from '../utils/errors';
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

/** The combined limits of a run's stored source events and live source feeds. */
export async function loadRunSourceAccess(
  sql: DbClient, organizationId: string, eventIds: number[], feedIds: number[],
) {
  if (eventIds.length === 0 && feedIds.length === 0) return combineLimits([]);
  const rows = await sql.unsafe<SourceLimit>(`
    SELECT ${sourceLimitsSql()}
    FROM (
      SELECT organization_id, connection_id, entity_ids, metadata FROM events
      WHERE organization_id = $1 AND id = ANY($2::bigint[])
      UNION ALL
      SELECT organization_id, connection_id, entity_ids, NULL::jsonb FROM feeds
      WHERE organization_id = $1 AND id = ANY($3::bigint[])
    ) e ${limitJoinSql} ORDER BY e.connection_id`, [organizationId, pgBigintArray(eventIds), pgBigintArray(feedIds)]);
  return combineLimits(rows.map(sourceLimit));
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
 * namespace and enforce the other source limits alongside it.
 */
export async function inheritEventAccess(
  sql: DbClient, organizationId: string, entityIds: number[], parent?: EventSource, predecessor?: EventSource,
  sources = combineLimits([]),
) {
  const held = combineLimits([parent, predecessor].filter((event): event is EventSource => !!event));
  // Never promote a secondary requirement to the FK: an inherited chat
  // must still require its owner even when the new event has resource stamps.
  const primary = sources.connections.values().next().value ?? sources.chats.values().next().value;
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
