/**
 * The one reader of a workspace's pending-deletion marker.
 *
 * `requestWorkspaceDeletion` (`workspace/deletion.ts`) writes
 * `organization.metadata.deletion_requested_at`; listings, membership checks,
 * schedules and chat routing filter with the SQL predicates below, and the
 * Better Auth organization endpoints (which read through Better Auth's own
 * adapter) are refused before they run, and their cross-workspace listings
 * filtered, in `auth/organization-delete.ts`.
 * No runtime imports, so any layer can use it without a dependency cycle.
 */

import type { DbClient } from '../db/client';

export const DELETION_REQUESTED_AT_KEY = 'deletion_requested_at';
export const DELETION_REQUESTED_BY_KEY = 'deletion_requested_by';

/**
 * SQL predicate: the organization row aliased `alias` has no pending deletion.
 * `organization.metadata` is text holding JSON, as everywhere else it is read.
 * A NULL metadata yields NULL from `->>`, so it counts as live.
 */
export function organizationLiveSql(alias: string): string {
  return `((${alias}.metadata)::jsonb ->> '${DELETION_REQUESTED_AT_KEY}') IS NULL`;
}

/**
 * The same predicate for a query that carries only an organization id
 * expression (no `organization` join). A missing organization row is not live.
 */
export function organizationIdLiveSql(organizationIdExpr: string): string {
  return `EXISTS (SELECT 1 FROM organization live_org WHERE live_org.id = ${organizationIdExpr} AND ${organizationLiveSql('live_org')})`;
}

/**
 * SQL predicate: the `"user"` row aliased `alias` has not deleted its account.
 * `auth/account-delete.ts` is the only writer. Every query that turns a stored
 * credential into a person filters on it.
 */
export function userLiveSql(alias: string): string {
  return `${alias}.deletion_requested_at IS NULL`;
}

/** A write that a deleted workspace refuses. */
export class WorkspaceDeletedError extends Error {
  constructor() {
    super('This workspace has been deleted');
    this.name = 'WorkspaceDeletedError';
  }
}

/** Whether the organization exists and is not deleted, as of this statement. */
export async function isOrganizationLive(sql: DbClient, organizationId: string): Promise<boolean> {
  const rows = await sql.unsafe(
    `SELECT 1 FROM organization o WHERE o.id = $1 AND ${organizationLiveSql('o')}`,
    [organizationId],
  );
  return rows.length > 0;
}

/**
 * Hold the workspace live until the caller's transaction ends; false when it
 * is already deleted. `requestWorkspaceDeletion` takes the same row
 * `FOR UPDATE`, so the deletion either waits for this transaction and sees its
 * writes, or has committed and is seen here.
 *
 * Take it before any other row lock: the deletion locks the organization
 * first, and the reverse order can deadlock.
 */
export async function lockLiveOrganization(tx: DbClient, organizationId: string): Promise<boolean> {
  const rows = await tx.unsafe(
    `SELECT 1 FROM organization o WHERE o.id = $1 AND ${organizationLiveSql('o')} FOR KEY SHARE`,
    [organizationId],
  );
  return rows.length > 0;
}

function parseMetadata(metadata: unknown): Record<string, unknown> | null {
  let parsed: unknown = metadata;
  if (typeof metadata === 'string') {
    try {
      parsed = JSON.parse(metadata);
    } catch {
      return null;
    }
  }
  return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null;
}

/**
 * True when client-supplied organization metadata names a deletion marker.
 * `requestWorkspaceDeletion` is the only writer of these keys.
 */
export function carriesDeletionMarker(metadata: unknown): boolean {
  const parsed = parseMetadata(metadata);
  return (
    parsed !== null &&
    (DELETION_REQUESTED_AT_KEY in parsed || DELETION_REQUESTED_BY_KEY in parsed)
  );
}
