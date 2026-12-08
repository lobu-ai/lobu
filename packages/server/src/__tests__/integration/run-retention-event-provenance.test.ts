/**
 * The 30-day run cleanup deletes the run row but leaves the events it produced
 * untouched: events.run_id keeps naming the producing run.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../../index';
import { checkStalledExecutions } from '../../scheduled/check-stalled-executions';
import { cleanupTestDatabase, getTestDb } from '../setup/test-db';
import { createTestEvent, createTestOrganization } from '../setup/test-fixtures';

describe('run retention keeps event provenance', () => {
  let orgId: string;

  beforeEach(async () => {
    await cleanupTestDatabase();
    orgId = (await createTestOrganization({ name: 'Run Retention Org' })).id;
  });

  it('deletes a run completed over 30 days ago without rewriting its events', async () => {
    const sql = getTestDb();
    const [run] = await sql<{ id: number }>`
      INSERT INTO runs (organization_id, run_type, status, created_at, completed_at)
      VALUES (${orgId}, 'sync', 'completed', NOW() - INTERVAL '40 days', NOW() - INTERVAL '31 days')
      RETURNING id
    `;
    const runId = Number(run!.id);
    const event = await createTestEvent({ organization_id: orgId, content: 'produced by an old run' });
    await sql`UPDATE events SET run_id = ${runId} WHERE id = ${event.id}`;
    const [before] = await sql<{ xmin: string }>`SELECT xmin::text FROM events WHERE id = ${event.id}`;

    await checkStalledExecutions({} as Env);

    const remaining = await sql`SELECT 1 FROM runs WHERE id = ${runId}`;
    expect(remaining).toHaveLength(0);
    const [after] = await sql<{ run_id: string | null; xmin: string }>`
      SELECT run_id::text, xmin::text FROM events WHERE id = ${event.id}
    `;
    expect(after!.run_id).toBe(String(runId));
    // Same row version: the delete did not rewrite the event.
    expect(after!.xmin).toBe(before!.xmin);
  });
});
