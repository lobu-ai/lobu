import { listLiveGrantedMemberWorkspaces } from '../auth/oauth/workspace-grants';
import { ToolUserError } from '../utils/errors';
import logger from '../utils/logger';
import { type WorkspaceGrant, WorkspaceSelectionRequired } from './access-control';

const MAX_NAMED_WORKSPACE_TARGETS = 10;

/**
 * Name the workspaces an unbound caller may target, and the exact selection
 * call when there is only one. The list comes from the caller's own grant
 * joined to its live memberships, so it reveals nothing the caller could not
 * already select. Runs only on the error path; a failed lookup drops the hint.
 */
export async function grantedWorkspaceTargetsHint({ userId, grantedOrganizationIds }: WorkspaceGrant): Promise<string> {
  if (!userId || !grantedOrganizationIds?.length) return '';
  try {
    const slugs = (await listLiveGrantedMemberWorkspaces({ userId, grantedOrganizationIds })).map(
      (workspace) => workspace.slug
    );
    if (slugs.length === 0) return '';
    if (slugs.length === 1) {
      return ` The one workspace this connection can target is ${slugs[0]}: call await client.org(${JSON.stringify(slugs[0])}) and use the client it returns.`;
    }
    const named = slugs.slice(0, MAX_NAMED_WORKSPACE_TARGETS).join(', ');
    const more = slugs.length > MAX_NAMED_WORKSPACE_TARGETS ? ` and ${slugs.length - MAX_NAMED_WORKSPACE_TARGETS} more` : '';
    return ` Workspaces this connection can target: ${named}${more}. Select one with await client.org("<slug>").`;
  } catch (error) {
    logger.warn({ error }, '[mcp] granted workspace lookup failed for an unbound tool call');
    return '';
  }
}

/** Name the selectable workspaces on a missing-selection error; others pass through. */
export async function withGrantedWorkspaceTargets<T>(error: T): Promise<T | ToolUserError> {
  if (!(error instanceof WorkspaceSelectionRequired)) return error;
  const hint = await grantedWorkspaceTargetsHint(error.grant);
  return hint ? new ToolUserError(error.message + hint, error.httpStatus, error.code) : error;
}
