/**
 * What the policy gate needs from modules it cannot import: each tool's schema
 * and its runner for an approved call, and the holder of calls that wait for a
 * person. A leaf module: tools register while the tool graph, which is
 * circular, is still loading.
 */
import type { TSchema } from '@sinclair/typebox';
import type { ActingPrincipal } from '../../authz/entity-policy';
import type { Env } from '../../index';
import type { ToolContext } from '../registry';
import type { PendingActionApproval } from './govern-action';

/** `runs.action_key` of a tool action held for approval. */
export const HELD_ACTION_KEY = 'workspace_action';

/**
 * How to run a tool call once a person approved it: arguments are validated
 * again, but the access tier and the policy that held it are not re-entered.
 * Only `applyHeldAction` runs one.
 */
interface ApprovedActionRunner {
  schema: TSchema;
  run(args: never, env: Env, ctx: ToolContext): Promise<unknown>;
}

const runners = new Map<string, ApprovedActionRunner>();

export function registerApprovedActionRunner(toolName: string, runner: ApprovedActionRunner): void {
  runners.set(toolName, runner);
}

export function approvedActionRunner(toolName: string): ApprovedActionRunner | undefined {
  return runners.get(toolName);
}

/** The arguments a tool's contract marks `writeOnly`: credential material that is never stored or echoed. */
export function writeOnlyArgs(toolName: string, action: string): string[] {
  const schema = runners.get(toolName)?.schema;
  if (!schema) return [];
  const variants: TSchema[] = schema.anyOf ?? [schema];
  return variants
    .filter((variant) => [undefined, action].includes(variant.properties?.action?.const))
    .flatMap((variant) => Object.entries<TSchema>(variant.properties ?? {}))
    .filter(([, property]) => property.writeOnly === true)
    .map(([name]) => name);
}

export interface ActionHold {
  tool: string;
  action: string;
  /** The policy action that asked for approval. */
  policyAction: string;
  args: Record<string, unknown>;
  actor: ActingPrincipal;
}

type ActionHolder = (held: ActionHold, ctx: ToolContext) => Promise<PendingActionApproval>;

let holder: ActionHolder | undefined;

export function registerActionHolder(hold: ActionHolder): void {
  holder = hold;
}

export function holdAction(held: ActionHold, ctx: ToolContext): Promise<PendingActionApproval> {
  if (!holder) throw new Error(`${held.tool}.${held.action} needs approval, but nothing here can hold it.`);
  return holder(held, ctx);
}
