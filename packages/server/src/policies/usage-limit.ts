import type { QuotaRule } from "../authz/operation-quota";
import { pointerTokens, resolvePointer } from "../authz/policy-conditions";
import type { Policy, PolicyCall, PolicyLimit } from "./policy";

/** The built-in's config. Targets and Block/Log stay on the entry. */
export type UsageLimitConfig = Pick<QuotaRule, "max_calls" | "per" | "window" | "count_by">;

/**
 * The built-in usage limit: every matching call counts against one shared
 * counter, one per connection, or one per verified person. With `count_by`,
 * a call costs only when its value at that pointer is new in the window; a
 * call whose value is missing or null is not counted.
 *
 * Discovery previews a target without a call: with only a connection (and the
 * caller's own person) it finds the counter, and with no input it leaves the
 * distinct value out. With neither a connection nor a person (the workspace
 * view) only a shared counter exists.
 */
export function usageLimit(
  call: Pick<PolicyCall, "person"> & { connection_id: number | null; input?: PolicyCall["input"] },
  config: UsageLimitConfig,
): PolicyLimit | null {
  const key =
    config.per === "pooled"
      ? "pooled"
      : config.per === "person"
        ? call.person === null ? null : (`p:${call.person}` as const)
        : call.connection_id;
  if (key === null) return null;
  const limit: PolicyLimit = { key, max: config.max_calls, window: config.window };
  if (!config.count_by || call.input === undefined) return limit;
  const tokens = pointerTokens(config.count_by.field);
  const value = tokens === null ? undefined : resolvePointer(call.input, tokens);
  return value === undefined || value === null ? null : { ...limit, once: value };
}
usageLimit satisfies Policy<UsageLimitConfig>;
