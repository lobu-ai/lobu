/**
 * Which workspace a device serves: the one rule device reconciliation, the
 * device manifest scope, the Devices page, explicit device choice
 * (`resolveDeviceBinding`) and browser execution all share.
 *
 * A device homed in a TEAM workspace its owner still belongs to serves that
 * team workspace. Every other device — a NULL (legacy) home, the owner's
 * personal workspace, or a team the owner has since left — is the owner's
 * personal fleet and serves their personal workspace.
 *
 * Both helpers are SQL over a `device_workers` row, aliased `dw` unless the
 * caller's query names it otherwise. "Which of this user's devices serve
 * workspace W" is `WHERE dw.user_id = $user AND ${deviceServesWorkspaceSql(sql, W)}`.
 */
import type { DbClient } from '../db/client';

type SqlFragment = ReturnType<DbClient>;
/** The `device_workers` alias in the caller's query. A closed set of internal identifiers. */
type DeviceAlias = 'dw' | 'pinned';

/** The device is homed in a team workspace (not its owner's personal one) that its owner belongs to. */
export function deviceHomedInTeamSql(sql: DbClient, alias: DeviceAlias = 'dw'): SqlFragment {
  const device = alias === 'pinned' ? sql`pinned` : sql`dw`;
  return sql`(
    ${device}.organization_id IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM "member" home_member
      WHERE home_member."organizationId" = ${device}.organization_id
        AND home_member."userId" = ${device}.user_id
    )
    AND NOT EXISTS (
      SELECT 1 FROM "organization" home_org
      WHERE home_org.id = ${device}.organization_id
        AND (home_org.metadata::jsonb)->>'personal_org_for_user_id' = ${device}.user_id
    )
  )`;
}

/**
 * The device serves `workspaceId` — a workspace id, or a column of the
 * caller's query (e.g. sql`c.organization_id`): the device serves its current
 * team home when it has one, and its owner's personal workspace otherwise.
 */
export function deviceServesWorkspaceSql(
  sql: DbClient,
  workspaceId: string | SqlFragment,
  alias: DeviceAlias = 'dw'
): SqlFragment {
  const device = alias === 'pinned' ? sql`pinned` : sql`dw`;
  return sql`(CASE WHEN ${deviceHomedInTeamSql(sql, alias)}
    THEN ${device}.organization_id = ${workspaceId}
    ELSE EXISTS (
      SELECT 1 FROM "organization" personal_ws
      WHERE personal_ws.id = ${workspaceId}
        AND (personal_ws.metadata::jsonb)->>'personal_org_for_user_id' = ${device}.user_id
    )
  END)`;
}
