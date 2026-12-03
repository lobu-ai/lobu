/**
 * Integration test for the embed-backfill scanner's rewritten queries.
 *
 * The scanner was changed from a `current_event_records` view + LEFT JOIN form
 * to a base-`events` correlated-NOT EXISTS form, ordered newest-first, so the
 * partial index idx_events_missing_embedding_backfill drives it (prod: ~1.4s →
 * ~4ms). This locks in the SEMANTICS that rewrite must preserve:
 *   - events with a current-model embedding are NOT enqueued
 *   - events with no embedding ARE enqueued
 *   - superseded events are NOT enqueued (the view's mask)
 *   - empty-payload events are NOT enqueued
 *   - the batch is collected newest-first (created_at DESC)
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../../index';
import { triggerEmbedBackfill } from '../../../scheduled/trigger-embed-backfill';
import { insertEvent } from '../../../utils/insert-event';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import {
  createTestConnection,
  createTestConnectorDefinition,
  createTestEntity,
  createTestOrganization,
  seedSystemEntityTypes,
} from '../../setup/test-fixtures';
import { post } from '../../setup/test-helpers';

const MODEL = 'Xenova/bge-base-en-v1.5';
const DIM = 768;

function vec(): number[] {
  const v = new Array(DIM).fill(0);
  v[0] = 1;
  return v;
}

describe('triggerEmbedBackfill query rewrite', () => {
  let orgId: string;
  let entityId: number;
  let connectionId: number;
  let originalModel: string | undefined;

  // ids of the events we expect (or not) to be enqueued
  const ids: Record<string, number> = {};

  beforeAll(async () => {
    originalModel = process.env.EMBEDDINGS_MODEL;
    process.env.EMBEDDINGS_MODEL = MODEL;

    await cleanupTestDatabase();
    await seedSystemEntityTypes();

    const org = await createTestOrganization({ name: 'Backfill Scan Org' });
    orgId = org.id;
    const entity = await createTestEntity({ name: 'Backfill Target', organization_id: org.id });
    entityId = entity.id;
    await createTestConnectorDefinition({
      key: 'backfill-connector',
      name: 'Backfill',
      organization_id: org.id,
    });
    const connection = await createTestConnection({
      organization_id: org.id,
      connector_key: 'backfill-connector',
      entity_ids: [entity.id],
    });
    connectionId = connection.id;

    const base = {
      entityIds: [entityId],
      organizationId: orgId,
      semanticType: 'content' as const,
      originType: 'content' as const,
      connectorKey: 'backfill-connector',
      connectionId,
    };

    // Inserted oldest → newest so created_at orders by insertion.
    // (1) Already embedded under the current model → must be EXCLUDED.
    ids.embedded = (
      await insertEvent({
        ...base,
        originId: 'embedded',
        title: 'embedded',
        content: 'already embedded content',
        occurredAt: new Date(),
        embedding: vec(),
        embeddingModel: MODEL,
      })
    ).id;

    // (2) Empty payload → must be EXCLUDED.
    ids.empty = (
      await insertEvent({
        ...base,
        originId: 'empty',
        title: 'empty',
        content: '',
        occurredAt: new Date(),
      })
    ).id;

    // (3) Unembedded, older → must be INCLUDED (second in DESC order).
    ids.unembeddedOld = (
      await insertEvent({
        ...base,
        originId: 'unembedded-old',
        title: 'unembedded old',
        content: 'older content needing an embedding',
        occurredAt: new Date(),
      })
    ).id;

    // (4) Original row that will be superseded, unembedded → must be EXCLUDED
    //     (masked by current_event_records).
    ids.superseded = (
      await insertEvent({
        ...base,
        originId: 'superseded-original',
        title: 'superseded original',
        content: 'this version is superseded and should not be backfilled',
        occurredAt: new Date(),
      })
    ).id;

    // (5) The superseding row, unembedded → must be INCLUDED.
    ids.superseding = (
      await insertEvent({
        ...base,
        originId: 'superseding',
        title: 'superseding',
        content: 'current version that supersedes the original',
        occurredAt: new Date(),
        supersedesEventId: ids.superseded,
      })
    ).id;

    // (6) Unembedded, newest → must be INCLUDED (first in DESC order).
    ids.unembeddedNew = (
      await insertEvent({
        ...base,
        originId: 'unembedded-new',
        title: 'unembedded new',
        content: 'newest content needing an embedding',
        occurredAt: new Date(),
      })
    ).id;
  });

  afterAll(() => {
    if (originalModel === undefined) delete process.env.EMBEDDINGS_MODEL;
    else process.env.EMBEDDINGS_MODEL = originalModel;
  });

  it('enqueues exactly the unembedded, non-superseded, non-empty events, newest-first', async () => {
    const result = await triggerEmbedBackfill({} as Env);
    expect(result.runsCreated).toBe(1);

    const sql = getTestDb();
    const rows = (await sql`
      SELECT action_input
      FROM runs
      WHERE organization_id = ${orgId} AND run_type = 'embed_backfill' AND status = 'pending'
    `) as Array<{ action_input: { event_ids: number[] } }>;
    expect(rows).toHaveLength(1);

    const enqueued = rows[0]!.action_input.event_ids;

    // Correct set: only the three genuine backlog rows.
    expect([...enqueued].sort((a, b) => a - b)).toEqual(
      [ids.unembeddedOld, ids.superseding, ids.unembeddedNew].sort((a, b) => a - b)
    );

    // Excluded: embedded, empty-payload, and the superseded original.
    expect(enqueued).not.toContain(ids.embedded);
    expect(enqueued).not.toContain(ids.empty);
    expect(enqueued).not.toContain(ids.superseded);

    // Newest-first: the last-inserted unembedded row comes before the older one.
    expect(enqueued.indexOf(ids.unembeddedNew)).toBeLessThan(enqueued.indexOf(ids.unembeddedOld));
  });

  it('does not stack a second run while one is active', async () => {
    // The pending run from the previous case must serialize retries.
    const result = await triggerEmbedBackfill({} as Env);
    expect(result.runsCreated).toBe(0);
  });

  it('re-enqueues the still-unembedded backlog after its run failed', async () => {
    // A failed run is terminal; it must not dead-end the backlog. It failed
    // long enough ago that the failure backoff has elapsed.
    const sql = getTestDb();
    await sql`
      UPDATE runs SET status = 'failed', completed_at = now() - interval '1 hour'
      WHERE organization_id = ${orgId} AND run_type = 'embed_backfill' AND status = 'pending'
    `;
    const result = await triggerEmbedBackfill({} as Env);
    expect(result.runsCreated).toBe(1);

    const rows = (await sql`
      SELECT action_input FROM runs
      WHERE organization_id = ${orgId} AND run_type = 'embed_backfill' AND status = 'pending'
    `) as Array<{ action_input: { event_ids: number[] } }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.action_input.event_ids).toEqual(
      expect.arrayContaining([ids.unembeddedOld, ids.superseding, ids.unembeddedNew])
    );
  });
});

describe('triggerEmbedBackfill org-per-tick cap (serialize)', () => {
  let originalModel: string | undefined;
  let originalCap: string | undefined;

  // Three orgs each carrying unembedded backlog, so discovery has more
  // candidates than any cap under test.
  beforeAll(async () => {
    originalModel = process.env.EMBEDDINGS_MODEL;
    originalCap = process.env.EMBED_BACKFILL_MAX_ORGS_PER_TICK;
    process.env.EMBEDDINGS_MODEL = MODEL;

    await cleanupTestDatabase();
    await seedSystemEntityTypes();

    for (let i = 0; i < 3; i++) {
      const org = await createTestOrganization({ name: `Cap Org ${i}` });
      const entity = await createTestEntity({ name: `Cap Target ${i}`, organization_id: org.id });
      await createTestConnectorDefinition({
        key: `cap-connector-${i}`,
        name: `Cap ${i}`,
        organization_id: org.id,
      });
      const connection = await createTestConnection({
        organization_id: org.id,
        connector_key: `cap-connector-${i}`,
        entity_ids: [entity.id],
      });
      await insertEvent({
        entityIds: [entity.id],
        organizationId: org.id,
        semanticType: 'content',
        originType: 'content',
        connectorKey: `cap-connector-${i}`,
        connectionId: connection.id,
        originId: `cap-unembedded-${i}`,
        title: `cap unembedded ${i}`,
        content: `org ${i} content needing an embedding`,
        occurredAt: new Date(),
      });
    }
  });

  afterAll(() => {
    if (originalModel === undefined) delete process.env.EMBEDDINGS_MODEL;
    else process.env.EMBEDDINGS_MODEL = originalModel;
    if (originalCap === undefined) delete process.env.EMBED_BACKFILL_MAX_ORGS_PER_TICK;
    else process.env.EMBED_BACKFILL_MAX_ORGS_PER_TICK = originalCap;
  });

  it('defaults to a single org per tick — concurrent runs never pile onto the single embeddings service', async () => {
    delete process.env.EMBED_BACKFILL_MAX_ORGS_PER_TICK;
    const result = await triggerEmbedBackfill({} as Env);
    expect(result.runsCreated).toBe(1);
  });

  it('dispatches up to EMBED_BACKFILL_MAX_ORGS_PER_TICK when the embeddings tier is scaled', async () => {
    const sql = getTestDb();
    // Clear the prior tick's run so all three orgs are eligible again
    // (createBackfillRun skips an org with an active run).
    await sql`DELETE FROM runs WHERE run_type = 'embed_backfill'`;

    process.env.EMBED_BACKFILL_MAX_ORGS_PER_TICK = '2';
    const result = await triggerEmbedBackfill({} as Env);
    expect(result.runsCreated).toBe(2);
  });
});

const FLEET_TOKEN = 'test-fleet-token';
const WORKER_ID = 'fleet-embed-drain';

/** Bulk-insert `count` unembedded memory events for an org, `ageSeconds` old, oldest first. */
async function seedBacklog(
  organizationId: string,
  count: number,
  label: string,
  ageSeconds = 0
): Promise<void> {
  const sql = getTestDb();
  await sql`
    INSERT INTO events (organization_id, origin_id, title, payload_text, semantic_type, created_at)
    SELECT ${organizationId}, ${label} || '-' || g, ${label} || ' ' || g,
           ${label} || ' memory number ' || g, 'note',
           clock_timestamp() - make_interval(secs => ${ageSeconds}::int) + g * interval '1 microsecond'
    FROM generate_series(1, ${count}) AS g
  `;
}

