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
import * as gateway from '../../lobu/gateway';
import { checkStalledExecutions } from '../../scheduled/check-stalled-executions';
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

  it('deletes the files of a deleted run and no other file', async () => {
    const sql = getTestDb();
    const directory = await mkdtemp(join(tmpdir(), 'lobu-run-files-test-'));
    const store = new ArtifactStore(directory);
    vi.stubEnv('ENVIRONMENT', 'production');
    vi.spyOn(gateway, 'getLobuCoreServices').mockReturnValue({ getArtifactStore: () => store } as never);
    const publish = async (binding: string) =>
      (
        await store.publish({
          buffer: Buffer.from('file'),
          filename: 'screenshot.png',
          publicGatewayUrl: 'https://lobu.example.com',
          binding,
        })
      ).artifactId;
    const endedRun = async (daysAgo: number) => {
      const [run] = await sql<{ id: number }>`
        INSERT INTO runs (organization_id, run_type, status, completed_at)
        VALUES (${orgId}, 'action', 'completed', NOW() - ${daysAgo}::int * INTERVAL '1 day')
        RETURNING id
      `;
      return Number(run!.id);
    };
    const returnFiles = (runId: number, artifactIds: string[]) => sql`
      UPDATE runs SET action_output = ${sql.json({
        attachments: [{ filename: 'no-file.txt' }, ...artifactIds.map((id) => ({ artifact_id: id }))],
      })} WHERE id = ${runId}
    `;
    try {
      const [oldRun, keptRun] = [await endedRun(31), await endedRun(29)];
      const runWithoutFiles = await endedRun(31);
      const old = [
        await publish(runArtifactBinding(oldRun)),
        await publish(runArtifactBinding(oldRun)),
      ];
      const kept = await publish(runArtifactBinding(keptRun));
      const foreign = await publish(
        eventArtifactBinding({ organizationId: orgId, originId: 'message-1' })
      );
      // An output can name a file that is not the run's own.
      await returnFiles(oldRun, [...old, foreign]);
      await returnFiles(keptRun, [kept]);

      // A file that cannot be deleted keeps its run, and only that one, for the next pass.
      const broken = vi.spyOn(store, 'delete').mockRejectedValueOnce(new Error('disk failure'));
      await checkStalledExecutions({} as Env);
      broken.mockRestore();
      expect(await sql`SELECT 1 FROM runs WHERE id = ${oldRun}`).toHaveLength(1);
      expect(await sql`SELECT 1 FROM runs WHERE id = ${runWithoutFiles}`).toHaveLength(0);

      // Out of time after one file: the run stays until its other file is gone too.
      const deleteFile = store.delete.bind(store);
      const slow = vi.spyOn(store, 'delete').mockImplementationOnce(async (id) => {
        await deleteFile(id);
        const later = Date.now() + 60_000;
        vi.spyOn(Date, 'now').mockReturnValue(later);
      });
      await checkStalledExecutions({} as Env);
      slow.mockRestore();
      vi.mocked(Date.now).mockRestore();
      expect(await sql`SELECT 1 FROM runs WHERE id = ${oldRun}`).toHaveLength(1);
      const left = await Promise.all(old.map((id) => store.inspect(id)));
      expect(left.filter(Boolean)).toHaveLength(1);

      await checkStalledExecutions({} as Env);

      expect(await sql`SELECT 1 FROM runs WHERE id = ${oldRun}`).toHaveLength(0);
      for (const id of old) expect(await store.inspect(id)).toBeNull();
      expect(await store.inspect(kept)).not.toBeNull();
      expect(await store.inspect(foreign)).not.toBeNull();

      // Outside production another database may still have the run.
      vi.stubEnv('ENVIRONMENT', 'development');
      await sql`UPDATE runs SET completed_at = NOW() - INTERVAL '31 days' WHERE id = ${keptRun}`;
      await checkStalledExecutions({} as Env);
      expect(await sql`SELECT 1 FROM runs WHERE id = ${keptRun}`).toHaveLength(0);
      expect(await store.inspect(kept)).not.toBeNull();
    } finally {
      vi.restoreAllMocks();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
