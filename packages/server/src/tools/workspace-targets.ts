import { type LiveGrantMembership, listLiveGrantMemberships } from '../auth/oauth/workspace-grants';
import { ToolUserError } from '../utils/errors';
import logger from '../utils/logger';
import { type WorkspaceGrant, WorkspaceSelectionRequired } from './access-control';
import type { AccountToolContext } from './registry';

const MAX_NAMED_WORKSPACE_TARGETS = 10;

type SoleGrantCaller = Pick<
  AccountToolContext,
  'organizationId' | 'userId' | 'allowCrossOrg' | 'grantedOrganizationIds' | 'agentId' | 'actingAutomationId' | 'chatSenderReach'
>;

/** Only an unbound account OAuth grant can act in a workspace it did not name. */
function mayDefaultToSoleGrant(caller: SoleGrantCaller): boolean {
  return (
    !caller.organizationId &&
    caller.allowCrossOrg &&
    !caller.agentId &&
    caller.actingAutomationId == null &&
    !caller.chatSenderReach
  );
}

/**
 * The live grant an untargeted call may default within, read now, or null
 * (without a read) when the caller can never default.
 */
export async function readDefaultableGrant(caller: SoleGrantCaller): Promise<LiveGrantMembership[] | null> {
  if (!mayDefaultToSoleGrant(caller) || !caller.userId || !caller.grantedOrganizationIds?.length) return null;
  return listLiveGrantMemberships({ userId: caller.userId, grantedOrganizationIds: caller.grantedOrganizationIds });
}

/**
 * The workspace an unbound account OAuth caller acts in when it names none:
 * the only entry of its live grant. Derived from the grant as read now and
 * never stored, so granting a second workspace or losing the membership
 * returns untargeted calls to the selection error. Bound, identity-bound and
 * chat-sender contexts never get one.
 */
export function pickSoleGrant<T>(caller: SoleGrantCaller, liveGrant: readonly T[]): T | null {
  return mayDefaultToSoleGrant(caller) && liveGrant.length === 1 ? liveGrant[0]! : null;
}

/** Read the caller's live grant and apply {@link pickSoleGrant}. */
export async function resolveSoleGrant(caller: SoleGrantCaller): Promise<LiveGrantMembership | null> {
  const liveGrant = await readDefaultableGrant(caller);
  return liveGrant ? pickSoleGrant(caller, liveGrant) : null;
}

/**
 * Name the workspaces an unbound caller may target, and the exact selection
 * call when there is only one. The list is the caller's own live grant, so it
 * reveals nothing the caller could not already select.
 */
export function workspaceTargetsHint(liveGrant: readonly Pick<LiveGrantMembership, 'slug'>[]): string {
  const slugs = liveGrant.map((workspace) => workspace.slug);
  if (slugs.length === 0) return '';
  if (slugs.length === 1) {
    return ` The one workspace this connection can target is ${slugs[0]}: call await client.org(${JSON.stringify(slugs[0])}) and use the client it returns.`;
  }
  const named = slugs.slice(0, MAX_NAMED_WORKSPACE_TARGETS).join(', ');
  const more = slugs.length > MAX_NAMED_WORKSPACE_TARGETS ? ` and ${slugs.length - MAX_NAMED_WORKSPACE_TARGETS} more` : '';
  return ` Workspaces this connection can target: ${named}${more}. Select one with await client.org("<slug>").`;
}

/** {@link workspaceTargetsHint} for a grant not yet read. Error path only; a failed lookup drops the hint. */
export async function grantedWorkspaceTargetsHint({ userId, grantedOrganizationIds }: WorkspaceGrant): Promise<string> {
  if (!userId || !grantedOrganizationIds?.length) return '';
  try {
    return workspaceTargetsHint(await listLiveGrantMemberships({ userId, grantedOrganizationIds }));
  } catch (error) {
    logger.warn({ error }, '[mcp] granted workspace lookup failed for an unbound tool call');
    return '';
  }
}

/** The missing-selection error naming an already-read live grant. */
export function workspaceSelectionError(
  grant: WorkspaceGrant,
  liveGrant: readonly Pick<LiveGrantMembership, 'slug'>[]
): ToolUserError {
  // A plain ToolUserError, so the error boundary does not read the grant again.
  const required = new WorkspaceSelectionRequired(grant);
  return new ToolUserError(required.message + workspaceTargetsHint(liveGrant), required.httpStatus, required.code);
}

/** Name the selectable workspaces on a missing-selection error; others pass through. */
export async function withGrantedWorkspaceTargets<T>(error: T): Promise<T | ToolUserError> {
  if (!(error instanceof WorkspaceSelectionRequired)) return error;
  const hint = await grantedWorkspaceTargetsHint(error.grant);
  return hint ? new ToolUserError(error.message + hint, error.httpStatus, error.code) : error;
}
