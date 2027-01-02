/**
 * The 30-day run cleanup deletes the run row but leaves the events it produced
 * untouched: events.run_id keeps naming the producing run. The files the run
 * returned go with it.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ArtifactStore,
  eventArtifactBinding,
  runArtifactBinding,
} from '../../gateway/files/artifact-store';
import type { Env } from '../../index';
import { checkStalledExecutions } from '../../scheduled/check-stalled-executions';
import { sweepRunFiles } from '../../scheduled/sweep-run-files';
import { cleanupTestDatabase, getTestDb } from '../setup/test-db';
import { createTestEvent, createTestOrganization } from '../setup/test-fixtures';

describe('run retention', () => {
  let orgId: string;

  beforeEach(async () => {
    vi.stubEnv('RUNS_RETENTION_DAYS', '30');
    vi.stubEnv('FAILED_RUNS_RETENTION_DAYS', '30');
    await cleanupTestDatabase();
    orgId = (await createTestOrganization({ name: 'Run Retention Org' })).id;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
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

  describe('files', () => {
    const DAY = 24 * 60 * 60 * 1000;
    let directory: string;
    let store: ArtifactStore;

    beforeEach(async () => {
      directory = await mkdtemp(join(tmpdir(), 'lobu-run-files-test-'));
      store = new ArtifactStore(directory);
    });
    afterEach(async () => {
      await rm(directory, { recursive: true, force: true });
    });

    const publish = async (binding: string | undefined, daysAgo: number, into = store) => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - daysAgo * DAY);
      try {
        const { artifactId } = await into.publish({
          buffer: Buffer.from('file'),
          filename: 'screenshot.png',
          publicGatewayUrl: 'https://lobu.example.com',
          binding,
        });
        return artifactId;
      } finally {
        clock.mockRestore();
      }
    };

    it('deletes the files of a deleted run and keeps every other file', async () => {
      const sql = getTestDb();
      const endedRun = async (daysAgo: number) => {
        const [run] = await sql<{ id: number }>`
          INSERT INTO runs (organization_id, run_type, status, completed_at)
          VALUES (${orgId}, 'action', 'completed', NOW() - ${daysAgo}::int * INTERVAL '1 day')
          RETURNING id
        `;
        return Number(run!.id);
      };
      const [oldRun, keptRun] = [await endedRun(31), await endedRun(29)];
      const old = [
        await publish(runArtifactBinding(oldRun), 31),
        await publish(runArtifactBinding(oldRun), 31),
      ];
      const kept = [
        // The run is still there, as it is when its retention is longer.
        await publish(runArtifactBinding(keptRun), 31),
        // The run is missing, but no clean-up deletes a run this soon.
        await publish(runArtifactBinding(keptRun + 1_000), 29),
        await publish(eventArtifactBinding({ organizationId: orgId, originId: 'message-1' }), 31),
        await publish(undefined, 31),
      ];

      expect(await sweepRunFiles(store)).toEqual({ deleted: 0 });
      await checkStalledExecutions({} as Env);
      expect(await sweepRunFiles(store)).toEqual({ deleted: 2 });

      for (const id of old) expect(await store.inspect(id)).toBeNull();
      for (const id of kept) expect(await store.inspect(id)).not.toBeNull();
      expect(await sweepRunFiles(store)).toEqual({ deleted: 0 });
    });

    it('leaves the default directory alone, which other local servers use too', async () => {
      vi.stubEnv('LOBU_ARTIFACTS_DIR', '');
      const shared = new ArtifactStore();
      const id = await publish(runArtifactBinding(987_654_321), 31, shared);
      try {
        expect(await sweepRunFiles(shared)).toEqual({ deleted: 0 });
        expect(await shared.inspect(id)).not.toBeNull();
      } finally {
        await shared.delete(id);
      }
    });
  });
});
