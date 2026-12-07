import type { QuotaRule } from "../authz/operation-quota";

/** Facts the server derives about one call at claim. Nothing here comes from the worker. */
export interface PolicyCall {
  connector: string;
  operation: string;
  connection_id: number;
  /** The stored input dispatch sends. */
  input: Record<string, unknown>;
  caller: { kind: string | null; id: string | null };
  /**
   * The verified person behind the call. Always null until the per-person
   * option (contract C3) stamps one on the run at admission.
   */
  person: null;
  now: Date;
}

/**
 * The one counter a policy charges for a call. `key` scopes the counter within
 * its entry; it is part of the stored counter's identity, so changing what a
 * policy returns for the same call starts a new balance.
 */
export interface PolicyLimit {
  /** A usage limit's shared counter or connection id; a custom file's key, prefixed `k:`. */
  key: "pooled" | number | `k:${string}`;
  max: number;
  window: QuotaRule["window"];
}

/**
 * A policy is a pure function of the call and its entry's config: no state,
 * no I/O. It returns at most one limit, so each entry records at most one
 * decision per run; `null` leaves the call uncounted by that entry.
 */
export type Policy<Config> = (call: PolicyCall, config: Config) => PolicyLimit | null;
