import type { OperationTargetLimit } from "@lobu/core/contracts/tools/manage-operations";
import { type DbClient, pgTextArray } from "../db/client";
import { type CustomPolicyResult, PolicyRuntimeUnavailable, runCustomPolicy } from "../policies/custom";
import type { PolicyCall, PolicyLimit } from "../policies/policy";
import { usageLimit } from "../policies/usage-limit";
import {
  type CounterRow,
  isCustomQuota,
  limitCounterKey,
  matchesQuota,
  quotaMetrics,
  quotaUsage,
  quotaWindow,
  readQuotaRules,
} from "./operation-quota";

type Subject = { budget_id: string; limit: PolicyLimit };
export async function loadQuotaUsage(sql: DbClient, org: string, subjects: Subject[]) {
  const keys = new Set<string>();
  for (const { budget_id, limit } of subjects)
    for (const metric of quotaMetrics) keys.add(limitCounterKey(org, budget_id, limit.key, metric));
  const [snapshot] = keys.size
    ? await sql`SELECT statement_timestamp() AS now, COALESCE(jsonb_agg(to_jsonb(r)), '[]') AS balances
    FROM rate_limits r WHERE r.key=ANY(${pgTextArray([...keys])}::text[]) AND r.expires_at>statement_timestamp()`
    : [];
  const rows = new Map<string, CounterRow>((snapshot?.balances ?? []).map((r: CounterRow) => [r.key, r]));
  const now = snapshot ? new Date(snapshot.now) : new Date();
  return ({ budget_id, limit }: Subject) => quotaUsage(org, budget_id, limit, rows, now);
}

/** At most this many live counters are listed per custom entry. */
const MAX_CUSTOM_COUNTERS = 20;

/**
 * The live counters a custom file has charged, by the key it returned. A file
 * chooses its counter per call, so these are the keys its calls produced in
 * their current windows; its max is the file's, so no `remaining` is shown.
 */
export async function customCounters(sql: DbClient, org: string, budgetId: string) {
  // The stored key is `operation-quota:[1,org,budget,"k:<key>",metric]`; match its fixed prefix literally.
  const prefix = "operation-quota:" + JSON.stringify([1, org, budgetId]).slice(0, -1) + ',"k:';
  const literal = [...prefix].map((ch) => ("\\%_".includes(ch) ? "\\" + ch : ch)).join("");
  const rows = await sql<CounterRow & { now: Date }>`
    SELECT key, count, window_started_at, expires_at, statement_timestamp() AS now FROM rate_limits
    WHERE key LIKE ${literal + "%"} ESCAPE '\\' AND expires_at > statement_timestamp()
      -- Counter rows only: a distinct-value row ends with its digest instead.
      AND (key LIKE '%,"used"]' OR key LIKE '%,"refused"]' OR key LIKE '%,"over"]')
    ORDER BY key COLLATE "C" LIMIT ${MAX_CUSTOM_COUNTERS * quotaMetrics.length + 1}`;
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const counters: { key: string; used: number; refused: number; over: number; reset_at: string }[] = [];
  for (const row of rows) {
    const parts = JSON.parse(row.key.slice("operation-quota:".length)) as unknown[];
    // Only each counter's `used` row starts an entry; distinct-value rows are not counters.
    if (parts.length !== 5 || parts[4] !== "used" || typeof parts[3] !== "string") continue;
    const scope = parts[3] as `k:${string}`;
    const same = (metric: "refused" | "over") => {
      const other = byKey.get(limitCounterKey(org, budgetId, scope, metric));
      return other && +new Date(other.window_started_at) === +new Date(row.window_started_at) &&
        +new Date(other.expires_at) === +new Date(row.expires_at) ? Number(other.count) : 0;
    };
    counters.push({ key: scope.slice(2), used: Number(row.count), refused: same("refused"), over: same("over"),
      reset_at: new Date(row.expires_at).toISOString() });
    if (counters.length === MAX_CUSTOM_COUNTERS) break;
  }
  return counters;
}

/** A sample call for `/explain`: custom files are evaluated for it, never charged. */
type LimitSample = Pick<PolicyCall, "input" | "caller">;

