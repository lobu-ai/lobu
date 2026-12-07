import type { QuotaRule } from "../authz/operation-quota";
import type { PolicyConversation } from "../authz/policy-conversation";

/** Facts the server derives about one call at claim. Nothing here comes from the worker. */
export interface PolicyCall {
  connector: string;
  operation: string;
  connection_id: number;
  /** The stored input dispatch sends. */
  input: Record<string, unknown>;
  caller: { kind: string | null; id: string | null };
  /**
   * The verified person behind the call, stamped on the run at admission
   * (`resolvePolicyPerson`), or null when there is none.
   */
  person: string | null;
  /**
   * The Lobu-managed agent turn's conversation, stamped on the run at
   * admission (`resolvePolicyConversation`) and read from `conversations`
   * when the policy runs; null for MCP clients, people and Automation scripts.
   */
  conversation: PolicyConversation | null;
  now: Date;
}

/**
 * The one counter a policy charges for a call. `key` scopes the counter within
 * its entry; it is part of the stored counter's identity, so changing what a
 * policy returns for the same call starts a new balance.
 */
export interface PolicyLimit {
  /**
   * A usage limit's shared counter, connection id or person (prefixed `p:`);
   * a custom file's key, prefixed `k:`.
   */
  key: "pooled" | number | `p:${string}` | `k:${string}`;
  max: number;
  window: QuotaRule["window"];
  /**
   * Count each different value once per window: a value the counter has
   * already seen costs nothing, a new one costs one call. Never null.
   */
  once?: unknown;
}

/**
 * A policy is a pure function of the call and its entry's config: no state,
 * no I/O. It returns at most one limit, so each entry records at most one
 * decision per run; `null` leaves the call uncounted by that entry.
 */
export type Policy<Config> = (call: PolicyCall, config: Config) => PolicyLimit | null;
