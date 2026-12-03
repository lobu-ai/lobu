import { type DbClient, getDb } from '../db/client';
import { embeddableEventTextSql, getConfiguredEmbeddingModel } from '../utils/embeddings';
import logger from '../utils/logger';
import { isQueryCanceled } from '../utils/pg-errors';

const PAGE_SIZE = 5_000;
const MIN_PAGE_SIZE = 625;
const MAX_BIGINT = '9223372036854775807';

interface Cursor {
  cursor_created_at: string | null;
  cursor_id: string | null;
  completed: boolean;
}

interface EventKey {
  id: string;
  created_at: string;
}

// Keep bigint IDs and microsecond timestamps out of JS numeric/date arithmetic.
function bigintArray(ids: string[]): string {
  return `{${ids.join(',')}}`;
}

async function reconcilePage(db: DbClient, model: string, limit: number): Promise<void> {
  await db.begin(async (tx) => {
    await tx`SET LOCAL statement_timeout = '2s'`;
    const [lock] = await tx<{ acquired: boolean }>`
      SELECT pg_try_advisory_xact_lock(hashtext('lobu:embed_backfill'), hashtext('reconcile')) AS acquired
    `;
    if (!lock?.acquired) return;

    const [cursor] = await tx<Cursor>`
      SELECT cursor_created_at::text, cursor_id::text, completed_at IS NOT NULL AS completed
      FROM event_embedding_reconcile
      WHERE embedding_model = ${model}
    `;
    if (cursor?.completed) return;
    if (!cursor) {
      // The queue is shared by model generations. Invalidate the previous
      // cursor so a rollback also walks history and can recover its work.
      await tx`DELETE FROM event_embedding_reconcile WHERE embedding_model <> ${model}`;
    }

    // Page the existing partial index before testing eligibility and vectors.
    // The cursor follows every visited key, including rows we won't enqueue.
    const page = await tx<EventKey>`
      SELECT id::text AS id, created_at::text AS created_at
      FROM events
      WHERE payload_text IS NOT NULL AND payload_text <> ''
        AND (events.created_at, events.id) < (
          ${cursor?.cursor_created_at ?? 'infinity'}::text::timestamptz,
          ${cursor?.cursor_id ?? MAX_BIGINT}::text::bigint
        )
      ORDER BY events.created_at DESC, events.id DESC
      LIMIT ${limit}
    `;
    if (page.length) {
      // Follow the writers' event → vector lock order. Take a new statement
      // snapshot after acquiring the locks so a racing embedding write or
      // supersede has committed before deciding whether the event is pending.
      const live = await tx<{ id: string }>`
        SELECT e.id::text AS id
        FROM events e
        WHERE e.id = ANY(${bigintArray(page.map((row) => row.id))}::bigint[])
          AND e.organization_id IS NOT NULL
          AND e.superseded_by IS NULL
          AND ${tx.unsafe(embeddableEventTextSql('e'))}
        ORDER BY e.id
        FOR NO KEY UPDATE OF e
      `;
      await tx`
        INSERT INTO event_embedding_outbox (event_id, organization_id)
        SELECT e.id, e.organization_id
        FROM events e
        LEFT JOIN LATERAL (
          SELECT true AS found
          FROM event_embeddings emb
          WHERE emb.event_id = e.id AND emb.embedding_model = ${model} AND emb.chunk_index = 0
          LIMIT 1
        ) existing ON true
        WHERE e.id = ANY(${bigintArray(live.map((row) => row.id))}::bigint[])
          AND existing.found IS NULL
        ON CONFLICT (event_id) DO NOTHING
      `;
    }
    const last = page.at(-1);
    await tx`
      INSERT INTO event_embedding_reconcile (embedding_model, cursor_created_at, cursor_id, completed_at)
      VALUES (
        ${model},
        ${last?.created_at ?? cursor?.cursor_created_at ?? null}::text::timestamptz,
        ${last?.id ?? cursor?.cursor_id ?? null}::text::bigint,
        CASE WHEN ${page.length < limit}::boolean THEN now() ELSE NULL END
      )
      ON CONFLICT (embedding_model) DO UPDATE
      SET cursor_created_at = EXCLUDED.cursor_created_at,
          cursor_id = EXCLUDED.cursor_id,
          completed_at = EXCLUDED.completed_at
    `;
  });
}

/** Advance the historical walk once per scheduled tick, across all replicas. */
export async function reconcileEmbeddingOutbox(): Promise<void> {
  const db = getDb();
  const model = getConfiguredEmbeddingModel();
  for (let pageSize = PAGE_SIZE; pageSize >= MIN_PAGE_SIZE; pageSize /= 2) {
    try {
      await reconcilePage(db, model, pageSize);
      return;
    } catch (error) {
      if (!isQueryCanceled(error)) throw error;
      // The transaction rolled back, preserving both the cursor and the queue.
      logger.warn({ pageSize }, '[EmbedBackfill] Outbox reconciliation timed out');
    }
  }
}
