#!/usr/bin/env bun
/**
 * Stamps every legacy `oauth_app` profile with the one OAuth route it may be
 * released to (`metadata.oauth_app_route`, read by `releasedOAuthAppValues`),
 * turning proven copies of the deployment's OAuth client into secretless
 * deployment-backed profiles. Hygiene, not the security boundary: an unstamped
 * profile is already released only to the route `legacyOAuthAppRoute` derives,
 * and this script writes exactly that route.
 *
 * Run it with the deployment's environment (the server pod): a copy is proven
 * by its client id equalling the env client id under the route's env-var name
 * (a rotated secret keeps its client id). A copy keyed to a workspace connector
 * is stamped deployment-backed for its workspace route, which the catalog never
 * declares, so it releases nothing. A profile with no derivable route (no
 * active definition) or with a malformed stamp is reported and left alone, as
 * is anything already stamped.
 *
 *   bun packages/server/scripts/backfill-deployment-oauth-app-profiles.ts
 *       Dry run: prints what would change, per organization. Writes nothing.
 *   bun packages/server/scripts/backfill-deployment-oauth-app-profiles.ts \
 *       --execute --backup <file> [--delete-profile <org-slug>/<profile-slug> ...]
 *       Writes every affected row, as stored, to <file> (new file, mode 0600)
 *       BEFORE changing anything, then stamps, converts and deletes in one
 *       transaction. Blocks writes to auth_profiles and connections while
 *       classifying, checking references, backing up, and changing the locked
 *       current rows. `updated_at` is kept: it orders OAuth app selection.
 *   bun packages/server/scripts/backfill-deployment-oauth-app-profiles.ts --restore <file>
 *       Puts every row in <file> back exactly as it was backed up.
 *
 * Output never contains a credential value. The backup does (it is the row as
 * stored), so copy it off the pod and delete it once the change is verified.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { type DbClient, getDb, pgBigintArray } from '../src/db/client';
import {
  legacyOAuthAppRoute,
  OAUTH_APP_ROUTE_METADATA_KEY,
  type OAuthAppRouteStamp,
  readOAuthAppRouteStamp,
} from '../src/utils/auth-profiles';
import { catalogOAuthMethods, oauthCredentialRouteKey } from '../src/utils/connector-catalog';

type Env = Record<string, string | undefined>;

interface ProfileRow {
  id: number;
  organization_id: string;
  org_slug: string | null;
  slug: string;
  connector_key: string | null;
  provider: string | null;
  auth_data: unknown;
  metadata: Record<string, unknown> | null;
}

type ProfileDecision =
  | { action: 'stamp'; stamp: OAuthAppRouteStamp }
  | { action: 'convert_deployment_copy'; stamp: OAuthAppRouteStamp }
  | { action: 'delete' }
  | { action: 'already_stamped' }
  | { action: 'malformed_stamp' }
  | { action: 'no_route' };

interface Backup {
  version: 1;
  created_at: string;
  rows: Array<Record<string, unknown>>;
}

export interface BackfillReport {
  execute: boolean;
  per_org: Record<string, Partial<Record<ProfileDecision['action'], number>>>;
}

async function decideProfile(
  db: DbClient,
  row: ProfileRow,
  env: Env,
  deleteTargets: Set<string>
): Promise<ProfileDecision> {
  if (deleteTargets.has(`${row.org_slug}/${row.slug}`)) return { action: 'delete' };
  const existing = readOAuthAppRouteStamp(row.metadata);
  if (existing === null) return { action: 'malformed_stamp' };
  if (existing) return { action: 'already_stamped' };
  const legacy = await legacyOAuthAppRoute({ organizationId: row.organization_id, appProfile: row, env }, db);
  if (!legacy) return { action: 'no_route' };
  const route = oauthCredentialRouteKey(legacy.method);
  return legacy.deploymentCopy
    ? { action: 'convert_deployment_copy', stamp: { route, catalog: legacy.catalog, deployment: true } }
    : { action: 'stamp', stamp: { route, catalog: legacy.catalog, deployment: false } };
}

export async function backfillDeploymentOAuthAppProfiles(params: {
  sql?: DbClient;
  env?: Env;
  execute: boolean;
  backupPath?: string;
  deleteProfiles?: string[];
}): Promise<BackfillReport> {
  const sql = params.sql ?? getDb();
  const env = params.env ?? process.env;
  const deleteTargets = new Set(params.deleteProfiles ?? []);
  if (params.execute && !params.backupPath) throw new Error('--execute requires --backup <file>');

  const inspect = async (db: DbClient) => {
    const rows = (await db`
      SELECT ap.id, ap.organization_id, o.slug AS org_slug, ap.slug, ap.connector_key,
             ap.provider, ap.auth_data, ap.metadata
      FROM auth_profiles ap
      LEFT JOIN organization o ON o.id = ap.organization_id
      WHERE ap.profile_kind = 'oauth_app'
      ORDER BY ap.id
    `) as unknown as ProfileRow[];
    const decisions: Array<{ row: ProfileRow; decision: ProfileDecision }> = [];
    for (const row of rows) decisions.push({ row, decision: await decideProfile(db, row, env, deleteTargets) });

    const found = new Set(rows.map((row) => `${row.org_slug}/${row.slug}`));
    const missing = [...deleteTargets].filter((target) => !found.has(target));
    if (missing.length > 0) throw new Error(`--delete-profile not found: ${missing.join(', ')}`);

    const toDelete = decisions.filter(({ decision }) => decision.action === 'delete').map(({ row }) => row);
    for (const row of toDelete) {
      if (row.connector_key && (await catalogOAuthMethods(row.connector_key)).length > 0) {
        throw new Error(`Refusing to delete ${row.org_slug}/${row.slug}: its connector has a catalog OAuth route`);
      }
      const [{ ref_count: references }] = (await db`
        SELECT
          (SELECT count(*) FROM connections WHERE app_auth_profile_id = ${row.id})
          + (SELECT count(*) FROM auth_profiles
             WHERE organization_id = ${row.organization_id}
               AND auth_data ->> 'app_auth_profile_id' = ${String(row.id)})
          AS ref_count
      `) as unknown as Array<{ ref_count: string | number }>;
      if (Number(references) > 0) {
        throw new Error(`Refusing to delete ${row.org_slug}/${row.slug}: it is referenced by ${references} connection(s) or account(s)`);
      }
    }

    const report: BackfillReport = { execute: params.execute, per_org: {} };
    for (const { row, decision } of decisions) {
      const org = row.org_slug ?? row.organization_id;
      const counts = (report.per_org[org] ??= {});
      counts[decision.action] = (counts[decision.action] ?? 0) + 1;
    }
    return {
      report,
      changed: decisions.filter(({ decision }) =>
        decision.action === 'stamp' || decision.action === 'convert_deployment_copy' || decision.action === 'delete'),
    };
  };
  if (!params.execute) return (await inspect(sql)).report;

  return sql.begin(async (tx) => {
    // Row locks alone cannot protect account references stored in JSON, and
    // the connection FK would null a binding attached after a reference check.
    // Serialize writes to both tables for this one-time administrative change;
    // reads stay available. Inspect only after earlier writers have committed.
    await tx`LOCK TABLE auth_profiles, connections IN SHARE ROW EXCLUSIVE MODE`;
    const { report, changed } = await inspect(tx);
    const changedIds = changed.map(({ row }) => row.id);
    const stored = changedIds.length
      ? ((await tx`
          SELECT to_jsonb(ap) AS row FROM auth_profiles ap
          WHERE ap.id = ANY(${pgBigintArray(changedIds)}::bigint[])
          ORDER BY ap.id
        `) as unknown as Array<{ row: Record<string, unknown> }>)
      : [];
    const backup: Backup = { version: 1, created_at: new Date().toISOString(), rows: stored.map(({ row }) => row) };
    await writeFile(params.backupPath!, `${JSON.stringify(backup, null, 2)}\n`, { flag: 'wx', mode: 0o600 });

    for (const { row, decision } of changed) {
      if (decision.action === 'delete') {
        await tx`DELETE FROM auth_profiles WHERE id = ${row.id} AND profile_kind = 'oauth_app'`;
      } else if (decision.action === 'stamp' || decision.action === 'convert_deployment_copy') {
        const metadata = { ...(row.metadata ?? {}), [OAUTH_APP_ROUTE_METADATA_KEY]: decision.stamp };
        await tx`
          UPDATE auth_profiles
          SET ${decision.action === 'convert_deployment_copy' ? tx`auth_data = '{}'::jsonb,` : tx``}
              metadata = ${tx.json(metadata as never)}
          WHERE id = ${row.id} AND profile_kind = 'oauth_app'
        `;
      }
    }
    return report;
  });
}

/** Put every backed-up row back exactly as stored (re-inserting deleted rows). */
export async function restoreDeploymentOAuthAppProfiles(params: {
  sql?: DbClient;
  backupPath: string;
}): Promise<{ restored: number }> {
  const sql = params.sql ?? getDb();
  const backup = JSON.parse(await readFile(params.backupPath, 'utf8')) as Backup;
  if (backup.version !== 1 || !Array.isArray(backup.rows)) throw new Error('Not a backfill backup file');
  await sql.begin(async (tx) => {
    for (const row of backup.rows) {
      // Bind the timestamp as text so the driver's Date serializer cannot drop
      // sub-millisecond precision and change the OAuth app selection order.
      const updated = await tx`
        UPDATE auth_profiles
        SET auth_data = ${tx.json(row.auth_data as never)}, metadata = ${tx.json(row.metadata as never)},
            updated_at = ${row.updated_at as string}::text::timestamptz
        WHERE id = ${Number(row.id)}
        RETURNING id
      `;
      if (updated.length === 0) {
        await tx`
          INSERT INTO auth_profiles
          SELECT * FROM jsonb_populate_record(NULL::auth_profiles, ${tx.json(row as never)})
        `;
      }
    }
  });
  return { restored: backup.rows.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({
    options: {
      execute: { type: 'boolean', default: false },
      backup: { type: 'string' },
      restore: { type: 'string' },
      'delete-profile': { type: 'string', multiple: true },
    },
  });
  const sql = getDb();
  try {
    const result = values.restore
      ? await restoreDeploymentOAuthAppProfiles({ sql, backupPath: values.restore })
      : await backfillDeploymentOAuthAppProfiles({
          sql,
          execute: Boolean(values.execute),
          backupPath: values.backup,
          deleteProfiles: values['delete-profile'],
        });
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await sql.end?.();
  }
}