async function unembeddedCount(organizationId: string): Promise<number> {
  const [row] = (await getTestDb()`
    SELECT count(*)::int AS n
    FROM events e
    WHERE e.organization_id = ${organizationId}
      AND NOT EXISTS (
        SELECT 1 FROM event_embeddings emb
        WHERE emb.event_id = e.id AND emb.embedding_model = ${MODEL} AND emb.chunk_index = 0
      )
  `) as unknown as Array<{ n: number }>;
  return row!.n;
}

async function activeRuns(): Promise<Array<{ id: number; organization_id: string }>> {
  return (await getTestDb()`
    SELECT id::int AS id, organization_id FROM runs
    WHERE run_type = 'embed_backfill' AND status IN ('pending', 'claimed', 'running')
    ORDER BY id
  `) as unknown as Array<{ id: number; organization_id: string }>;
}

interface ClaimedRun {
  runId: number;
  organizationId: string;
  eventIds: number[];
}

/** Claim the next embed_backfill run through the real fleet poll lane. */
async function claimRun(): Promise<ClaimedRun> {
  const response = await post('/api/workers/poll', {
    body: { worker_id: WORKER_ID, capabilities: {} },
    token: FLEET_TOKEN,
    env: { WORKER_API_TOKEN: FLEET_TOKEN },
  });
  expect(response.status).toBe(200);
  const job = await response.json();
  expect(job.run_type).toBe('embed_backfill');
  const input = typeof job.action_input === 'string' ? JSON.parse(job.action_input) : job.action_input;
  const [run] = (await getTestDb()`
    SELECT organization_id FROM runs WHERE id = ${job.run_id}
  `) as unknown as Array<{ organization_id: string }>;
  return { runId: job.run_id, organizationId: run!.organization_id, eventIds: input.event_ids };
}

