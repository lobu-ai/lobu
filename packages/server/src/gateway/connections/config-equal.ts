import { stableStringify } from "@lobu/core/contracts/tools/view-content-hash";

/**
 * Deep structural equality for plain config objects (nested-aware, key-order
 * independent): a shallow `!==` compares nested objects by reference, so it
 * misses a changed inner field and flags an identical re-submitted one. Shared by `ChatInstanceManager` (decides whether to restart an
 * adapter) and the agent-config update route (decides whether an update is a
 * noop). These two MUST agree.
 */
export function configsEqual(
  a: Record<string, unknown>,
  b: Record<string, unknown>
): boolean {
  return stableStringify(a) === stableStringify(b);
}
