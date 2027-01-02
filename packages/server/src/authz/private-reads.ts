/**
 * What an Automation run read from private accounts while it was running.
 *
 * A run reaches private connections only as its creator, yet what it writes is
 * read by the whole workspace. Its declared sources are already on
 * `runs.run_metadata.read_sources`; this module adds the private connections it
 * looked up itself (an operation, a live read, a stored item, a SQL query), as
 * `connection_ids`, and logs the shared changes such a run makes.
 *
 * It records and logs only. Nothing here hides a result or refuses a change,
 * and `connection_ids` is not read by any visibility rule.
 */
import { encodeExternalAutomationClaimOwner } from '../automations/external-claim-owner';
import { trustedSessionAutomation } from '../automations/automation-source';
import { type DbClient, pgBigintArray } from '../db/client';
import type { ToolContext } from '../tools/registry';
import logger from '../utils/logger';
import { runReadsSql, withReads } from './event-inheritance';
import { chatConnectionSql, SOURCE_CONNECTIONS } from './resource-visibility';
import type { AuthzScope } from './scope';

/** Who is reading: enough to find the Automation run behind a call. */
export type RunReader = Pick<
  ToolContext,
  'userId' | 'agentId' | 'clientId' | 'actingAutomationId' | 'actingRunId' | 'sourceContext'
>;

/** How a run reached a private connection, for the log line only. */
type ReadVia = 'operation' | 'live_read' | 'stored_items' | 'sql_query' | 'earlier_run';

interface ReadSources {
  connectionIds?: number[];
  feedIds?: number[];
  eventIds?: number[];
  /** `channel_messages` rows. */
  messageIds?: number[];
  /** Automation runs, whose results carry whatever they read. */
  runIds?: number[];
}

/**
 * The Automation runs a caller is executing: the one its session is trusted to
 * be, or every window it holds an unexpired lease on. An app working through a
 * window names no run on its other calls, so each of its open windows counts.
 */
async function runsOfReader(sql: DbClient, reader: RunReader): Promise<number[]> {
  const session = trustedSessionAutomation(reader);
  if (session) return session.runId == null ? [] : [session.runId];
  if (!reader.userId && !reader.agentId && !reader.clientId) return [];
  const rows = await sql<{ id: number }>`
    SELECT id FROM runs
    WHERE run_type = 'automation' AND status = 'running'
      AND claimed_by = ${encodeExternalAutomationClaimOwner(reader)}
      AND expires_at > current_timestamp`;
  return rows.map((row) => Number(row.id));
}

/**
 * The private connections among these sources: not shared with the workspace, or
 * a chat connection whose messages name no group, which only its owner reads
 * (the rule `compileResourceVisibility` applies to the stored event).
 */
async function privateConnectionsOf(sql: DbClient, sources: ReadSources): Promise<number[]> {
  const ids = (key: keyof ReadSources) => pgBigintArray(sources[key] ?? []);
  const grouped = (entityIds: string) => sql.unsafe(`EXISTS (
    SELECT 1 FROM entities r JOIN entity_types et ON et.id = r.entity_type_id
      AND et.organization_id = r.organization_id AND et.slug = '$resource'
    WHERE r.id = ANY(${entityIds}))`);
  const rows = await sql<{ id: number }>`
    WITH earlier AS MATERIALIZED (
      SELECT ${runReadsSql(sql)} AS read FROM runs WHERE id = ANY(${ids('runIds')}::bigint[])
    ), item AS MATERIALIZED (
      SELECT e.connection_id, e.entity_ids, e.metadata -> ${SOURCE_CONNECTIONS}::text AS others
      FROM events e WHERE e.id = ANY(${ids('eventIds')}::bigint[] || ARRAY(
        SELECT jsonb_array_elements_text(read -> 'event_ids')::bigint FROM earlier))
    ), used AS (
      SELECT unnest(${ids('connectionIds')}::bigint[] || ARRAY(
        SELECT jsonb_array_elements_text(read -> 'connection_ids')::bigint FROM earlier)) AS connection_id, TRUE AS grouped
      UNION ALL
      SELECT f.connection_id, ${grouped("COALESCE(f.entity_ids, '{}') || COALESCE(c.entity_ids, '{}')")}
      FROM feeds f JOIN connections c ON c.id = f.connection_id
      WHERE f.id = ANY(${ids('feedIds')}::bigint[] || ARRAY(
        SELECT jsonb_array_elements_text(read -> 'feed_ids')::bigint FROM earlier))
      UNION ALL
      SELECT connection_id, ${grouped('item.entity_ids')} FROM item
      UNION ALL
      SELECT jsonb_array_elements_text(others -> 'required')::bigint, TRUE FROM item
      UNION ALL
      SELECT jsonb_array_elements_text(others -> 'unstamped')::bigint, FALSE FROM item
      UNION ALL
      SELECT c.id, TRUE FROM channel_messages m JOIN connections c ON c.organization_id = m.organization_id
        AND c.slug IN (m.connection_id, 'agentconn-' || m.connection_id)
      WHERE m.id = ANY(${ids('messageIds')}::bigint[])
    )
    SELECT DISTINCT c.id FROM used JOIN connections c ON c.id = used.connection_id
    WHERE c.visibility <> 'org' OR (NOT used.grouped AND ${sql.unsafe(chatConnectionSql('c'))})
    ORDER BY c.id`;
  return rows.map((row) => Number(row.id));
}

