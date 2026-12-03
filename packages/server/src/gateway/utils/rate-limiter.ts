import { getDb } from "../../db/client.js";

/**
 * Sweep expired `public.rate_limits` rows. Safe to call periodically.
 *
 * The `rate_limits` table is a fixed-window counter — one row per key, with
 * `(count, window_started_at, expires_at)`. This helper just drains stale rows
 * so the table doesn't grow unbounded.
 */
export async function sweepExpiredRateLimits(): Promise<number> {
  const sql = getDb();
  const rows = await sql`
    WITH deleted AS (
      DELETE FROM rate_limits WHERE key IN (
        SELECT key FROM rate_limits WHERE expires_at <= now()
        ORDER BY expires_at, key LIMIT 5000 FOR UPDATE SKIP LOCKED
      ) RETURNING key
    )
    SELECT count(*)::int AS count FROM deleted
  `;
  return Number((rows[0] as { count?: number } | undefined)?.count ?? 0);
}

/** The Activity reader applies the same cutoff even if a sweep falls behind. */
export async function sweepExpiredQuotaHistory(): Promise<number> {
  const rows = await getDb()`DELETE FROM operation_quota_decisions WHERE id IN (
    SELECT id FROM operation_quota_decisions WHERE decided_at <= now() - interval '30 days'
    ORDER BY decided_at,id LIMIT 5000 FOR UPDATE SKIP LOCKED
  )`;
  return rows.count;
}
