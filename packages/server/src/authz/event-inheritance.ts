import { type DbClient, parsePgNumberArray, pgBigintArray } from '../db/client';
import { ToolUserError } from '../utils/errors';
import { type EventReadScope, eventReadSql } from './event-read-scope';
import { ownerOnlyConnectionSql } from './resource-visibility';

interface EventSource {
  origin_id: string | null;
  origin_parent_id: string | null;
  document_origin: string | null;
  source_url: string | null;
  connection_id: number | null;
  /** The one user who may read this event, when its connection is theirs alone. */
  private_to: string | null;
  resources: number[];
}

/** Recheck the writer's current access, even for a previously issued window
 * token. Inherit only ACL entities, never unrelated business record links. */
export async function requireReadableEvent(sql: DbClient, read: EventReadScope, id: number): Promise<EventSource> {
  const params: unknown[] = [id];
  const readable = eventReadSql(read, 'e', params);
  const [row] = await sql.unsafe<EventSource>(`
    SELECT e.origin_id, e.source_url, e.connection_id, e.origin_parent_id,
      e.metadata->>'_lobu_document_origin' AS document_origin,
      (SELECT c.created_by FROM connections c
        WHERE c.id = e.connection_id AND ${ownerOnlyConnectionSql('c')}) AS private_to,
      ARRAY(SELECT r.id FROM entities r JOIN entity_types et ON et.id = r.entity_type_id
        AND et.organization_id = r.organization_id AND et.slug = '$resource'
        WHERE r.organization_id = e.organization_id AND r.id = ANY(e.entity_ids)) AS resources
    FROM events e
    WHERE e.id = $1::bigint
      ${readable}`, params);
  if (!row) throw new ToolUserError('The memory was not found or is not readable by this caller.', 404, 'NOT_FOUND');
  return { ...row, resources: parsePgNumberArray(row.resources) };
}

/** What limits a text made from everything a run read. */
export interface RunSourceAccess {
  /** Owner-only connection to store the text under; null when every connection is shared. */
  connectionId: number | null;
  privateTo: string | null;
  /** Every restricted resource among the sources. Readers need all of them. */
  resources: number[];
}

/** The combined limits of a run's stored source events and live source feeds. */
export async function loadRunSourceAccess(
  sql: DbClient, organizationId: string, eventIds: number[], feedIds: number[],
): Promise<RunSourceAccess> {
  if (eventIds.length === 0 && feedIds.length === 0) return { connectionId: null, privateTo: null, resources: [] };
  const events = pgBigintArray(eventIds);
  // Deleted connections count too: their content stays hidden, and so must a
  // text made from it. Private ones come first, because the chat rule gives way
  // to a restricted resource on the same event and the private rule does not.
  const connections = await sql.unsafe<{ id: number; created_by: string | null }>(`
    SELECT c.id, c.created_by FROM connections c
    WHERE c.organization_id = $1 AND ${ownerOnlyConnectionSql('c')}
      AND c.id IN (
        SELECT connection_id FROM events WHERE organization_id = $1 AND id = ANY($2::bigint[])
        UNION ALL
        SELECT connection_id FROM feeds WHERE organization_id = $1 AND id = ANY($3::bigint[])
      )
    ORDER BY (c.visibility = 'org'), c.id`, [organizationId, events, pgBigintArray(feedIds)]);
  if (new Set(connections.map((row) => row.created_by)).size > 1) {
    throw new ToolUserError('An output cannot combine private connections of different people.', 409);
  }
  const resources = await sql.unsafe<{ id: number }>(`
    SELECT r.id FROM entities r
    JOIN entity_types et ON et.id = r.entity_type_id
      AND et.organization_id = r.organization_id AND et.slug = '$resource'
    WHERE r.organization_id = $1 AND r.id IN (
      SELECT unnest(entity_ids) FROM events WHERE organization_id = $1 AND id = ANY($2::bigint[])
    )
    ORDER BY r.id`, [organizationId, events]);
  return {
    connectionId: connections[0] ? Number(connections[0].id) : null,
    privateTo: connections[0]?.created_by ?? null,
    resources: resources.map((row) => Number(row.id)),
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
 * `sources` adds what an Automation run read. A private source outranks a shared
 * parent or predecessor, so a replacement can become stricter but never looser.
 */
export function inheritEventAccess(
  entityIds: number[], parent?: EventSource, predecessor?: EventSource, sources?: RunSourceAccess,
) {
  const inherited = {
    entityIds: [...new Set([
      ...entityIds, ...(parent?.resources ?? []), ...(predecessor?.resources ?? []), ...(sources?.resources ?? []),
    ])],
  };
  if (sources?.connectionId != null) {
    const held = [predecessor, parent].find((event) => event?.private_to != null);
    if (held && held.private_to !== sources.privateTo) {
      throw new ToolUserError('A replacement cannot inherit a different source connection.', 409);
    }
    return { ...inherited, connectionId: held?.connection_id ?? sources.connectionId };
  }
  if (parent?.connection_id != null && predecessor && parent.connection_id !== predecessor.connection_id
    && !canRestoreParentConnection(predecessor, parent.origin_id)) {
    throw new ToolUserError('A replacement cannot inherit a different source connection.', 409);
  }
  return { ...inherited, connectionId: predecessor?.connection_id ?? parent?.connection_id ?? null };
}
