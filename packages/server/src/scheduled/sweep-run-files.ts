import { getDb, pgBigintArray } from '../db/client';
import type { ArtifactStore } from '../gateway/files/artifact-store';

/** The clean-up of ended runs keeps every run that can return files this long. */
const MIN_RUN_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Delete the files of runs whose records are gone. Newer files are left alone
 * without asking, so a database that lacks recent runs cannot cost any. In a
 * shared directory a missing run may be another server's, so nothing is deleted.
 */
export async function sweepRunFiles(store: ArtifactStore): Promise<{ deleted: number }> {
  if (!store.ownsDirectory) return { deleted: 0 };
  return store.sweepRunFiles(Date.now() - MIN_RUN_RETENTION_MS, async (runIds) => {
    const rows = await getDb()<{ id: number | string }>`
      SELECT id FROM runs WHERE id = ANY(${pgBigintArray(runIds)}::bigint[])
    `;
    return new Set(rows.map((row) => Number(row.id)));
  });
}