/**
 * Finish a claimed run the way the worker does: fetch the batch's text, then
 * report vectors for the first `embedCount` events (default: all), with an
 * optional error for the rest.
 */
async function completeRun(
  run: ClaimedRun,
  options: { embedCount?: number; errorMessage?: string } = {}
): Promise<void> {
  const fetched = await post('/api/workers/fetch-events', {
    body: { event_ids: run.eventIds },
    token: FLEET_TOKEN,
    env: { WORKER_API_TOKEN: FLEET_TOKEN },
  });
  expect(fetched.status).toBe(200);
  const { events } = (await fetched.json()) as { events: Array<{ id: number }> };
  const embedded = events.slice(0, options.embedCount ?? events.length);
  await post('/api/workers/complete-embeddings', {
    body: {
      run_id: run.runId,
      worker_id: WORKER_ID,
      embeddings: embedded.map((event) => ({
        event_id: event.id,
        chunk_index: 0,
        embedding: vec(),
        embedding_model: MODEL,
      })),
      ...(options.errorMessage ? { error_message: options.errorMessage } : {}),
    },
    token: FLEET_TOKEN,
    env: { WORKER_API_TOKEN: FLEET_TOKEN },
  });
}

/** The completion queues the next batch asynchronously; wait for it. */
async function waitForActiveRun(): Promise<void> {
  await vi.waitFor(
    async () => {
      expect(await activeRuns()).toHaveLength(1);
    },
    { timeout: 15_000, interval: 50 }
  );
}

