/**
 * Tool: list_organizations
 *
 * Discovery for the orgs the authenticated user belongs to (and any public
 * workspaces the session can read). Exposed on both unscoped /mcp and
 * scoped /mcp/{slug} endpoints. The response marks the token's bound org
 * with `is_current: true`; an unselected account client has no current workspace.
 * `authorized` separates the workspaces this connection can act in from those
 * that are only discoverable.
 *
 * Cross-org reads from inside `query_sdk` / `run_sdk` go through `client.org(slug)`;
 * scoped connections retain their explicit /mcp/{slug} binding.
 */

import { type Static, Type } from '@sinclair/typebox';
import type { Env } from '../index';
import { getWorkspaceProvider } from '../workspace';
import type { OrgInfo } from '../workspace/types';
import type { AccountToolContext } from './registry';
import { withValidatedArgs } from './validate-args';
import { listLiveGrantedMemberWorkspaces } from '../auth/oauth/workspace-grants';

export const ListOrganizationsSchema = Type.Object({
  search: Type.Optional(
    Type.String({ description: 'Filter organizations by name (case-insensitive substring match)' })
  ),
});

export const listOrganizations = withValidatedArgs(
  'list_organizations',
  ListOrganizationsSchema,
  listOrganizationsImpl
);

export interface DiscoverableOrganization extends OrgInfo {
  /**
   * Whether this connection can act in the workspace: its current workspace, or
   * one `client.org(slug)` accepts. Mirrors `resolveCrossOrgToolContext`
   * (sandbox/client-sdk.ts), which stays the enforcement point.
   */
  authorized: boolean;
}

/**
 * The workspaces a caller may discover, each marked with whether this
 * connection is authorized to act there. Shared by the `list_organizations`
 * tool and `client.organizations.list`.
 *
 * Only PRIVATE memberships outside the grant snapshot are confidential. Public
 * workspaces are visible to any caller (including anonymous), so hiding one
 * from its own member would only break managed-auth onboarding.
 */
export async function listDiscoverableOrganizations(
  ctx: AccountToolContext,
  search?: string
): Promise<DiscoverableOrganization[]> {
  const orgs = await getWorkspaceProvider().listOrganizations(search, ctx.userId);
  const grantedIds =
    !ctx.chatSenderReach && Array.isArray(ctx.grantedOrganizationIds) && ctx.userId
      ? new Set(
          (
            await listLiveGrantedMemberWorkspaces({
              userId: ctx.userId,
              grantedOrganizationIds: ctx.grantedOrganizationIds,
            })
          ).map((workspace) => workspace.id)
        )
      : null;
  const canSwitch = ctx.allowCrossOrg && !ctx.agentId && ctx.actingAutomationId == null;
  const isAuthorized = (org: OrgInfo): boolean => {
    if (org.id === ctx.organizationId) return true;
    if (ctx.chatSenderReach) return org.is_member;
    return canSwitch && grantedIds !== null && grantedIds.has(org.id);
  };
  return orgs
    .filter(
      (org) =>
        grantedIds === null ||
        !org.is_member ||
        org.visibility === 'public' ||
        grantedIds.has(org.id)
    )
    .map((org) => ({ ...org, authorized: isAuthorized(org) }));
}

async function listOrganizationsImpl(
  args: Static<typeof ListOrganizationsSchema>,
  _env: Env,
  ctx: AccountToolContext
): Promise<unknown> {
  const orgs = await listDiscoverableOrganizations(ctx, args.search);
  return orgs.map((o) => ({
    slug: o.slug,
    name: o.name,
    is_member: o.is_member,
    is_personal: o.is_personal,
    is_current: ctx.organizationId !== null && o.id === ctx.organizationId,
    authorized: o.authorized,
    visibility: o.visibility,
    ...(o.managed_auth ? { managed_auth: o.managed_auth } : {}),
  }));
}
