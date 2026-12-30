#!/usr/bin/env bun
/**
 * Erases a deleted workspace for good. Deleting a workspace in the product only
 * hides and stops it (docs/design/workspace-deletion.md); its rows stay until
 * an operator runs this.
 *
 * Run it with the deployment's environment (the server pod):
 *
 *   bun packages/server/scripts/purge-deleted-workspace.ts
 *       Lists every deleted workspace still in the database, with its latest
 *       purge. Writes nothing.
 *   bun packages/server/scripts/purge-deleted-workspace.ts --organization <id>
 *       Shows what an erase would remove. Writes nothing.
 *   bun packages/server/scripts/purge-deleted-workspace.ts --organization <id> --execute
 *       Queues the erase and prints its run id. The server's `workspace-purge`
 *       task does the work, in batches. It cannot be undone. If the task runs
 *       out of attempts, run the same command again: it resumes.
 *
 * A workspace nobody deleted is refused.
 */
import { parseArgs } from 'node:util';
import { getDb } from '../src/db/client';
import { WORKSPACE_PURGE_TASK } from '../src/scheduled/task-definitions';
import {
  DELETION_REQUESTED_AT_KEY,
  DELETION_REQUESTED_BY_KEY,
  organizationLiveSql,
} from '../src/workspace/deletion-state';
import { requestWorkspacePurge } from '../src/workspace/purge';

const { values } = parseArgs({
  options: {
    organization: { type: 'string' },
    execute: { type: 'boolean', default: false },
  },
});
if (values.execute && !values.organization) {
  throw new Error('--execute needs --organization <id>');
}

const sql = getDb();
try {
  const workspaces = await sql`
    SELECT o.id, o.name, o.slug,
           (o.metadata)::jsonb ->> ${DELETION_REQUESTED_AT_KEY} AS deleted_at,
           (o.metadata)::jsonb ->> ${DELETION_REQUESTED_BY_KEY} AS deleted_by,
           purge.run_id AS purge_run_id, purge.status AS purge_status,
           purge.attempts AS purge_attempts, purge.removed AS purge_removed
    FROM organization o
    LEFT JOIN LATERAL (
      SELECT r.id AS run_id, r.status, r.attempts, r.action_output -> 'removed' AS removed
      FROM runs r
      WHERE r.run_type = 'task' AND r.action_key = ${WORKSPACE_PURGE_TASK}
        AND r.action_input -> 'payload' ->> 'organizationId' = o.id
      ORDER BY r.id DESC LIMIT 1
    ) purge ON true
    WHERE NOT ${sql.unsafe(organizationLiveSql('o'))}
      AND (${values.organization ?? null}::text IS NULL OR o.id = ${values.organization ?? null})
    ORDER BY deleted_at
  `;
  if (!values.organization) {
    console.log(JSON.stringify({ deleted_workspaces: workspaces }, null, 2));
  } else if (values.execute) {
    const runId = await requestWorkspacePurge(sql, values.organization);
    console.log(JSON.stringify({ queued: true, run_id: runId, workspace: workspaces[0] ?? null }, null, 2));
  } else {
    if (workspaces.length === 0) {
      throw new Error(`No deleted workspace ${values.organization}`);
    }
    const [rows] = await sql`
      SELECT
        (SELECT count(*)::int FROM events WHERE organization_id = ${values.organization}) AS events,
        (SELECT count(*)::int FROM entities WHERE organization_id = ${values.organization}) AS entities,
        (SELECT count(*)::int FROM runs WHERE organization_id = ${values.organization}) AS runs
    `;
    console.log(JSON.stringify({ queued: false, would_erase: rows, workspace: workspaces[0] }, null, 2));
  }
} finally {
  await sql.end?.();
}