describe('embed backfill drains continuously through the worker lane', () => {
  let originalModel: string | undefined;
  let originalBatch: string | undefined;
  let orgA: string;
  let orgB: string;

  beforeEach(async () => {
    originalModel = process.env.EMBEDDINGS_MODEL;
    originalBatch = process.env.EMBED_BACKFILL_BATCH_SIZE;
    process.env.EMBEDDINGS_MODEL = MODEL;
    await cleanupTestDatabase();
    orgA = (await createTestOrganization({ name: 'Drain Org A' })).id;
    orgB = (await createTestOrganization({ name: 'Drain Org B' })).id;
  });

  afterEach(async () => {
    // A completion's dispatch runs after the response. Let one still in flight
    // finish (it holds the dispatch lock) before the next test truncates the
    // tables under it.
    await new Promise((resolve) => setTimeout(resolve, 500));
    await getTestDb().begin(
      (tx) => tx`SELECT pg_advisory_xact_lock(hashtext('lobu:embed_backfill'), hashtext('dispatch'))`
    );
    if (originalModel === undefined) delete process.env.EMBEDDINGS_MODEL;
    else process.env.EMBEDDINGS_MODEL = originalModel;
    if (originalBatch === undefined) delete process.env.EMBED_BACKFILL_BATCH_SIZE;
    else process.env.EMBED_BACKFILL_BATCH_SIZE = originalBatch;
  });

  it('chains each next batch from the completion, clamps the batch to 256, and drains past one batch', async () => {
    process.env.EMBED_BACKFILL_BATCH_SIZE = '1000';
    await seedBacklog(orgA, 600, 'bulk');

    // The only scheduled tick in this test: every later batch is queued by
    // the previous batch's completion.
    expect((await triggerEmbedBackfill({} as Env)).runsCreated).toBe(1);

    const batches: number[] = [];
    while ((await activeRuns()).length > 0) {
      const run = await claimRun();
      batches.push(run.eventIds.length);
      await completeRun(run);
      if ((await unembeddedCount(orgA)) > 0) await waitForActiveRun();
    }

    expect(batches).toEqual([256, 256, 88]);
    expect(await unembeddedCount(orgA)).toBe(0);
  });

  it('serves a newly arrived org between batches of a large backlog', async () => {
    process.env.EMBED_BACKFILL_BATCH_SIZE = '256';
    await seedBacklog(orgA, 600, 'large');
    expect((await triggerEmbedBackfill({} as Env)).runsCreated).toBe(1);

    const first = await claimRun();
    expect(first.organizationId).toBe(orgA);
    // A small backlog lands while the large one is mid-drain.
    await seedBacklog(orgB, 3, 'small');
    await completeRun(first);

    const order: string[] = [first.organizationId];
    while ((await unembeddedCount(orgA)) + (await unembeddedCount(orgB)) > 0) {
      await waitForActiveRun();
      const run = await claimRun();
      order.push(run.organizationId);
      await completeRun(run);
    }

    expect(order).toEqual([orgA, orgB, orgA, orgA]);
  });

  it('backs off after an embedding failure, then retries the batch it did not finish', async () => {
    process.env.EMBED_BACKFILL_BATCH_SIZE = '256';
    await seedBacklog(orgA, 10, 'flaky');
    expect((await triggerEmbedBackfill({} as Env)).runsCreated).toBe(1);

    const failed = await claimRun();
    // Six vectors land before the embeddings service errors on the rest.
    await completeRun(failed, {
      embedCount: 6,
      errorMessage: 'Embeddings service error (503): overloaded',
    });

    const sql = getTestDb();
    const [run] = (await sql`
      SELECT status FROM runs WHERE id = ${failed.runId}
    `) as unknown as Array<{ status: string }>;
    expect(run!.status).toBe('failed');
    expect(await unembeddedCount(orgA)).toBe(4);

    // No hot retry: neither the failed completion nor a tick inside the
    // backoff window queues another run.
    expect((await triggerEmbedBackfill({} as Env)).runsCreated).toBe(0);
    expect(await activeRuns()).toHaveLength(0);

    await sql`
      UPDATE runs SET completed_at = now() - interval '1 hour' WHERE id = ${failed.runId}
    `;
    expect((await triggerEmbedBackfill({} as Env)).runsCreated).toBe(1);
    const retry = await claimRun();
    expect(retry.eventIds).toHaveLength(4);
    expect(failed.eventIds).toEqual(expect.arrayContaining(retry.eventIds));
    await completeRun(retry);
    expect(await unembeddedCount(orgA)).toBe(0);
  });

  it('ends a backlog of an exact batch multiple without hiding older backlog from the dormant scan', async () => {
    process.env.EMBED_BACKFILL_BATCH_SIZE = '256';
    await seedBacklog(orgB, 3, 'dormant', 3600);
    // 5,000 embedded text events push org B's rows below the recent window.
    await seedBacklog(orgA, 5000, 'filler', 1800);
    await getTestDb()`
      INSERT INTO event_embeddings (event_id, chunk_index, embedding, embedding_model)
      SELECT e.id, 0, array_fill(0.1::real, ARRAY[${DIM}::int])::vector, ${MODEL}
      FROM events e WHERE e.organization_id = ${orgA}
    `;
    await seedBacklog(orgA, 512, 'exact');

    const served: Record<string, number[]> = { [orgA]: [], [orgB]: [] };
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // Off the dormant cadence: only the window can find work.
      vi.setSystemTime(new Date('2026-12-03T15:04:00Z'));
      expect((await triggerEmbedBackfill({} as Env)).runsCreated).toBe(1);
      for (;;) {
        if ((await activeRuns()).length === 0) {
          if (served[orgB]!.length > 0) break;
          // Org A's last full batch now continues into nothing. That must not
          // keep the dormant scan (due at :05) from finding org B.
          vi.setSystemTime(new Date('2026-12-03T15:05:00Z'));
          await triggerEmbedBackfill({} as Env);
          await waitForActiveRun();
        }
        const run = await claimRun();
        served[run.organizationId]!.push(run.eventIds.length);
        await completeRun(run);
        if ((await unembeddedCount(orgA)) > 0) await waitForActiveRun();
      }
    } finally {
      vi.useRealTimers();
    }
    expect(served[orgA]).toEqual([256, 256]);
    expect(served[orgB]).toEqual([3]);
  });

  it('finds an org buried below the window by another org bulk write while that org drains', async () => {
    process.env.EMBED_BACKFILL_BATCH_SIZE = '256';
    await seedBacklog(orgB, 3, 'buried', 60);
    await seedBacklog(orgA, 5300, 'bulk');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // Off the dormant cadence, so the first tick sees only the window.
      vi.setSystemTime(new Date('2026-12-03T15:04:00Z'));
      expect((await triggerEmbedBackfill({} as Env)).runsCreated).toBe(1);
    } finally {
      vi.useRealTimers();
    }

    const first = await claimRun();
    expect(first.organizationId).toBe(orgA);
    // The run spans a dormant-scan cadence boundary, so the dispatch its
    // completion triggers looks past org A for orgs the window cannot see.
    await getTestDb()`UPDATE runs SET created_at = created_at - interval '5 minutes' WHERE id = ${first.runId}`;
    await completeRun(first);

    await waitForActiveRun();
    const next = await claimRun();
    expect(next.organizationId).toBe(orgB);
    expect(next.eventIds).toHaveLength(3);
  });

  it('never selects an event whose text the worker would trim to nothing', async () => {
    const sql = getTestDb();
    const [titled] = (await sql`
      INSERT INTO events (organization_id, origin_id, title, payload_text, semantic_type)
      VALUES (${orgA}, 'blank-titled', 'Quarterly plan', '   ', 'note')
      RETURNING id::int AS id
    `) as unknown as Array<{ id: number }>;
    await sql`
      INSERT INTO events (organization_id, origin_id, title, payload_text, semantic_type)
      VALUES (${orgA}, 'blank-spaces', NULL, '   ', 'note'),
             (${orgA}, 'blank-both', ${' \t'}, ${'\n\r \v\f'}, 'note')
    `;
    const [letters] = (await sql`
      INSERT INTO events (organization_id, origin_id, title, payload_text, semantic_type)
      VALUES (${orgA}, 'letters', NULL, 'vv', 'note')
      RETURNING id::int AS id
    `) as unknown as Array<{ id: number }>;
    expect((await triggerEmbedBackfill({} as Env)).runsCreated).toBe(1);
    const run = await claimRun();
    // A blank payload with a real title is embeddable: the worker embeds the
    // title. So is text made of letters that escape sequences spell.
    expect([...run.eventIds].sort((a, b) => a - b)).toEqual([titled!.id, letters!.id].sort((a, b) => a - b));
  });

  it('holds back a long blank event: a run that embeds nothing queues no other', async () => {
    process.env.EMBED_BACKFILL_BATCH_SIZE = '1';
    const sql = getTestDb();
    // Over the SQL blank check's size cap, so only the worker sees it is blank.
    await sql`
      INSERT INTO events (organization_id, origin_id, payload_text, semantic_type, created_at)
      VALUES (${orgA}, 'long-blank-old', repeat(' ', 5000), 'note', now() - interval '1 second'),
             (${orgA}, 'long-blank-new', repeat(' ', 5000), 'note', now())
    `;
    // Ticks drive everything: a completion that embedded nothing queues nothing.
    for (let tick = 0; tick < 4; tick++) {
      await triggerEmbedBackfill({} as Env);
      if ((await activeRuns()).length === 0) continue;
      const run = await claimRun();
      await completeRun(run, { embedCount: 0 });
      expect(await activeRuns()).toHaveLength(0);
    }
    const [{ n }] = (await sql`
      SELECT count(*)::int AS n FROM runs WHERE run_type = 'embed_backfill'
    `) as unknown as Array<{ n: number }>;
    expect(n).toBe(2);
  });

  it('finds an older valid event of an org whose only recent event is held back', async () => {
    const sql = getTestDb();
    const [valid] = (await sql`
      INSERT INTO events (organization_id, origin_id, title, payload_text, semantic_type, created_at)
      VALUES (${orgA}, 'older-valid', 'older', 'an older memory that needs a vector', 'note', now() - interval '1 hour')
      RETURNING id::int AS id
    `) as unknown as Array<{ id: number }>;
    await seedBacklog(orgA, 5000, 'filler', 1800);
    await sql`
      INSERT INTO event_embeddings (event_id, chunk_index, embedding, embedding_model)
      SELECT e.id, 0, array_fill(0.1::real, ARRAY[${DIM}::int])::vector, ${MODEL}
      FROM events e WHERE e.organization_id = ${orgA} AND e.origin_id LIKE 'filler-%'
    `;
    await sql`
      INSERT INTO events (organization_id, origin_id, payload_text, semantic_type)
      VALUES (${orgA}, 'recent-long-blank', repeat(' ', 5000), 'note')
    `;

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-03T15:04:00Z'));
      expect((await triggerEmbedBackfill({} as Env)).runsCreated).toBe(1);
      await completeRun(await claimRun(), { embedCount: 0 });
      expect((await triggerEmbedBackfill({} as Env)).runsCreated).toBe(0);
      vi.setSystemTime(new Date('2026-12-03T15:05:00Z'));
      expect((await triggerEmbedBackfill({} as Env)).runsCreated).toBe(1);
    } finally {
      vi.useRealTimers();
    }
    expect((await claimRun()).eventIds).toEqual([valid!.id]);
  });

  /** A completed full run (batch size 1) for `org` whose one event is embedded and that continues into nothing. */
  async function finishedRun(org: string): Promise<void> {
    await getTestDb()`
      WITH ev AS (
        INSERT INTO events (organization_id, origin_id, payload_text, semantic_type, created_at)
        VALUES (${org}, 'done', 'already embedded', 'note', now() - interval '10 minutes')
        RETURNING id
      ), emb AS (
        INSERT INTO event_embeddings (event_id, chunk_index, embedding, embedding_model)
        SELECT id, 0, array_fill(0.1::real, ARRAY[${DIM}::int])::vector, ${MODEL} FROM ev
      )
      INSERT INTO runs (organization_id, run_type, status, approval_status, action_input, created_at, claimed_at, completed_at)
      SELECT ${org}, 'embed_backfill', 'completed', 'auto', jsonb_build_object('event_ids', jsonb_build_array(id)), now(), now(), now()
      FROM ev
    `;
  }

  /** Org A: its newest event was embedded by a full run (batch size 1); two older ones remain. */
  async function drainingRun(): Promise<void> {
    await seedBacklog(orgA, 3, 'draining', 300);
    await getTestDb()`
      WITH newest AS (
        SELECT id FROM events WHERE organization_id = ${orgA} ORDER BY created_at DESC, id DESC LIMIT 1
      ), emb AS (
        INSERT INTO event_embeddings (event_id, chunk_index, embedding, embedding_model)
        SELECT id, 0, array_fill(0.1::real, ARRAY[${DIM}::int])::vector, ${MODEL} FROM newest
      )
      INSERT INTO runs (organization_id, run_type, status, approval_status, action_input, created_at, claimed_at, completed_at)
      SELECT ${orgA}, 'embed_backfill', 'completed', 'auto', jsonb_build_object('event_ids', jsonb_build_array(id)), now(), now(), now()
      FROM newest
    `;
  }

  async function finishedOrgs(count: number): Promise<string[]> {
    const orgs = [orgB];
    for (let i = 1; i < count; i++) orgs.push((await createTestOrganization({ name: `Finished ${i}` })).id);
    return orgs;
  }

  async function tickOffCadence(): Promise<number> {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-03T15:04:00Z'));
      return (await triggerEmbedBackfill({} as Env)).runsCreated;
    } finally {
      vi.useRealTimers();
    }
  }

  it('reaches a draining org served last however many older continuations ended empty', async () => {
    process.env.EMBED_BACKFILL_BATCH_SIZE = '1';
    for (const org of await finishedOrgs(17)) await finishedRun(org);
    await drainingRun();
    expect(await tickOffCadence()).toBe(1);
    expect((await claimRun()).organizationId).toBe(orgA);
  });

  it('reaches a draining org served first however many newer continuations ended empty', async () => {
    process.env.EMBED_BACKFILL_BATCH_SIZE = '1';
    const finished = await finishedOrgs(17);
    await drainingRun();
    for (const org of finished) await finishedRun(org);
    expect(await tickOffCadence()).toBe(1);
    expect((await claimRun()).organizationId).toBe(orgA);
  });

  it.each([1, 2])('walks every continuation within two ticks at a %i-minute interval', async (interval) => {
    process.env.EMBED_BACKFILL_BATCH_SIZE = '1';
    process.env.EMBED_BACKFILL_INTERVAL_MINUTES = String(interval);
    const sql = getTestDb();
    // 31 continuations: the newest is always walked, the other 30 rotate
    // through 15 walks per tick.
    const finished = await finishedOrgs(30);
    const target = (await createTestOrganization({ name: 'Second most recent' })).id;
    const [pending] = (await sql`
      INSERT INTO events (organization_id, origin_id, payload_text, semantic_type, created_at)
      VALUES (${target}, 'pending', 'still needs a vector', 'note', now() - interval '61 minutes')
      RETURNING id::int AS id
    `) as unknown as Array<{ id: number }>;
    // 5,000 newer embedded text events keep the pending row out of the window.
    await seedBacklog(orgA, 5000, 'filler', 1800);
    await sql`
      INSERT INTO event_embeddings (event_id, chunk_index, embedding, embedding_model)
      SELECT e.id, 0, array_fill(0.1::real, ARRAY[${DIM}::int])::vector, ${MODEL}
      FROM events e WHERE e.organization_id = ${orgA}
    `;
    for (const org of finished.slice(1)) await finishedRun(org);
    // The target's last full batch sits just above its pending row.
    await sql`
      WITH ev AS (
        INSERT INTO events (organization_id, origin_id, payload_text, semantic_type, created_at)
        VALUES (${target}, 'done', 'embedded', 'note', now() - interval '60 minutes')
        RETURNING id
      ), emb AS (
        INSERT INTO event_embeddings (event_id, chunk_index, embedding, embedding_model)
        SELECT id, 0, array_fill(0.1::real, ARRAY[${DIM}::int])::vector, ${MODEL} FROM ev
      )
      INSERT INTO runs (organization_id, run_type, status, approval_status, action_input, created_at, claimed_at, completed_at)
      SELECT ${target}, 'embed_backfill', 'completed', 'auto', jsonb_build_object('event_ids', jsonb_build_array(id)), now(), now(), now()
      FROM ev
    `;
    await finishedRun(finished[0]!);

    // Two consecutive ticks, both off the dormant cadence, where the first
    // rotation leaves the target unwalked: it sits last of the 30 rotating
    // continuations, walked only when the offset is 15. A rotation keyed to
    // the clock minute rather than the tick would stay at 0 on every tick of
    // a 2-minute interval.
    let minute = Math.floor(Date.UTC(2026, 11, 3, 15, 0) / 60_000);
    while (
      minute % interval !== 0 ||
      (minute / interval) % 2 !== 0 ||
      minute % 5 === 0 ||
      (minute + interval) % 5 === 0
    ) {
      minute++;
    }
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(minute * 60_000));
      expect((await triggerEmbedBackfill({} as Env)).runsCreated).toBe(0);
      vi.setSystemTime(new Date((minute + interval) * 60_000));
      expect((await triggerEmbedBackfill({} as Env)).runsCreated).toBe(1);
    } finally {
      vi.useRealTimers();
      delete process.env.EMBED_BACKFILL_INTERVAL_MINUTES;
    }
    const run = await claimRun();
    expect(run.organizationId).toBe(target);
    expect(run.eventIds).toEqual([pending!.id]);
  });

  it('does not let held-back rows fill the dormant scan', async () => {
    const sql = getTestDb();
    const [valid] = (await sql`
      INSERT INTO events (organization_id, origin_id, title, payload_text, semantic_type, created_at)
      VALUES (${orgB}, 'buried-valid', 'buried', 'a memory below the held rows', 'note', now() - interval '1 hour')
      RETURNING id::int AS id
    `) as unknown as Array<{ id: number }>;
    // 5,000 long blank events of org A, each carried by a recently completed run.
    await sql`
      INSERT INTO events (organization_id, origin_id, payload_text, semantic_type, created_at)
      SELECT ${orgA}, 'held-' || g, repeat(' ', 4097), 'note', clock_timestamp()
      FROM generate_series(1, 5000) AS g
    `;
    await sql`
      INSERT INTO runs (organization_id, run_type, status, approval_status, action_input, created_at, claimed_at, completed_at)
      SELECT ${orgA}, 'embed_backfill', 'completed', 'auto', jsonb_build_object('event_ids', jsonb_agg(id)), now(), now(), now()
      FROM (SELECT id, (row_number() OVER (ORDER BY id) - 1) / 250 AS chunk FROM events WHERE organization_id = ${orgA}) held
      GROUP BY chunk
    `;

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-03T15:05:00Z'));
      expect((await triggerEmbedBackfill({} as Env)).runsCreated).toBe(1);
    } finally {
      vi.useRealTimers();
    }
    expect((await claimRun()).eventIds).toEqual([valid!.id]);
  });

  it('keeps draining when a batch was embedded elsewhere before the worker fetched it', async () => {
    process.env.EMBED_BACKFILL_BATCH_SIZE = '1';
    await seedBacklog(orgA, 2, 'raced');
    expect(await tickOffCadence()).toBe(1);
    const first = await claimRun();
    await getTestDb()`
      INSERT INTO event_embeddings (event_id, chunk_index, embedding, embedding_model)
      VALUES (${first.eventIds[0]!}, 0, array_fill(0.1::real, ARRAY[${DIM}::int])::vector, ${MODEL})
    `;
    // The worker finds nothing left to embed and reports an empty success.
    await completeRun(first);
    await waitForActiveRun();
    const second = await claimRun();
    expect(second.eventIds).toHaveLength(1);
    expect(second.eventIds[0]).not.toBe(first.eventIds[0]);
  });

  it('re-embeds events a completed run embedded under a model that is no longer configured', async () => {
    await seedBacklog(orgA, 3, 'swap');
    expect((await triggerEmbedBackfill({} as Env)).runsCreated).toBe(1);
    const run = await claimRun();
    await completeRun(run);
    expect(await unembeddedCount(orgA)).toBe(0);

    process.env.EMBEDDINGS_MODEL = 'Xenova/bge-small-en-v1.5';
    // Either this tick or the completion's own dispatch, if still running,
    // queues the run.
    await triggerEmbedBackfill({} as Env);
    await waitForActiveRun();
    const swapped = await claimRun();
    expect([...swapped.eventIds].sort((a, b) => a - b)).toEqual([...run.eventIds].sort((a, b) => a - b));
  });

  it('does not back off for a run reaped before any worker claimed it', async () => {
    await seedBacklog(orgA, 3, 'unclaimed');
    const sql = getTestDb();
    await sql`
      INSERT INTO runs (organization_id, run_type, status, approval_status, action_input, created_at, completed_at, error_message)
      SELECT ${orgA}, 'embed_backfill', 'timeout', 'auto',
             jsonb_build_object('event_ids', jsonb_agg(e.id)), now(), now(), 'never claimed'
      FROM events e WHERE e.organization_id = ${orgA}
    `;
    expect((await triggerEmbedBackfill({} as Env)).runsCreated).toBe(1);
    const run = await claimRun();
    expect(run.eventIds).toHaveLength(3);
  });
});
