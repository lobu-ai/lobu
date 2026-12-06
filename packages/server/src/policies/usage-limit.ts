import type { QuotaRule } from "../authz/operation-quota";
import type { Policy, PolicyLimit } from "./policy";

/** The built-in's config. Targets and Block/Log stay on the entry. */
export type UsageLimitConfig = Pick<QuotaRule, "max_calls" | "per" | "window">;

/**
 * The built-in usage limit: every matching call counts against one shared
 * counter, or one per connection. It reads only the connection, so discovery
 * previews a target with that alone; with no connection (the workspace view)
 * only a shared counter exists.
 */
export function usageLimit(
  call: { connection_id: number | null },
  config: UsageLimitConfig,
): PolicyLimit | null {
  const key = config.per === "pooled" ? "pooled" : call.connection_id;
  return key === null ? null : { key, max: config.max_calls, window: config.window };
}
usageLimit satisfies Policy<UsageLimitConfig>;
