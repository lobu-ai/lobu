import { createHash } from "node:crypto";
import { stableStringify } from "@lobu/core/contracts/tools/view-content-hash";
import { Temporal } from "@js-temporal/polyfill";
import { z } from "zod";
import type { DbClient } from "../db/client";
import type { PolicyLimit } from "../policies/policy";
import { type UsageLimitConfig, usageLimit } from "../policies/usage-limit";
import { pointerTokens } from "./policy-conditions";

export const quotaBudgetId = z.string().uuid();
// Reads strip keys a newer writer may have added; writes stay strict.
const fixedWindow = z.object({ kind: z.literal("fixed"), seconds: z.number().int().min(60).max(31536000) });
const calendarWindow = z.object({
  kind: z.literal("calendar"),
  unit: z.enum(["day", "week", "month"]),
  timezone: z
    .string()
    .max(128)
    .refine((zone) => {
      if (!zone || /^[+-]/.test(zone)) return false;
      try {
        new Intl.DateTimeFormat("en", { timeZone: zone });
        return true;
      } catch {
        return false;
      }
    }, "Expected an IANA timezone"),
});
/** At least `seconds` between admitted calls: an admitted call opens a window that ends when the gap does. */
const gapWindow = z.object({ kind: z.literal("gap"), seconds: z.number().int().min(1).max(86400) });
const target = z.object({
  operation_key: z
    .string()
    .max(512)
    .regex(/^[^:\s\x00]+::[^:\s\x00]+$/),
  connection_id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
});
/** Count each different value at this pointer in the call's input once per window. */
const countBy = z.object({
  field: z
    .string()
    .refine((field) => field.startsWith("/") && pointerTokens(field) !== null, "Expected a JSON pointer such as /customer_id"),
});
const configFields = {
  budget_id: quotaBudgetId,
  max_calls: z.number().int().min(1).max(10000),
  per: z.enum(["pooled", "connection", "person"]),
  keep_call_history: z.boolean(),
};

export const quotaConfig = z
  .object({
    ...configFields,
    count_by: countBy.strict().optional(),
    targets: z.array(target.strict()).min(1).max(50),
    window: z.discriminatedUnion("kind", [fixedWindow.strict(), calendarWindow.strict(), gapWindow.strict()]),
  })
  .strict();
const storedQuotaConfig = z.object({
  ...configFields,
  count_by: countBy.optional(),
  targets: z.array(target).min(1).max(50),
  window: z.discriminatedUnion("kind", [fixedWindow, calendarWindow, gapWindow]),
});
const POLICY_FILE_WINDOWS = '{ calendar: "day" | "week" | "month", timezone? } or { seconds }';
const policyFileCalendar = z
  .object({ calendar: calendarWindow.shape.unit, timezone: calendarWindow.shape.timezone.optional() })
  .strict();
const policyFileFixed = z.object({ seconds: fixedWindow.shape.seconds }).strict();

/**
 * A custom policy file's window, in lobu.config's shape: `{ calendar,
 * timezone? }` (default UTC) or `{ seconds }`, read into the stored window. A
 * file cannot return a minimum gap, and the stored `{ kind, ... }` shape is
 * refused, naming the shape to return.
 */
export function policyFileWindow(raw: unknown): { window: QuotaRule["window"] } | { error: string } {
  const at = "result.window";
  const record = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  if (record?.kind === "gap")
    return { error: `${at}: a custom policy file cannot return a minimum gap; return ${POLICY_FILE_WINDOWS}.` };
  if (!record || "kind" in record || !("calendar" in record || "seconds" in record))
    return { error: `${at}: return ${POLICY_FILE_WINDOWS}.` };
  if ("calendar" in record) {
    const calendar = policyFileCalendar.safeParse(record);
    if (!calendar.success) return { error: quotaIssues(calendar.error, at) };
    return { window: { kind: "calendar", unit: calendar.data.calendar, timezone: calendar.data.timezone ?? "UTC" } };
  }
  const fixed = policyFileFixed.safeParse(record);
  return fixed.success ? { window: { kind: "fixed", seconds: fixed.data.seconds } } : { error: quotaIssues(fixed.error, at) };
}

/** A usage limit's options that cannot be combined, or null. Checked on write and on read. */
export function usageLimitProblem(rule: Pick<QuotaRule, "max_calls" | "window" | "count_by">): string | null {
  if (rule.window.kind !== "gap") return null;
  if (rule.max_calls !== 1) return "window: a minimum gap allows one call at a time, so max_calls must be 1.";
  if (rule.count_by) return "count_by: a minimum gap counts every call, so it cannot count different values.";
  return null;
}
/**
 * A custom policy file's entry. Its counter, max and window come from the file
 * at claim; the file's `configSchema` is checked on write, not here.
 */
