import { type DbClient, pgBigintArray } from '../db/client';

/** The bound entities an Automation script receives in its context. */
export async function loadScriptEntities(
  sql: DbClient,
  organizationId: string,
  entityIds: number[],
) {
  if (entityIds.length === 0) return [];
  const rows = await sql<{
    id: number;
    name: string;
    entity_type: string;
    metadata: Record<string, unknown> | null;
  }>`
    SELECT e.id, e.name, et.slug AS entity_type, e.metadata
    FROM entities e JOIN entity_types et ON et.id = e.entity_type_id
    WHERE e.id = ANY(${pgBigintArray(entityIds)}::bigint[])
      AND e.organization_id = ${organizationId}
  `;
  return rows.map((e) => ({
    id: Number(e.id),
    name: e.name,
    entity_type: e.entity_type,
    metadata: e.metadata ?? {},
  }));
}
