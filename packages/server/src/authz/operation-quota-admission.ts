import type { Span } from "@lobu/core";
import type { DbClient } from "../db/client";
import { getDb, pgTextArray } from "../db/client";
import { qualifiedOperationKey } from "../tools/admin/manage_operations/handlers/shared";
import { approvalCardInteractionStatus, supersedeActionEvent } from "../tools/admin/approval-events";
import { insertEvent } from "../utils/insert-event";
import logger from "../utils/logger";
import {
  type CounterRow,
  matchesQuota,
  maximumCounter,
  maxOverlappingQuotas,
  quotaCounterKey,
  type QuotaBudget,
  type QuotaMetric,
  type QuotaOutcome,
  quotaWindow,
  readQuotaRules,
} from "./operation-quota";

export interface QuotaRun {
  id: number;
  connector_key: string | null;
  connection_id: number | null;
  action_key: string | null;
  automation_id: number | null;
  run_metadata: Record<string, unknown> | null;
}
export interface QuotaRefusal {
  reason: "quota_exhausted";
  retry_at: string;
}

function receiptForRun(runId: number, metadata: Record<string, unknown> | null | undefined) {
  const receipt = metadata?.operation_quota_receipt as
    | (Partial<QuotaRefusal> & { run_id?: number })
    | undefined;
  return receipt?.run_id === runId ? receipt : undefined;
}

export function quotaRefusal(
  runId: number,
  metadata: Record<string, unknown> | null | undefined,
): QuotaRefusal | undefined {
  const r = receiptForRun(runId, metadata);
  if (
    metadata?.error_code === "RATE_LIMITED" &&
    r?.reason === "quota_exhausted" &&
    typeof r.retry_at === "string"
  )
    return { reason: "quota_exhausted", retry_at: r.retry_at };
  return undefined;
}

/** Only the public refusal fields leave the server. */
export async function readQuotaRefusal(org: string, id: number) {
  const [row] =
    await getDb()`SELECT run_metadata FROM runs WHERE organization_id=${org} AND id=${id} AND status='cancelled'`;
  return quotaRefusal(id, row?.run_metadata);
}
export function newDraftMetadata(metadata: Record<string, unknown> | null) {
  if (!metadata || !("operation_quota_receipt" in metadata)) return metadata;
  const clean = { ...metadata };
  delete clean.operation_quota_receipt;
  if (clean.error_code === "RATE_LIMITED") delete clean.error_code;
  return clean;
}

/** Expression for updating the locked runs row, including during a worker claim. */
export function withEmptyQuotaReceipt(sql: DbClient) {
  return sql`coalesce(run_metadata,'{}') || jsonb_build_object('operation_quota_receipt',jsonb_build_object('run_id',id,'decisions','[]'::jsonb))`;
}

type Delta = { key: string; start: string; end: string; increment: number };
async function recordQuotaCard(sql: DbClient, org: string, run: QuotaRun, refusal: QuotaRefusal | undefined) {
  const id = Number(run.id);
  const status = refusal ? "cancelled" : "running";
  const label = refusal ? "Blocked by limit" : "Over limit";
  const content = refusal
    ? "Call limit reached. Try again after " + refusal.retry_at + "."
    : "This call continued above a soft usage limit.";
  const metadata = { quota: { outcome: refusal ? "refused" : "over", ...refusal } };
  const card = await supersedeActionEvent(
    id,
    org,
    status,
    (op) => op + " — " + label,
    content,
    metadata,
    null,
    sql,
  );
  if (card !== undefined) return;
  await insertEvent(
    {
      organizationId: org,
      entityIds: [],
      runId: id,
      semanticType: "operation",
      interactionType: "approval",
      interactionStatus: approvalCardInteractionStatus(status, metadata),
      connectorKey: run.connector_key,
      connectionId: run.connection_id,
      automationId: run.automation_id == null ? null : Number(run.automation_id),
      title: (run.action_key ?? "Call") + " — " + label,
      content,
      originId: "run_" + id + "_usage_limit",
      metadata: { ...metadata, run_id: id, status, action_key: run.action_key },
    },
    { sql },
  );
}

/**
 * Called only after permission on the locked run. The caller owns the claim
 * transaction. A matching limit this version cannot read returns its refusal
 * message for the caller to settle the run as blocked.
 */
export async function admitOperationQuota(
  sql: DbClient,
  org: string,
  run: QuotaRun,
  deferEmpty?: () => void,
  span?: Span | null,
): Promise<boolean | { unreadable: string }> {
  const id = Number(run.id);
  const receipt = receiptForRun(id, run.run_metadata);
  if (receipt) return receipt.reason !== "quota_exhausted";
  if (!run.connector_key || !run.action_key || run.connection_id == null)
    throw new Error("Incomplete operation quota subject");
  const conn = Number(run.connection_id);
  const qualified = qualifiedOperationKey(run.connector_key, run.action_key);
  const { rules, invalid } = await readQuotaRules(sql, org, qualified);
  // A limit this version cannot read still guards the targets it names.
  const unreadable = invalid.filter((rule) => matchesQuota(rule, qualified, conn));
  if (unreadable.length)
    return {
      unreadable:
        "Usage limit " +
        unreadable.map((r) => r.budget_id).join(", ") +
        " cannot be read, so this operation is blocked. A workspace admin must fix or delete the limit.",
    };
  const matches = rules.filter((rule) => matchesQuota(rule, qualified, conn));
  span?.setAttribute("lobu.quota.match_count", matches.length);
  if (matches.length > maxOverlappingQuotas)
    logger.warn({ runId: id, count: matches.length }, "[operation-quota] More than four matching limits");
  if (!matches.length) {
    if (deferEmpty) deferEmpty();
    else
      await sql`UPDATE runs SET run_metadata=${withEmptyQuotaReceipt(sql)} WHERE id=${id} AND organization_id=${org}`;
    return true;
  }
  return chargeOperationBudgets(sql, org, run, conn, matches, span);
}

