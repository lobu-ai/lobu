import { sqlLiteral } from '../authz/connection-visibility';
import { type DbClient, getDb } from '../db/client';
import { DEVICE_QUERY_INLINE_KEY, DEVICE_QUERY_RESULT_KEY } from './device-query-contract';
import { DEVICE_FEED_READ_SCRUB_GRACE_SECONDS } from './device-feed-read-protocol';

export interface DeviceQueryResult {
  columns: string[];
  rows: Array<Array<string | number | null>>;
  truncated: boolean;
  truncated_reason?: 'max_rows' | 'max_bytes';
  elapsed_ms: number;
}

export function readDeviceQueryResult(value: unknown): DeviceQueryResult | null {
  if (!value || typeof value !== 'object' || Buffer.byteLength(JSON.stringify(value)) > 1_048_576) return null;
  const r = value as DeviceQueryResult;
  if (!Array.isArray(r.columns) || !r.columns.every((name) => typeof name === 'string') ||
      !Array.isArray(r.rows) || r.rows.length > 5000 || !r.rows.every((row) => Array.isArray(row) &&
        row.length === r.columns.length && row.every((cell) =>
          cell === null || typeof cell === 'string' || (typeof cell === 'number' && Number.isFinite(cell)))) ||
      typeof r.truncated !== 'boolean' ||
      (r.truncated ? r.truncated_reason !== 'max_rows' && r.truncated_reason !== 'max_bytes' : r.truncated_reason !== undefined) ||
      !Number.isSafeInteger(r.elapsed_ms) || r.elapsed_ms < 0) return null;
  const { columns, rows, truncated, truncated_reason, elapsed_ms } = r;
  return { columns, rows, truncated, ...(truncated_reason && { truncated_reason }), elapsed_ms };
}

/** Clear persisted rows before returning them to the already-authorized waiter. */
export async function consumeDeviceQueryResult(
  runId: number,
  organizationId: string,
  reader: { waiter: true } | { userId: string },
): Promise<DeviceQueryResult | null> {
  const db = getDb();
  return db.begin(async (tx) => {
    const [run] = await tx<{ action_output: unknown }>`
      SELECT action_output
      FROM runs
      WHERE id = ${runId} AND organization_id = ${organizationId}
        AND run_type = 'action' AND status = 'completed'
        AND run_metadata->>${DEVICE_QUERY_RESULT_KEY} = 'true'
        AND action_output IS NOT NULL
        ${'waiter' in reader ? tx`` : tx`
          AND created_by_user_id = ${reader.userId}
          AND run_metadata->>${DEVICE_QUERY_INLINE_KEY} IS DISTINCT FROM 'true'
        `}
      FOR UPDATE
    `;
    if (!run) return null;
    await tx`UPDATE runs SET action_output = NULL WHERE id = ${runId}`;
    return readDeviceQueryResult(run.action_output);
  });
}

export async function sweepAbandonedDeviceQueryResults(db: Pick<DbClient, 'unsafe'>): Promise<number> {
  // A generic plan needs the literal metadata key to use idx_runs_transient_reads.
  const result = await db.unsafe(
    `UPDATE runs SET action_output = NULL
     WHERE run_type = 'action' AND status IN ('completed', 'failed', 'timeout', 'cancelled')
       AND run_metadata->>${sqlLiteral(DEVICE_QUERY_RESULT_KEY)} = 'true' AND action_output IS NOT NULL
       AND COALESCE(completed_at, created_at) <= now() - ($1::int * interval '1 second')`,
    [DEVICE_FEED_READ_SCRUB_GRACE_SECONDS],
  );
  return Number(result.count ?? 0);
}
