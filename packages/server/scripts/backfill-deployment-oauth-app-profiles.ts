#!/usr/bin/env bun
/**
 * One-time conversion of `oauth_app` profiles that hold a COPY of the
 * deployment's OAuth client into deployment-backed profiles: no stored
 * credential, bound to the catalog route the copy was made for
 * (`metadata.deployment_credentials.route`, read by `releasedOAuthAppValues`).
 *
 * Run it with the deployment's environment (the server pod), because a copy is
 * recognised by comparing it with the env client under the same names. Only a
 * profile whose client id AND secret both equal the env client for one of its
 * connector's catalog OAuth routes is converted. Every other profile is left
 * as it is; a deployment copy whose connector has no catalog route is reported
 * and left unless named with --delete-profile.
 *
 *   bun packages/server/scripts/backfill-deployment-oauth-app-profiles.ts
 *       Dry run: prints what would change, per organization. Writes nothing.
 *   bun packages/server/scripts/backfill-deployment-oauth-app-profiles.ts \
 *       --execute --backup <file> [--delete-profile <org-slug>/<profile-slug> ...]
 *       Writes every affected row, as stored, to <file> (new file, mode 0600)
 *       BEFORE changing anything, then converts and deletes in one transaction.
 *       Blocks writes to auth_profiles and connections while classifying,
 *       checking references, backing up, and changing the locked current rows.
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
import { deploymentCredentialRoute, normalizeAuthValues, oauthClientKeys } from '../src/utils/auth-profiles';
import {
  listCatalogConnectorDefinitions,
  type OAuthCredentialRoute,
  oauthCredentialRouteKey,
} from '../src/utils/connector-catalog';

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
  | { action: 'mark'; route: string }
  | { action: 'delete' }
  | { action: 'already_marked' }
  | { action: 'deployment_copy_without_catalog_route' }
  | { action: 'workspace_app' };

interface Backup {
  version: 1;
  created_at: string;
  rows: Array<Record<string, unknown>>;
}

export interface BackfillReport {
  execute: boolean;
  per_org: Record<string, Partial<Record<ProfileDecision['action'], number>>>;
}

const sameValue = (stored: string | undefined, env: string | undefined) =>
  !!stored && !!env?.trim() && stored === env.trim();

/** The catalog route a profile's stored client is a copy of, if any. */
function copiedCatalogRoute(
  row: ProfileRow,
  catalogRoutes: Map<string, OAuthCredentialRoute[]>,
  env: Env
): string | null {
  const values = normalizeAuthValues(row.auth_data ?? {});
  for (const route of catalogRoutes.get(row.connector_key ?? '') ?? []) {
    if (row.provider && route.provider.trim().toLowerCase() !== row.provider.trim().toLowerCase()) continue;
    const { clientIdKey, clientSecretKey } = oauthClientKeys(route);
    if (sameValue(values[clientIdKey], env[clientIdKey]) && sameValue(values[clientSecretKey], env[clientSecretKey])) {
      return oauthCredentialRouteKey(route);
    }
  }
  return null;
}

/** Whether a profile's stored client id and secret are some deployment env client. */
function holdsDeploymentClient(row: ProfileRow, env: Env): boolean {
  const values = Object.entries(normalizeAuthValues(row.auth_data ?? {}));
  const id = values.find(([key, value]) => key.endsWith('_CLIENT_ID') && sameValue(value, env[key]));
  const secret = values.find(([key, value]) => key.endsWith('_CLIENT_SECRET') && sameValue(value, env[key]));
  return !!id && !!secret;
}

function decideProfile(
  row: ProfileRow,
  catalogRoutes: Map<string, OAuthCredentialRoute[]>,
  env: Env,
  deleteTargets: Set<string>
): ProfileDecision {
  if (deleteTargets.has(`${row.org_slug}/${row.slug}`)) return { action: 'delete' };
  if (deploymentCredentialRoute(row.metadata) !== null) return { action: 'already_marked' };
  const route = copiedCatalogRoute(row, catalogRoutes, env);
  if (route) return { action: 'mark', route };
  return holdsDeploymentClient(row, env)
    ? { action: 'deployment_copy_without_catalog_route' }
    : { action: 'workspace_app' };
}

async function catalogOAuthRoutes(): Promise<Map<string, OAuthCredentialRoute[]>> {
  const routes = new Map<string, OAuthCredentialRoute[]>();
  for (const definition of await listCatalogConnectorDefinitions()) {
    const methods = (definition.auth_schema as { methods?: unknown } | null)?.methods;
    if (!Array.isArray(methods)) continue;
    routes.set(
      definition.key,
      methods.filter(
        (method): method is OAuthCredentialRoute =>
          method?.type === 'oauth' && typeof method.provider === 'string'
      )
    );
  }
  return routes;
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
  const catalogRoutes = await catalogOAuthRoutes();

  const inspect = async (db: DbClient) => {
    const rows = (await db`
      SELECT ap.id, ap.organization_id, o.slug AS org_slug, ap.slug, ap.connector_key,
             ap.provider, ap.auth_data, ap.metadata
      FROM auth_profiles ap
      LEFT JOIN organization o ON o.id = ap.organization_id
      WHERE ap.profile_kind = 'oauth_app'
      ORDER BY ap.id
    `) as unknown as ProfileRow[];
    const decisions = rows.map((row) => ({ row, decision: decideProfile(row, catalogRoutes, env, deleteTargets) }));

    const found = new Set(rows.map((row) => `${row.org_slug}/${row.slug}`));
    const missing = [...deleteTargets].filter((target) => !found.has(target));
    if (missing.length > 0) throw new Error(`--delete-profile not found: ${missing.join(', ')}`);

    const toDelete = decisions.filter(({ decision }) => decision.action === 'delete').map(({ row }) => row);
    for (const row of toDelete) {
      if (row.connector_key && (catalogRoutes.get(row.connector_key)?.length ?? 0) > 0) {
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
      changed: decisions.filter(({ decision }) => decision.action === 'mark' || decision.action === 'delete'),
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
      } else if (decision.action === 'mark') {
        const metadata = { ...(row.metadata ?? {}), deployment_credentials: { route: decision.route } };
        await tx`
          UPDATE auth_profiles
          SET auth_data = '{}'::jsonb, metadata = ${tx.json(metadata)}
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
