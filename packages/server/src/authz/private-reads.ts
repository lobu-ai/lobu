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
 * and `connection_ids` is not read by any visibility rule. So a list that cannot
 * be written never fails the read or the change it describes: it is logged.
 */
import { encodeExternalAutomationClaimOwner } from '../automations/external-claim-owner';
import { trustedSessionAutomation } from '../automations/automation-source';
import { type DbClient, getDb, pgBigintArray } from '../db/client';
import type { ToolContext } from '../tools/registry';
import logger from '../utils/logger';
import { runReadsSql, withReads } from './event-inheritance';
import { chatConnectionSql, neverGraphedSql, SOURCE_CONNECTIONS } from './resource-visibility';
import type { AuthzScope } from './scope';

/** Who is reading: enough to find the Automation run behind a call. */
export type RunReader = Pick<
  ToolContext,
  'organizationId' | 'userId' | 'agentId' | 'clientId' | 'actingAutomationId' | 'actingRunId' | 'sourceContext'
>;

/** How a run reached a private connection, for the log line only. */
type ReadVia = 'operation' | 'live_read' | 'stored_items' | 'sql_query' | 'earlier_run';

/** What was read, in the reader's workspace. */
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
 * be, or every window of this workspace it holds an unexpired lease on. An app
 * working through a window names no run on its other calls, so each of its open
 * windows counts. `held` is checked again when a run's list is written.
 */
async function runsOfReader(sql: DbClient, reader: RunReader) {
  const session = trustedSessionAutomation(reader);
  if (session) {
    if (session.runId == null) return null;
    // A connector's inner call carries the operation that made it. That names
    // its run, or only its Automation, which runs one window at a time.
    const rows = await sql<{ id: number }>`
      SELECT id FROM runs WHERE run_type = 'automation' AND automation_id = ${session.automationId} AND id = (
        SELECT CASE WHEN r.run_type = 'automation' THEN r.id ELSE COALESCE(r.parent_run_id, (
          SELECT w.id FROM runs w WHERE w.automation_id = ${session.automationId}
            AND w.run_type = 'automation' AND w.status = 'running')) END
        FROM runs r WHERE r.id = ${session.runId})`;
    return rows.length === 0 ? null : { ids: rows.map((row) => Number(row.id)), held: (db: DbClient) => db`TRUE` };
  }
  if (!reader.userId && !reader.agentId && !reader.clientId) return null;
  const held = (db: DbClient) => db`organization_id = ${reader.organizationId}
    AND run_type = 'automation' AND automation_id IS NOT NULL AND status = 'running'
    AND claimed_by = ${encodeExternalAutomationClaimOwner(reader)} AND expires_at > current_timestamp`;
  const rows = await sql<{ id: number }>`SELECT id FROM runs WHERE ${held(sql)}`;
  return rows.length === 0 ? null : { ids: rows.map((row) => Number(row.id)), held };
}

/**
 * The private connections among these sources: not shared with the workspace, or
 * a chat connection whose messages name no group, which only its owner reads
 * (the rule `compileResourceVisibility` applies to the stored event).
 */
async function privateConnectionsOf(sql: DbClient, organizationId: string, sources: ReadSources): Promise<number[]> {
  const ids = (key: keyof ReadSources) => pgBigintArray(sources[key] ?? []);
  const grouped = (entityIds: string) => sql.unsafe(`EXISTS (
    SELECT 1 FROM entities r JOIN entity_types et ON et.id = r.entity_type_id
      AND et.organization_id = r.organization_id AND et.slug = '$resource'
    WHERE r.id = ANY(${entityIds}))`);
  const rows = await sql<{ id: number }>`
    WITH earlier AS MATERIALIZED (
      SELECT id, ${runReadsSql(sql)} AS read FROM runs
      WHERE id = ANY(${ids('runIds')}::bigint[]) AND organization_id = ${organizationId} AND run_type = 'automation'
    ), item AS MATERIALIZED (
      SELECT e.connection_id, e.entity_ids, e.metadata -> ${SOURCE_CONNECTIONS}::text AS others
      FROM events e WHERE e.organization_id = ${organizationId} AND e.id = ANY(${ids('eventIds')}::bigint[] || ARRAY(
        SELECT jsonb_array_elements_text(read -> 'event_ids')::bigint FROM earlier
        UNION ALL
        SELECT link.event_id FROM automation_run_events link JOIN earlier ON link.run_id = earlier.id
        UNION ALL
        SELECT made.id FROM events made JOIN earlier ON made.run_id = earlier.id
        WHERE made.organization_id = ${organizationId} AND made.metadata ? 'automation_output'))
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
      SELECT c.id, NOT ${sql.unsafe(neverGraphedSql('c', 'c.organization_id'))}
      FROM channel_messages m JOIN connections c ON c.organization_id = m.organization_id
        AND c.slug IN (m.connection_id, 'agentconn-' || m.connection_id)
      WHERE m.id = ANY(${ids('messageIds')}::bigint[])
    )
    SELECT DISTINCT c.id FROM used JOIN connections c ON c.id = used.connection_id
    WHERE c.organization_id = ${organizationId}
      AND (c.visibility <> 'org' OR (NOT used.grouped AND ${sql.unsafe(chatConnectionSql('c'))}))
    ORDER BY c.id`;
  return rows.map((row) => Number(row.id));
}

