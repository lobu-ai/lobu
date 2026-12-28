/**
 * Organization Access Utilities
 *
 * Provides helpers for organization-scoped database queries with
 * public/private organization support.
 *
 * Access Rules:
 * - Upstream routing enforces public/private workspace visibility.
 * - Workspace members can read; owners/admins can edit records.
 * - A public workspace is readable by everyone: a signed-in non-member reads
 *   exactly what an anonymous visitor does.
 * - No-user contexts: an anonymous public-workspace read passes, but a write
 *   also needs `isAuthenticated` (system/internal calls like reaction scripts).
 */

import { roleForRequest } from '../auth/sso/access';
import type { DbClient } from '../db/client';
import type { ToolContext } from '../tools/registry';
import { ToolUserError } from './errors';

/**
 * Read and write denials on an entity must be byte-identical: a caller that is
 * told "no access" for a record in another workspace must not be able to tell
 * it apart from one that never existed.
 */
const NO_RECORD_ACCESS = 'This record was not found in this workspace, or you do not have access to it.';

/**
 * Get the user's role in a workspace (organization).
 * Returns null if the user is not a member, or if they are the person behind
 * this request and how they signed in does not open that workspace.
 */
export async function getWorkspaceRole(
  sql: DbClient,
  orgId: string,
  userId: string
): Promise<string | null> {
  const [row] = await sql`
    SELECT m.role, o."ssoRequiredAt" FROM "member" m
    JOIN organization o ON o.id = m."organizationId"
    WHERE m."organizationId" = ${orgId} AND m."userId" = ${userId}
    LIMIT 1
  `;
  if (!row) return null;
  return roleForRequest({
    organizationId: orgId,
    userId,
    role: row.role as string,
    ssoRequired: row.ssoRequiredAt !== null,
  });
}

/**
 * Whether the caller may read a workspace it is scoped to: anonymous and
 * system contexts (upstream routing already gated those to public or trusted
 * workspaces), members, and any signed-in user when the workspace is public.
 */
async function canReadWorkspace(sql: DbClient, orgId: string, ctx: ToolContext): Promise<boolean> {
  if (!ctx.userId) return true;
  const rows = await sql`
    SELECT 1
    FROM "organization" o
    WHERE o.id = ${orgId}
      AND (
        o.visibility = 'public'
        OR EXISTS (
          SELECT 1 FROM "member" m
          WHERE m."organizationId" = o.id AND m."userId" = ${ctx.userId}
        )
      )
    LIMIT 1
  `;
  return rows.length > 0;
}

/**
 * Check if the caller can read an entity: it must belong to the caller's
 * workspace, and the caller must be able to read that workspace.
 */
async function canReadEntity(sql: DbClient, entityId: number, ctx: ToolContext): Promise<boolean> {
  const entityResult = await sql`
    SELECT e.organization_id
    FROM entities e
    WHERE e.id = ${entityId}
    LIMIT 1
  `;
  if (entityResult.length === 0) return false;

  const entityOrgId = String(entityResult[0].organization_id);
  if (entityOrgId !== ctx.organizationId) return false;
  return canReadWorkspace(sql, entityOrgId, ctx);
}

/**
 * Require read access or throw
 */
export async function requireReadAccess(
  sql: DbClient,
  entityId: number,
  ctx: ToolContext
): Promise<void> {
  const canRead = await canReadEntity(sql, entityId, ctx);
  if (!canRead) {
    throw new ToolUserError(NO_RECORD_ACCESS, 403);
  }
}

/**
 * Require write access or throw
 */
export async function requireWriteAccess(
  sql: DbClient,
  entityId: number,
  ctx: ToolContext
): Promise<void> {
  const rows = await sql`
    SELECT 1 FROM entities
    WHERE id = ${entityId} AND organization_id = ${ctx.organizationId}
    LIMIT 1
  `;
  if (rows.length === 0) {
    throw new ToolUserError(NO_RECORD_ACCESS, 403);
  }
  const canWrite = await canWriteOrg(sql, ctx);
  if (!canWrite) {
    throw new ToolUserError("You don't have permission to edit records in this workspace. Ask a workspace owner or admin.", 403);
  }
}

/**
 * Check if the caller may write at the organization level (no entity scope).
 * Used by org-scoped resources like automations that have their own organization_id.
 */
export async function canWriteOrg(sql: DbClient, ctx: ToolContext): Promise<boolean> {
  if (!ctx.organizationId) return false;

  // System/internal calls (e.g. reaction scripts) — authenticated context is sufficient
  if (!ctx.userId && ctx.isAuthenticated) return true;
  if (!ctx.userId) return false;

  const membership = await sql`
    SELECT 1
    FROM "member"
    WHERE "organizationId" = ${ctx.organizationId}
      AND "userId" = ${ctx.userId}
      AND role IN ('owner', 'admin')
    LIMIT 1
  `;
  return membership.length > 0;
}

/**
 * Require organization-level read access (no entity scope) or throw.
 */
export async function requireOrgReadAccess(sql: DbClient, ctx: ToolContext): Promise<void> {
  if (!ctx.organizationId) throw new ToolUserError('Select a workspace to view its records.', 403);
  const ok = await canReadWorkspace(sql, ctx.organizationId, ctx);
  if (!ok) {
    throw new ToolUserError("You don't have permission to view this workspace. Ask a workspace owner or admin for access.", 403);
  }
}

/**
 * Require organization-level write access or throw.
 */
export async function requireOrgWriteAccess(sql: DbClient, ctx: ToolContext): Promise<void> {
  if (!ctx.organizationId) throw new ToolUserError('Select a workspace before making changes.', 403);
  const ok = await canWriteOrg(sql, ctx);
  if (!ok) {
    throw new ToolUserError("You don't have permission to make changes in this workspace. Ask a workspace owner or admin.", 403);
  }
}