/**
 * Targets have already passed catalog visibility and pagination. `person` is
 * the caller's verified person (`resolvePolicyPerson`): a limit kept per
 * person shows them their own counter.
 */
export async function limitsForTargets(
  sql: DbClient,
  org: string,
  targets: { key: string; connectionId: number }[],
  authority: "manager" | "restricted" | "owner",
  options: { owned?: ReadonlySet<number>; person?: string | null; sample?: LimitSample } = {},
): Promise<OperationTargetLimit[][]> {
  const { owned = new Set<number>(), person = null, sample } = options;
  const rules = targets.length ? (await readQuotaRules(sql, org)).rules : [];
  const matches = targets.map((t) => rules.filter((r) => matchesQuota(r, t.key, t.connectionId)));
  // Discovery has no call, so a custom entry's counter is unknown; only a sample evaluates it.
  const evaluations = new Map<string, CustomPolicyResult>();
  if (sample)
    for (const [i, group] of matches.entries())
      for (const entry of group) {
        if (!isCustomQuota(entry)) continue;
        const [connector, operation] = targets[i]!.key.split("::") as [string, string];
        // A sample is not made in a conversation.
        const call = { connector, operation, connection_id: targets[i]!.connectionId, ...sample, person, conversation: null, now: new Date() };
        evaluations.set(`${i}:${entry.budget_id}`, await runCustomPolicy(entry, call).catch((err) => {
          if (err instanceof PolicyRuntimeUnavailable) return { error: err.message };
          throw err;
        }));
      }
  const subjects = matches.map((group, i) =>
    group.map((rule): Subject | null => {
      if (!isCustomQuota(rule)) {
        const limit = usageLimit({ connection_id: targets[i]!.connectionId, person }, rule);
        return limit && { budget_id: rule.budget_id, limit };
      }
      const evaluation = evaluations.get(`${i}:${rule.budget_id}`);
      if (!evaluation || "error" in evaluation || !evaluation.limit || evaluation.limit.once === null) return null;
      const { key, max, window } = evaluation.limit;
      return { budget_id: rule.budget_id, limit: { key: `k:${key}`, max, window } };
    }),
  );
  const usage = await loadQuotaUsage(sql, org, subjects.flat().filter((s): s is Subject => s !== null));
  return matches.map((group, i) =>
    group.map((rule, j): OperationTargetLimit => {
      const subject = subjects[i]![j];
      if (isCustomQuota(rule)) {
        const evaluation = evaluations.get(`${i}:${rule.budget_id}`);
        if (!evaluation) return { on_exceed: rule.on_exceed, conditional: true };
        const { refused, over, at_least, ...totals } = subject ? usage(subject) : ({} as Partial<ReturnType<typeof usage>>);
        return {
          budget_id: rule.budget_id,
          on_exceed: rule.on_exceed,
          conditional: true,
          ...("error" in evaluation ? { error: evaluation.error } : { result: evaluation.limit }),
          ...(subject ? { ...totals, refused, over, ...(at_least ? { at_least } : {}) } : {}),
        };
      }
      // A limit kept per person has no counter for a caller with no person: Block refuses their calls.
      // A manager still sees the whole limit, without counts.
      if (!subject) {
        if (authority === "manager") {
          const { budget_id, window, max_calls, on_exceed, count_by } = rule;
          return { budget_id, per: "person" as const, window, max_calls, on_exceed, ...(count_by ? { count_by } : {}), no_person: true as const };
        }
        return rule.on_exceed === "log"
          ? { on_exceed: "log" }
          : { on_exceed: "deny", exhausted: true, reset_at: quotaWindow(rule.window, new Date()).end };
      }
      const totals = usage(subject);
      // An owner sees the full limit when its counter is their own connection's,
      // and every caller sees a limit kept per person on their own counter.
      const scope = subject.limit.key;
      if (
        authority === "manager" ||
        rule.per === "person" ||
        (authority === "owner" && typeof scope === "number" && owned.has(scope))
      ) {
        const { budget_id, per, window, max_calls, on_exceed, count_by } = rule;
        const { refused, over, at_least, ...publicTotals } = totals;
        return {
          budget_id,
          per,
          window,
          max_calls,
          on_exceed,
          ...(count_by ? { count_by } : {}),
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