const customFields = {
  budget_id: quotaBudgetId,
  policy: z.literal("custom"),
  source: z.string().min(1),
  config: z.record(z.string(), z.unknown()),
  /** Stored only when true, so entries written before it read back unchanged. */
  keep_call_history: z.literal(true).optional(),
};
export const customQuotaConfig = z
  .object({ ...customFields, targets: z.array(target.strict()).min(1).max(50) })
  .strict();
const storedCustomQuotaConfig = z.object({ ...customFields, targets: z.array(target).min(1).max(50) });
export const quotaMode = z.enum(["deny", "log"]);
/** `config_key` marks a limit declared in lobu.config. */
export type QuotaRule = z.infer<typeof quotaConfig> & { on_exceed: z.infer<typeof quotaMode>; config_key?: string };
export type CustomQuotaRule = z.infer<typeof customQuotaConfig> & {
  on_exceed: z.infer<typeof quotaMode>;
  config_key?: string;
};
/** One stored entry: a built-in usage limit (no `policy`) or a custom policy file. */
export type QuotaEntry = QuotaRule | CustomQuotaRule;
export function isCustomQuota(entry: QuotaEntry): entry is CustomQuotaRule {
  return "policy" in entry && entry.policy === "custom";
}
/**
 * Why a call is refused, and its action shown blocked in discovery, while a
 * matching stored limit cannot be read; with names, which limits.
 */
export function unreadableLimitText(names?: readonly string[]): string {
  return `A usage limit on this action can't be read${names?.length ? ` (${names.join(", ")})` : ""}; an admin must fix or delete it.`;
}
/** A stored limit this version cannot read. Its readable targets still fail closed. */
export type InvalidQuotaRule = { budget_id: string; error: string; targets: QuotaRule["targets"]; config_key?: string };
export type QuotaOutcome = "admitted" | "over" | "refused";
export const maxOverlappingQuotas = 4;

// Fixed namespace for limits declared in lobu.config; never change it, counters are keyed by the derived id.
const KEYED_BUDGET_NAMESPACE = Buffer.from("6c0b3f0e8a1d4f6b9e2a5d7c3b1f0a94", "hex");

/**
 * A declared limit's budget id: a UUIDv5 of its organization and config key, so
 * re-applying the same entry keeps its counters.
 */
