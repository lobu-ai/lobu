import type { OperationTargetLimit } from "@lobu/core/contracts/tools/manage-operations";
import { type DbClient, pgTextArray } from "../db/client";
import {
  type CounterRow,
  matchesQuota,
  quotaCounterKey,
  quotaMetrics,
  type QuotaRule,
  quotaUsage,
  readQuotaRules,
} from "./operation-quota";

type Subject = { rule: QuotaRule; connectionId: number | null };
export async function loadQuotaUsage(sql: DbClient, org: string, subjects: Subject[]) {
  const keys = new Set<string>();
  for (const { rule, connectionId } of subjects)
    for (const metric of quotaMetrics)
      keys.add(quotaCounterKey(org, rule, connectionId, metric));
  const [snapshot] = keys.size
    ? await sql`SELECT statement_timestamp() AS now, COALESCE(jsonb_agg(to_jsonb(r)), '[]') AS balances
    FROM rate_limits r WHERE r.key=ANY(${pgTextArray([...keys])}::text[]) AND r.expires_at>statement_timestamp()`
    : [];
  const rows = new Map<string, CounterRow>((snapshot?.balances ?? []).map((r: CounterRow) => [r.key, r]));
  const now = snapshot ? new Date(snapshot.now) : new Date();
  return (rule: QuotaRule, connectionId: number | null) => quotaUsage(rule, org, connectionId, rows, now);
}

/** Targets have already passed catalog visibility and pagination. */
export async function limitsForTargets(
  sql: DbClient,
  org: string,
  targets: { key: string; connectionId: number }[],
  authority: "manager" | "restricted" | "owner",
  owned: ReadonlySet<number> = new Set(),
): Promise<OperationTargetLimit[][]> {
  const rules = targets.length ? (await readQuotaRules(sql, org)).rules : [];
  const matches = targets.map((t) => rules.filter((r) => matchesQuota(r, t.key, t.connectionId)));
  const usage = await loadQuotaUsage(
    sql,
    org,
    matches.flatMap((rules, i) => rules.map((rule) => ({ rule, connectionId: targets[i]!.connectionId }))),
  );
  return matches.map((group, i) =>
    group.map((rule) => {
      const connectionId = targets[i]!.connectionId;
      const totals = usage(rule, connectionId);
      if (
        authority === "manager" ||
        (authority === "owner" && rule.per === "connection" && owned.has(connectionId))
      ) {
        const { budget_id, per, window, max_calls, on_exceed } = rule;
        const { refused, over, at_least, ...publicTotals } = totals;
        return {
          budget_id,
          per,
          window,
          max_calls,
          on_exceed,
          ...publicTotals,
          ...(authority === "manager"
            ? { refused, over, ...(at_least ? { at_least } : {}) }
            : at_least?.includes("used")
              ? { at_least: ["used"] }
              : {}),
        };
      }
      return rule.on_exceed === "log"
        ? { on_exceed: "log" }
        : { on_exceed: "deny", exhausted: totals.remaining === 0, reset_at: totals.reset_at };
    }),
  );
}
