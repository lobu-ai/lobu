import { type DbClient, parsePgNumberArray } from '../db/client';
import { ToolUserError } from '../utils/errors';
import { compileConnectionFkVisibility } from './connection-visibility';
import { compileResourceVisibility } from './resource-visibility';
import type { AuthzScope } from './scope';

interface EventSource {
  origin_id: string | null;
  source_url: string | null;
  connection_id: number | null;
  resources: number[];
}

/** Recheck the writer's current access, even for a previously issued window
 * token. Inherit only ACL entities, never unrelated business record links. */
export async function requireReadableEvent(sql: DbClient, scope: AuthzScope, id: number): Promise<EventSource> {
  const conn = compileConnectionFkVisibility(scope, 3, 'e');
  const resource = compileResourceVisibility(scope, 3 + conn.params.length, 'e');
  const [row] = await sql.unsafe<EventSource>(`
    SELECT e.origin_id, e.source_url, e.connection_id,
      ARRAY(SELECT r.id FROM entities r JOIN entity_types et ON et.id = r.entity_type_id
        AND et.organization_id = r.organization_id AND et.slug = '$resource'
        WHERE r.organization_id = e.organization_id AND r.id = ANY(e.entity_ids)) AS resources
    FROM events e
    WHERE e.organization_id = $1::text AND e.id = $2::bigint
      ${conn.sql} ${resource.sql}`, [scope.organizationId, id, ...conn.params, ...resource.params]);
  if (!row) throw new ToolUserError('The memory was not found or is not readable by this caller.', 404, 'NOT_FOUND');
  return { ...row, resources: parsePgNumberArray(row.resources) };
}

/** A successor keeps its predecessor's connection by construction. Reject
 * a new parent if that chain would silently discard the parent's scope. */
export function inheritEventAccess(entityIds: number[], parent?: EventSource, predecessor?: EventSource) {
  if (parent?.connection_id != null && predecessor && parent.connection_id !== predecessor.connection_id) {
    throw new ToolUserError('A replacement cannot inherit a different source connection.', 409);
  }
  return {
    connectionId: predecessor?.connection_id ?? parent?.connection_id ?? null,
    entityIds: [...new Set([...entityIds, ...(parent?.resources ?? []), ...(predecessor?.resources ?? [])])],
  };
}