/**
 * Put the private connections a run is about to read on its list, before it is
 * given what they hold. `read` names them; it runs only for an Automation run,
 * so an ordinary caller pays for one lease lookup at most.
 */
async function recordPrivateReads(
  sql: DbClient, reader: RunReader, via: ReadVia, read: () => Promise<number[]>,
): Promise<void> {
  const runIds = await runsOfReader(sql, reader);
  if (runIds.length === 0) return;
  const connectionIds = await read();
  if (connectionIds.length === 0) return;
  const added = await sql<{ id: number; automation_id: number }>`
    UPDATE runs SET run_metadata = ${withReads(sql, { connection_ids: connectionIds })}
    WHERE id = ANY(${pgBigintArray(runIds)}::bigint[])
      AND NOT ${runReadsSql(sql)} @> ${sql.json({ connection_ids: connectionIds })}::jsonb
    RETURNING id, automation_id`;
  for (const run of added) {
    logger.info(
      { automation_id: Number(run.automation_id), run_id: Number(run.id), connection_ids: connectionIds, via },
      'Automation run read a private account'
    );
  }
}

/** Record the private connections among named sources. Nothing to do for a caller that runs no Automation. */
export async function recordSourceReads(
  sql: DbClient, reader: RunReader, via: ReadVia, sources: ReadSources,
): Promise<void> {
  if (Object.values(sources).every((ids) => !ids?.length)) return;
  await recordPrivateReads(sql, reader, via, () => privateConnectionsOf(sql, sources));
}

const STORED_ITEM_TABLES = ['events', 'event_classifications'];

/**
 * Record a SQL query over stored content. The rows a query returns do not say
 * which items they came from, so every private connection of the reader with
 * content in the tables it names counts as read.
 */
export async function recordSqlReads(
  sql: DbClient, reader: RunReader, scope: AuthzScope, tableRefs: string[],
): Promise<void> {
  const items = tableRefs.some((table) => STORED_ITEM_TABLES.includes(table));
  const messages = tableRefs.includes('channel_messages');
  if (scope.principal == null || (!items && !messages)) return;
  await recordPrivateReads(sql, reader, 'sql_query', async () => {
    const rows = await sql<{ id: number }>`
      SELECT c.id FROM connections c
      WHERE c.organization_id = ${scope.organizationId} AND c.created_by = ${scope.principal}
        AND c.visibility <> 'org' AND c.deleted_at IS NULL
        AND ((${items} AND EXISTS (SELECT 1 FROM events e WHERE e.connection_id = c.id))
          OR (${messages} AND ${sql.unsafe(chatConnectionSql('c'))}))
      ORDER BY c.id`;
    return rows.map((row) => Number(row.id));
  });
}

/**
 * Log a change to something the workspace shares when the run making it read a
 * private account, so the Automations that need their creator's approval to keep
 * sharing can be listed before any change is stopped. `run` is the calling
 * session, or the id of a run being completed.
 */
export async function logPrivateRunChange(
  sql: DbClient, run: RunReader | number, change: { tool: string; action: string }, sources: ReadSources = {},
): Promise<void> {
  const runIds = typeof run === 'number' ? [run] : await runsOfReader(sql, run);
  if (runIds.length === 0) return;
  const connectionIds = await privateConnectionsOf(sql, { ...sources, runIds });
  if (connectionIds.length === 0) return;
  const runs = await sql<{ id: number; automation_id: number }>`
    SELECT id, automation_id FROM runs WHERE id = ANY(${pgBigintArray(runIds)}::bigint[])`;
  for (const { id, automation_id } of runs) {
    logger.info(
      { automation_id: Number(automation_id), run_id: Number(id), connection_ids: connectionIds, ...change },
      'Automation run changed shared data after reading a private account'
    );
  }
}
