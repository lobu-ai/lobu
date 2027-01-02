import { getRequiredAccessLevel, ownerAdminActionAlternative } from '../../auth/tool-access';
import { ToolUserError } from '../../utils/errors';
import logger from '../../utils/logger';
import { enforceAdminToolAllowlist, enforceRoleScopeAccess, isSystemContext } from '../access-control';
import type { ToolContext } from '../registry';
import { getErrorMessage } from "@lobu/core";
import { governAction, logGovernedChange, type PendingActionApproval } from './govern-action';

/**
 * Routes admin tool actions to handler functions with standardized error wrapping.
 *
 * Every action-routed tool call passes here, whichever surface made it, so the
 * access tier and the workspace policy are both enforced here before the
 * handler runs. A call the policy holds answers with its pending approval.
 *
 * Usage:
 *   return routeAction('manage_entity', args, ctx, {
 *     create: () => handleCreate(args, env, ctx),
 *     update: () => handleUpdate(id, args, env, ctx),
 *     list: () => handleList(args, env, ctx),
 *   });
 */
/**
 * Whether to note an error caught in `routeAction`. A ToolUserError is an
 * expected client fault (the REST/MCP layer turns it into a 4xx); a `warn`
 * keeps it diagnosable without reaching the error-log alerts. A read stopped
 * because its caller disconnected throws the request's abort reason; nobody is
 * waiting for the answer, so it is not noted, matching `executeTool`. Genuine
 * handler faults are not logged here: the tool call boundary
 * (`logToolCallFailure`) or the caller's own boundary records each failure
 * once, under its issue fingerprint.
 */
function shouldWarn(error: unknown, ctx: ToolContext): boolean {
  return !ctx.abortSignal?.aborted && error instanceof ToolUserError;
}

export async function enforceActionAccess(toolName: string, action: string, ctx: ToolContext): Promise<void> {
  const requiredAccess = getRequiredAccessLevel(toolName, { action }, false);
  enforceAdminToolAllowlist(requiredAccess, toolName, ctx.adminTools);
  // Automation reactions and other in-process system calls historically run with
  // userId=null + isAuthenticated=true. Preserve that path while enforcing the
  // policy table for real user/OAuth sessions that reach handlers via run / query.
  if (isSystemContext(ctx)) return;

  await enforceRoleScopeAccess(
    requiredAccess,
    ctx,
    `${toolName}.${action}`,
    `Action ${toolName}.${action} requires workspace membership with write access.`,
    ownerAdminActionAlternative(toolName, action)
  );
}

const isPendingApproval = (result: unknown) =>
  (result as { status?: unknown } | null)?.status === 'pending_approval';

export async function routeAction<TResult>(
  toolName: string,
  args: { action: string },
  ctx: ToolContext,
  handlers: Record<string, () => Promise<TResult>>
): Promise<TResult | PendingActionApproval> {
  const { action } = args;
  const handler = handlers[action];
  if (!handler) {
    // Unknown action is a caller/input fault (a 4xx), not an operational error.
    throw new ToolUserError(`Unknown action: ${action}`, 400);
  }

  await enforceActionAccess(toolName, action, ctx);
  const held = await governAction(toolName, action, args, ctx);
  if (held) return held;

  try {
    const result = await handler();
    if (!isPendingApproval(result)) await logGovernedChange(toolName, action, ctx);
    return result;
  } catch (error) {
    if (shouldWarn(error, ctx)) logger.warn(
      {
        error,
        error_message: getErrorMessage(error),
        error_stack: error instanceof Error ? error.stack : undefined,
      },
      `${toolName} error:`
    );
    throw error;
  }
}

/**
 * Requires a field to be present, throwing a descriptive error if missing.
 * Common pattern for requiring entity_id, automation_id, etc. per action.
 */
export function requireField<T>(value: T | undefined | null, fieldName: string, action: string): T {
  if (value === undefined || value === null) {
    // Missing required input is a caller fault (a 400), not an operational
    // error — so it returns the right status and stays out of the error log.
    throw new ToolUserError(`${fieldName} is required for ${action} action`, 400);
  }
  return value;
}