export function keyedBudgetId(org: string, configKey: string) {
  const hash = createHash("sha1").update(KEYED_BUDGET_NAMESPACE).update(JSON.stringify([org, configKey])).digest();
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function matchesQuota(rule: Pick<QuotaRule, "targets">, operationKey: string, connectionId?: number) {
  return rule.targets.some(
    (t) =>
      t.operation_key === operationKey && (t.connection_id === undefined || t.connection_id === connectionId),
  );
}

export function quotaWindow(window: QuotaRule["window"], now: Date) {
  // A gap opens when a call is admitted, so an idle one is available now.
  if (window.kind === "gap")
    return { start: now.toISOString(), end: new Date(now.getTime() + window.seconds * 1000).toISOString() };
  if (window.kind === "fixed") {
    const width = window.seconds * 1000;
    const start = Math.floor(now.getTime() / width) * width;
    return { start: new Date(start).toISOString(), end: new Date(start + width).toISOString() };
  }
  const local = Temporal.Instant.fromEpochMilliseconds(now.getTime())
    .toZonedDateTimeISO(window.timezone)
    .toPlainDate();
  const day =
    window.unit === "month"
      ? local.with({ day: 1 })
      : window.unit === "week"
        ? local.subtract({ days: local.dayOfWeek - 1 })
        : local;
  const next = day.add(
    window.unit === "month" ? { months: 1 } : window.unit === "week" ? { weeks: 1 } : { days: 1 },
  );
  // One ISO format for every window boundary: `Date#toISOString`, with milliseconds.
  const iso = (date: typeof day) => new Date(date.toZonedDateTime(window.timezone).toInstant().epochMilliseconds).toISOString();
  return { start: iso(day), end: iso(next) };
}

function quotaIssues(error: z.ZodError, prefix?: string) {
  return error.issues
    .slice(0, 3)
    .map((issue) => [prefix, ...issue.path].filter((p) => p !== undefined).join(".") + ": " + issue.message)
    .join("; ");
}

/**
 * Every stored limit, parsed per row. A row this version cannot read is
 * returned in `invalid` instead of failing every reader; `revision` covers the
 * stored rows, so pods that parse differently still agree on it.
 */
export async function readQuotaRules(
  sql: DbClient,
  org: string,
  operationKey?: string,
): Promise<{ rules: QuotaEntry[]; invalid: InvalidQuotaRule[]; revision: string }> {
  const rows = await sql<{ condition: unknown; effect: string | null; config_key: string | null }>`SELECT p.condition, e.effect, p.config_key FROM write_approval_policies p
    LEFT JOIN write_policy_action_effects e ON e.policy_id=p.id AND e.action='execute'
    WHERE p.organization_id=${org} AND p.hook='operation_quota'
    ${operationKey ? sql`AND (p.condition->0->'targets') @> ${sql.json([{ operation_key: operationKey }])}::jsonb` : sql``}
    ORDER BY p.scope_key`;
  const rules: QuotaEntry[] = [];
  const invalid: InvalidQuotaRule[] = [];
  for (const row of rows) {
    const stored = (row.condition as Record<string, unknown>[])[0]!;
    // A row without `policy` is a usage limit; a kind this version does not know fails closed.
    const config = stored.policy === undefined
      ? storedQuotaConfig.safeParse(stored)
      : storedCustomQuotaConfig.safeParse(stored);
    const mode = quotaMode.safeParse(row.effect ?? "deny");
    const keyed = row.config_key === null ? {} : { config_key: row.config_key };
    const conflict = config.success && !("policy" in config.data) ? usageLimitProblem(config.data) : null;
    if (config.success && mode.success && conflict === null) {
      rules.push({ ...config.data, on_exceed: mode.data, ...keyed });
      continue;
    }
    invalid.push({
      // The table's check constraint guarantees a UUID budget_id on every row.
      budget_id: String(stored.budget_id),
      error: [config.error && quotaIssues(config.error), conflict, mode.error && quotaIssues(mode.error, "on_exceed")]
        .filter(Boolean)
        .join("; "),
      targets: (Array.isArray(stored.targets) ? stored.targets : []).flatMap((t) => {
        const parsed = target.safeParse(t);
        return parsed.success ? [parsed.data] : [];
      }),
      ...keyed,
    });
  }
  const revision = createHash("sha256")
    .update(JSON.stringify(["operation_quota", rows.map((row) =>
      row.config_key === null ? [row.condition, row.effect] : [row.condition, row.effect, row.config_key])]))
    .digest("hex");
  return { rules, invalid, revision };
}

export const quotaMetrics = ["used", "refused", "over"] as const;
export type QuotaMetric = (typeof quotaMetrics)[number];
/** A counter's stored identity: every live balance is keyed by these exact bytes. */
export function limitCounterKey(org: string, budgetId: string, scope: PolicyLimit["key"], metric: QuotaMetric) {
  return "operation-quota:" + JSON.stringify([1, org, budgetId, scope, metric]);
}
/**
 * The row recording that a counter has seen one distinct value in its window.
 * It lives beside the counter's own rows and is only read or written while
 * that counter's `used` row is locked.
 */
export function limitMemberKey(org: string, budgetId: string, scope: PolicyLimit["key"], value: unknown) {
  const digest = createHash("sha256").update(stableStringify(value)).digest("hex");
  return "operation-quota:" + JSON.stringify([1, org, budgetId, scope, "seen", digest]);
}
/** A usage limit's counter for a connection, or its shared counter when there is none. */
export function quotaCounterKey(
  org: string,
  rule: Pick<QuotaRule, "budget_id"> & UsageLimitConfig,
  connectionId: number | null,
  metric: QuotaMetric,
) {
  const limit = usageLimit({ connection_id: connectionId, person: null }, rule);
  if (!limit) throw new Error("A connection is required for this allowance");
  return limitCounterKey(org, rule.budget_id, limit.key, metric);
}
export type CounterRow = {
  key: string;
  count: number;
  window_started_at: Date | string;
  expires_at: Date | string;
};
export const maximumCounter = 2147483647;
/** One counter's balance in its live window, or an empty one ending with the next window. */
export function quotaUsage(
  org: string,
  budgetId: string,
  limit: PolicyLimit,
  rows: Map<string, CounterRow>,
  now: Date,
) {
  const counts = { used: 0, refused: 0, over: 0 };
  const primary = rows.get(limitCounterKey(org, budgetId, limit.key, "used"));
  const active = primary && new Date(primary.expires_at) > now;
  const atLeast: QuotaMetric[] = [];
  if (active)
    for (const metric of quotaMetrics) {
      const row = rows.get(limitCounterKey(org, budgetId, limit.key, metric));
      if (
        row &&
        +new Date(row.window_started_at) === +new Date(primary.window_started_at) &&
        +new Date(row.expires_at) === +new Date(primary.expires_at)
      )
        counts[metric] = Number(row.count);
      if (counts[metric] === maximumCounter) atLeast.push(metric);
    }
  return {
    ...counts,
    remaining: Math.max(0, limit.max - counts.used),
    reset_at: active
      ? new Date(primary.expires_at).toISOString()
      : limit.window.kind === "gap"
        ? now.toISOString()
        : quotaWindow(limit.window, now).end,
    ...(atLeast.length ? { at_least: atLeast } : {}),
  };
}
