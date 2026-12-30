/**
 * One-off backfill: add the words without accents to `events.search_tsv` for
 * rows written before migration 20261229080000_events_search_tsv_fold_accents.
 *
 * Fires the column's own trigger, so a backfilled row is identical to a newly
 * written one. It changes that search column only, never the text: the
 * append-only rule on events holds.
 *
 * Walks rows by id, a short transaction per batch, and pauses at least as long
 * as the batch took. A batch that hits its time or lock limit is rolled back and
 * tried again at half the size, down to one row. Rows already folded are left
 * alone, so a rerun is safe; `afterId` skips straight to where the last run
 * stopped. Superseded rows are read but not written: search does not use them.
 */

import type { DbClient } from '../db/client';
import { isDeadlockDetected, isLockTimeout, isQueryCanceled } from '../utils/pg-errors';

export interface BackfillFoldedSearchWordsOptions {
  db: DbClient;
  /** Rows read per batch. */
  batchSize?: number;
  /** Shortest pause between batches. */
  sleepMs?: number;
  /** Continue after this event id. */
  afterId?: string;
  /** Stop after this many batches, for a trial run. */
  maxBatches?: number;
  /** Write. Otherwise only count the rows that would change. */
  execute?: boolean;
  log?: (message: string) => void;
}

export interface BackfillFoldedSearchWordsReport {
  scanned: number;
  folded: number;
  /** Pass as `afterId` to continue. */
  lastId: string;
  done: boolean;
}

// A row already folded has words at weight D. One whose text folds to no new word,
// such as a lone dash, is not written.
const TODO_SQL = `
  WITH page AS MATERIALIZED (
    SELECT id, superseded_by, COALESCE(search_tsv, '') AS words, title, payload_text
    FROM events
    WHERE id > $1::bigint
    ORDER BY id
    LIMIT $2::int
  ), todo AS MATERIALIZED (
    SELECT id FROM page
    WHERE superseded_by IS NULL
      AND ts_filter(words, '{D}'::"char"[]) = ''::tsvector
      AND public.add_folded_search_words(words, title, payload_text) <> words
  )`;
const COUNT_SQL = `${TODO_SQL}
  SELECT (SELECT MAX(id) FROM page)::text AS last_id, (SELECT COUNT(*) FROM page)::int AS scanned,
    (SELECT COUNT(*) FROM todo)::int AS folded`;
const FOLD_SQL = `${TODO_SQL}, updated AS (
    UPDATE events e SET payload_text = e.payload_text FROM todo WHERE e.id = todo.id RETURNING e.id
  )
  SELECT (SELECT MAX(id) FROM page)::text AS last_id, (SELECT COUNT(*) FROM page)::int AS scanned,
    (SELECT COUNT(*) FROM updated)::int AS folded`;

export async function backfillFoldedSearchWords(
  options: BackfillFoldedSearchWordsOptions
): Promise<BackfillFoldedSearchWordsReport> {
  const { db, sleepMs = 200, maxBatches = Number.POSITIVE_INFINITY, execute = false } = options;
  const log = options.log ?? (() => {});
  // Every updated row is written to each index on events, so a run of accented
  // rows must stay a short transaction.
  const fullSize = options.batchSize ?? 250;
  if (!Number.isInteger(fullSize) || fullSize < 1) throw new Error('batchSize must be a whole number of at least 1');
  if (!Number.isFinite(sleepMs) || sleepMs < 0) throw new Error('sleepMs must not be negative');

  const report = { scanned: 0, folded: 0, lastId: options.afterId ?? '0', done: false };
  let size = fullSize;
  for (let batch = 0; batch < maxBatches; ) {
    const startedAt = performance.now();
    let page: { last_id: string | null; scanned: number; folded: number };
    try {
      page = await db.begin(async (tx) => {
        await tx.unsafe(`SET LOCAL lock_timeout = '1s'; SET LOCAL statement_timeout = '10s'`);
        const [row] = await tx.unsafe<typeof page>(execute ? FOLD_SQL : COUNT_SQL, [report.lastId, size]);
        return row;
      });
    } catch (error) {
      const retryable = isQueryCanceled(error) || isLockTimeout(error) || isDeadlockDetected(error);
      if (!retryable || size === 1) {
        log(`stopped; continue with --after ${report.lastId}`);
        throw error;
      }
      size = Math.floor(size / 2);
      await pause(Math.max(sleepMs, performance.now() - startedAt));
      continue;
    }
    batch++;
    report.scanned += page.scanned;
    report.folded += page.folded;
    report.lastId = page.last_id ?? report.lastId;
    if (page.scanned < size) {
      report.done = true;
      break;
    }
    log(`read ${report.scanned}, ${execute ? 'folded' : 'would fold'} ${report.folded}, last id ${report.lastId}`);
    // Back up slowly, so a stretch of large rows does not fail every other batch.
    size = Math.min(fullSize, size + Math.ceil(fullSize / 10));
    await pause(Math.max(sleepMs, performance.now() - startedAt));
  }
  return report;
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