/** Do `work` apart from the caller and with short waits, so a busy run row or a failure never reaches the caller. */
async function aside(
  reader: RunReader, failure: string,
  work: (tx: DbClient, runs: NonNullable<Awaited<ReturnType<typeof runsOfReader>>>) => Promise<void>,
): Promise<void> {
  try {
    const runs = await runsOfReader(getDb(), reader);
    if (!runs) return;
    await getDb().begin(async (tx) => {
      await tx`SELECT set_config('lock_timeout', '1s', true), set_config('statement_timeout', '5s', true)`;
      await work(tx, runs);
    });
  } catch (err) {
    logger.error({ err }, failure);
  }
}

/**
 * Put the private connections a run read on its list. `read` names them; it
 * runs only for an Automation run, so an ordinary caller pays for one lease
 * lookup at most.
 */
async function recordPrivateReads(
  reader: RunReader, via: ReadVia, read: (sql: DbClient) => Promise<number[]>,
): Promise<void> {
  await aside(reader, 'Private reads of an Automation run could not be recorded', async (sql, runs) => {
    const connectionIds = await read(sql);
    if (connectionIds.length === 0) return;
    const added = await sql<{ id: number; automation_id: number }>`
      UPDATE runs SET run_metadata = ${withReads(sql, { connection_ids: connectionIds })}
      WHERE id = ANY(${pgBigintArray(runs.ids)}::bigint[]) AND ${runs.held(sql)}
        AND NOT ${runReadsSql(sql)} @> ${sql.json({ connection_ids: connectionIds })}::jsonb
      RETURNING id, automation_id`;
    for (const run of added) {
      logger.info(
        { automation_id: Number(run.automation_id), run_id: Number(run.id), connection_ids: connectionIds, via },
        'Automation run read a private account'
      );
    }
  });
}

/** Record the private connections among named sources. Nothing to do for a caller that runs no Automation. */
export async function recordSourceReads(reader: RunReader, via: ReadVia, sources: ReadSources): Promise<void> {
  if (Object.values(sources).every((ids) => !ids?.length)) return;
  await recordPrivateReads(reader, via, (sql) => privateConnectionsOf(sql, reader.organizationId, sources));
}

const STORED_ITEM_TABLES = ['events', 'event_classifications'];

/**
 * Record a SQL query over stored content. The rows a query returns do not say
 * which items they came from, so every private connection of the reader with
 * content in the tables it names counts as read. A connection that is only read
 * live counts too: what an Automation saved from it is a stored item.
 */
export async function recordSqlReads(
  reader: RunReader, scope: Pick<AuthzScope, 'organizationId' | 'principal'>, tableRefs: string[],
): Promise<void> {
  const items = tableRefs.some((table) => STORED_ITEM_TABLES.includes(table));
  const messages = tableRefs.includes('channel_messages');
  if (scope.principal == null || (!items && !messages)) return;
  await recordPrivateReads(reader, 'sql_query', async (sql) => {
    const chat = sql.unsafe(chatConnectionSql('c'));
    const rows = await sql<{ id: number }>`
      SELECT c.id FROM connections c
      WHERE c.organization_id = ${scope.organizationId} AND c.created_by = ${scope.principal} AND c.deleted_at IS NULL
        AND (c.visibility <> 'org' OR (${chat} AND ${sql.unsafe(neverGraphedSql('c', 'c.organization_id'))}))
        AND ((${items} AND (EXISTS (SELECT 1 FROM events e WHERE e.connection_id = c.id)
            OR EXISTS (SELECT 1 FROM feeds f WHERE f.connection_id = c.id AND f.deleted_at IS NULL)))
          OR (${messages} AND ${chat}))
      ORDER BY c.id`;
    return rows.map((row) => Number(row.id));
  });
}

/**
 * Log a change to something the workspace shares when the run that made it read
 * a private account, so the Automations that need their creator's approval to
 * keep sharing can be listed before any change is stopped.
 */
export async function logPrivateRunChange(
  reader: RunReader, change: { tool: string; action: string },
): Promise<void> {
  await aside(reader, 'A change by an Automation run could not be checked for private reads', async (sql, runs) => {
    for (const runId of runs.ids) {
      const [row] = await sql<{ organization_id: string; automation_id: number }>`
        SELECT organization_id, automation_id FROM runs WHERE id = ${runId}`;
      const connectionIds = await privateConnectionsOf(sql, row.organization_id, { runIds: [runId] });
      if (connectionIds.length === 0) continue;
      logger.info(
        { automation_id: Number(row.automation_id), run_id: runId, connection_ids: connectionIds, ...change },
        'Automation run changed shared data after reading a private account'
      );
    }
  });
}