/** Applies the selected budgets together, in the same transaction as the claim. */
async function chargeOperationBudgets(
  sql: DbClient,
  org: string,
  run: QuotaRun,
  connectionId: number,
  budgets: readonly QuotaBudget[],
  span?: Span | null,
): Promise<boolean> {
  const id = Number(run.id);
  const [{ previous }] =
    await sql`SELECT current_setting('lock_timeout') AS previous, set_config('lock_timeout','250ms',true)`;
  const key = (budget: QuotaBudget, metric: QuotaMetric) => quotaCounterKey(org, budget, connectionId, metric);
  // ON CONFLICT locks its target before evaluating WHERE. This takes every
  // primary lock in order without rewriting an exhausted used row on refusal.
  // Those locks survive the next SELECT, including races with expiry cleanup.
  const keys = budgets.map((budget) => key(budget, "used"));
  const waitStarted = performance.now();
  await sql`INSERT INTO rate_limits AS r (key,count,window_started_at,expires_at)
    SELECT k,0,'epoch','epoch' FROM unnest(${pgTextArray(keys)}::text[]) k ORDER BY k COLLATE "C"
    ON CONFLICT (key) DO UPDATE SET key=EXCLUDED.key WHERE false`;
  span?.setAttribute("lobu.quota.primary_lock_ms", performance.now() - waitStarted);
  const locked = await sql<CounterRow & { observed_at: Date }>
    `WITH observed AS MATERIALIZED (SELECT clock_timestamp() AS observed_at)
     SELECT r.key,r.count,r.window_started_at,r.expires_at,observed.observed_at
     FROM rate_limits r CROSS JOIN observed WHERE r.key=ANY(${pgTextArray(keys)}::text[])`;
  const byKey = new Map(locked.map((row) => [row.key, row]));
  const clock = new Date(locked[0]!.observed_at);
  const buckets = budgets.map((rule) => {
    const used = byKey.get(key(rule, "used"))!;
    const active = new Date(used.expires_at) > clock;
    const period = active
      ? {
          start: new Date(used.window_started_at).toISOString(),
          end: new Date(used.expires_at).toISOString(),
        }
      : quotaWindow(rule.window, clock);
    return { rule, period, full: active && used.count >= rule.max_calls };
  });
  const vetoes = buckets.filter((b) => b.full && b.rule.on_exceed === "deny");
  const retryAt = vetoes.reduce((max, b) => Math.max(max, Date.parse(b.period.end)), 0);
  const refusal: QuotaRefusal | undefined = vetoes.length
    ? { reason: "quota_exhausted", retry_at: new Date(retryAt).toISOString() }
    : undefined;
  const decisions: { budget_id: string; outcome: QuotaOutcome }[] = [];
  const history: typeof decisions = [];
  const deltas: Delta[] = [];
  for (const { rule, period, full } of refusal ? vetoes : buckets) {
    const outcome = refusal ? "refused" : full ? "over" : "admitted";
    decisions.push({ budget_id: rule.budget_id, outcome });
    if (rule.keep_call_history) history.push({ budget_id: rule.budget_id, outcome });
    if (!refusal) deltas.push({ key: key(rule, "used"), ...period, increment: 1 });
    if (outcome !== "admitted") deltas.push({ key: key(rule, outcome), ...period, increment: 1 });
  }
  const metadata = {
    operation_quota_receipt: { run_id: id, decided_at: clock.toISOString(), decisions, ...refusal },
    ...(refusal ? { error_code: "RATE_LIMITED" } : {}),
  };
  // All primary locks precede secondary locks. Sorting every secondary key
  // across all budgets keeps overlapping transactions in the same order.
  await sql`WITH charged AS (
    INSERT INTO rate_limits AS r (key,count,window_started_at,expires_at,updated_at)
    SELECT d.key,d.increment,d.start,d."end",${clock} FROM jsonb_to_recordset(${sql.json(deltas)}::jsonb)
      AS d(key text, increment int, start timestamptz, "end" timestamptz) ORDER BY d.key COLLATE "C"
    ON CONFLICT (key) DO UPDATE SET count=CASE WHEN r.window_started_at=excluded.window_started_at AND r.expires_at=excluded.expires_at
      THEN LEAST(r.count::bigint+excluded.count,${maximumCounter}::bigint)::int ELSE excluded.count END,
      window_started_at=excluded.window_started_at,expires_at=excluded.expires_at,updated_at=excluded.updated_at
    ), recorded AS (
      INSERT INTO operation_quota_decisions(organization_id,budget_id,run_id,outcome,decided_at)
      SELECT ${org},d.budget_id,${id},d.outcome,${clock} FROM jsonb_to_recordset(${sql.json(history)}::jsonb)
      AS d(budget_id uuid,outcome text)
    )
    UPDATE runs SET run_metadata=coalesce(run_metadata,'{}') || ${sql.json(metadata)}::jsonb
    ${refusal ? sql`,status='cancelled',completed_at=clock_timestamp(),error_message='Blocked by usage limit'` : sql``}
    WHERE organization_id=${org} AND id=${id}`;
  await sql`SELECT set_config('lock_timeout',${previous},true)`;
  if (refusal || decisions.some((d) => d.outcome === "over")) await recordQuotaCard(sql, org, run, refusal);
  return !refusal;
}
