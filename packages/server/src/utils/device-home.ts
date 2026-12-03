/**
 * Which workspace a device serves: the one rule device reconciliation, the
 * device manifest scope, the Devices page, and an explicit device choice
 * (`resolveDeviceBinding`) all share.
 *
 * A device homed in a TEAM workspace its owner still belongs to serves that
 * team workspace. Every other device — a NULL (legacy) home, the owner's
 * personal workspace, or a team the owner has since left — is the owner's
 * personal fleet and serves their personal workspace.
 *
 * Both helpers are SQL over a `device_workers` row aliased `dw`.
 */
import type { DbClient } from '../db/client';

type SqlFragment = ReturnType<DbClient>;

/** `dw` is homed in a team workspace (not its owner's personal one) that its owner belongs to. */
export function deviceHomedInTeamSql(sql: DbClient): SqlFragment {
  return sql`(
    dw.organization_id IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM "member" home_member
      WHERE home_member."organizationId" = dw.organization_id
        AND home_member."userId" = dw.user_id
    )
    AND NOT EXISTS (
      SELECT 1 FROM "organization" home_org
      WHERE home_org.id = dw.organization_id
        AND (home_org.metadata::jsonb)->>'personal_org_for_user_id' = dw.user_id
    )
  )`;
}

/**
 * `dw` serves `workspace`: its owner's personal workspace when it is not homed
 * in a team, or the team workspace it is homed in.
 */
export function deviceServesWorkspaceSql(
  sql: DbClient,
  workspace: { organizationId: string; personal: boolean }
): SqlFragment {
  return workspace.personal
    ? sql`NOT ${deviceHomedInTeamSql(sql)}`
    : sql`dw.organization_id = ${workspace.organizationId}`;
}
