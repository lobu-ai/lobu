import { getDb } from "../../db/client.js";

const SWEEP_BATCH = 5000;
const SWEEP_BUDGET_MS = 30_000;

/** Deletes in batches until one comes back short or the time budget is spent. */
async function sweepInBatches(deleteBatch: () => Promise<number>): Promise<number> {
  const started = Date.now();
  let total = 0;
  for (;;) {
    const deleted = await deleteBatch();
    total += deleted;
    if (deleted < SWEEP_BATCH || Date.now() - started >= SWEEP_BUDGET_MS) return total;
  }
}

/**
 * Sweep expired `public.rate_limits` rows. Safe to call periodically.
 *
 * The `rate_limits` table is a fixed-window counter — one row per key, with
 * `(count, window_started_at, expires_at)`. This helper just drains stale rows
 * so the table doesn't grow unbounded.
 */
export async function sweepExpiredRateLimits(): Promise<number> {
  const sql = getDb();
  return sweepInBatches(async () => {
    const rows = await sql`
      WITH deleted AS (
        DELETE FROM rate_limits WHERE key IN (
          SELECT key FROM rate_limits WHERE expires_at <= now()
          ORDER BY expires_at, key LIMIT ${SWEEP_BATCH} FOR UPDATE SKIP LOCKED
        ) RETURNING key
      )
      SELECT count(*)::int AS count FROM deleted
    `;
    return Number((rows[0] as { count?: number } | undefined)?.count ?? 0);
  });
}

/** The Activity reader applies the same cutoff even if a sweep falls behind. */
export async function sweepExpiredQuotaHistory(): Promise<number> {
  const sql = getDb();
  return sweepInBatches(async () => {
    const rows = await sql`DELETE FROM operation_quota_decisions WHERE id IN (
      SELECT id FROM operation_quota_decisions WHERE decided_at <= now() - interval '30 days'
      ORDER BY decided_at,id LIMIT ${SWEEP_BATCH} FOR UPDATE SKIP LOCKED
    )`;
    return rows.count;
  });
}
