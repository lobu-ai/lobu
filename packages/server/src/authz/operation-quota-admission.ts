import type { Span } from "@lobu/core";
import type { DbClient } from "../db/client";
import { getDb, pgTextArray } from "../db/client";
import { qualifiedOperationKey } from "../tools/admin/manage_operations/handlers/shared";
import { approvalCardInteractionStatus, supersedeActionEvent } from "../tools/admin/approval-events";
import { insertEvent } from "../utils/insert-event";
import logger from "../utils/logger";
import { type CustomPolicyResult, PolicyEvaluationNeeded, policyEvaluationHash, runCustomPolicy } from "../policies/custom";
import type { PolicyCall, PolicyLimit } from "../policies/policy";
import { usageLimit } from "../policies/usage-limit";
import { readPolicyConversation, storedPolicyConversation } from "./policy-conversation";
import { storedPolicyPerson } from "./policy-person";
import {
  type CounterRow,
  type CustomQuotaRule,
  isCustomQuota,
  limitCounterKey,
  limitMemberKey,
  matchesQuota,
  maximumCounter,
  maxOverlappingQuotas,
  type QuotaMetric,
  type QuotaEntry,
  type QuotaOutcome,
  type QuotaRule,
  quotaWindow,
  readQuotaRules,
  unreadableLimitText,
} from "./operation-quota";

export interface QuotaRun {
  id: number;
  connector_key: string | null;
  connection_id: number | null;
  action_key: string | null;
  automation_id: number | null;
  action_input: Record<string, unknown> | null;
  policy_principal_kind: string | null;
  policy_principal_id: string | null;
  run_metadata: Record<string, unknown> | null;
}
export interface QuotaRefusal {
  reason: "quota_exhausted";
  retry_at: string;
  /** The limit(s) that refused the call and set `retry_at`, as named in the refusal text. */
  limit?: string;
}

/**
 * A matching limit settles the run as blocked. `quota` is set when a custom
 * file failed: the card metadata naming the limit and each file's error, in
 * the shape a Log failure's card uses.
 */
export interface QuotaBlock {
  refused: string;
  quota?: { limit: string; errors: PolicyFailure[] };
}

function receiptForRun(runId: number, metadata: Record<string, unknown> | null | undefined) {
  const receipt = metadata?.operation_quota_receipt as
    | { reason?: QuotaRefusal["reason"] | "policy_error" | "no_person"; retry_at?: string; run_id?: number; limit?: unknown }
    | undefined;
  return receipt?.run_id === runId ? receipt : undefined;
}

/** Only custom-policy evaluation writes this: each matched entry's result, keyed by budget_id. */
const POLICY_EVALUATIONS_METADATA_KEY = "policy_evaluations";
type StoredEvaluation = CustomPolicyResult & { hash: string; evaluated_at: string };
type PolicyFailure = { budget_id: string; error: string };

/**
 * The facts a policy sees, all read from the stored run and, for its
 * conversation, from `conversations` as of this read.
 */
export async function runPolicyCall(sql: DbClient, org: string, run: QuotaRun): Promise<PolicyCall> {
  return {
    connector: run.connector_key!,
    operation: run.action_key!,
    connection_id: Number(run.connection_id),
    input: run.action_input ?? {},
    caller: { kind: run.policy_principal_kind, id: run.policy_principal_id },
    person: storedPolicyPerson(run.run_metadata),
    conversation: await readPolicyConversation(sql, org, storedPolicyConversation(run.run_metadata)),
    now: new Date(),
  };
}

const RUN_POLICY_COLUMNS = (sql: DbClient) =>
  sql`id, connector_key, connection_id, action_key, automation_id, action_input, policy_principal_kind, policy_principal_id, run_metadata`;

/**
 * Evaluate the custom usage limits matching a run and store each result on the
 * run with the hash of its inputs. Runs outside any transaction: the claim only
 * checks that a stored result is still fresh. Throws `PolicyRuntimeUnavailable`
 * when the isolate cannot run.
 */
export async function evaluateRunQuotaPolicies(org: string, runId: number): Promise<void> {
  const sql = getDb();
  const [run] = await sql<QuotaRun>`SELECT ${RUN_POLICY_COLUMNS(sql)} FROM runs WHERE id=${runId} AND organization_id=${org}`;
  if (!run?.connector_key || !run.action_key || run.connection_id == null) return;
  const call = await runPolicyCall(sql, org, run);
  const qualified = qualifiedOperationKey(run.connector_key, run.action_key);
  const stored = (run.run_metadata?.[POLICY_EVALUATIONS_METADATA_KEY] ?? {}) as Record<string, StoredEvaluation>;
  const results: Record<string, StoredEvaluation> = {};
  for (const entry of (await readQuotaRules(sql, org, qualified)).rules) {
    if (!isCustomQuota(entry) || !matchesQuota(entry, qualified, call.connection_id)) continue;
    const hash = policyEvaluationHash(entry, call);
    if (stored[entry.budget_id]?.hash === hash) continue;
    results[entry.budget_id] = { hash, evaluated_at: call.now.toISOString(), ...(await runCustomPolicy(entry, call)) };
  }
  if (!Object.keys(results).length) return;
  await sql`UPDATE runs SET run_metadata=coalesce(run_metadata,'{}') || jsonb_build_object(${POLICY_EVALUATIONS_METADATA_KEY}::text,
    coalesce(run_metadata->${POLICY_EVALUATIONS_METADATA_KEY}::text,'{}'::jsonb) || ${sql.json(results)}::jsonb)
    WHERE id=${runId} AND organization_id=${org}`;
}

const entryName = (entry: Pick<QuotaRule, "budget_id" | "config_key">) => `"${entry.config_key ?? entry.budget_id}"`;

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
    return { reason: "quota_exhausted", retry_at: r.retry_at, ...(typeof r.limit === "string" ? { limit: r.limit } : {}) };
  return undefined;
}

/** The one text every surface shows for a usage-limit refusal. */
export function quotaRefusalMessage(refusal: QuotaRefusal): string {
  const which = refusal.limit ? `usage limit ${refusal.limit}` : "a usage limit";
  return `Blocked by ${which} until ${refusal.retry_at}. Retry after retry_at with a new idempotency_key: the same key replays this refusal.`;
}

/** A window as a refusal names it. */
function windowText(window: QuotaRule["window"]): string {
  if (window.kind === "calendar") return `per ${window.unit}`;
  return window.kind === "gap" ? `with ${window.seconds}s between calls` : `per ${window.seconds}s`;
}

/**
 * How a refusal names a limit: its key in lobu.config, a custom file's
 * description, or else its actions and cap.
 */
function limitName(entry: QuotaEntry, max: number, window: QuotaRule["window"], description?: string | null): string {
  if (entry.config_key) return `"${entry.config_key}"`;
  if (description) return `"${description}"`;
  return `"${entry.targets.map((target) => target.operation_key).join(" + ")}: ${max} ${max === 1 ? "call" : "calls"} ${windowText(window)}"`;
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
/** One matched entry's counter for this call, with the entry's own Block/Log and history choice and its name. */
type ChargedLimit = Pick<QuotaRule, "budget_id" | "on_exceed" | "keep_call_history"> & PolicyLimit & { name: string };
/** A Log entry kept per person that this call, having no person, is over without a counter. */
type UnattributedLimit = Pick<QuotaRule, "budget_id" | "keep_call_history">;
type Decision = { budget_id: string; outcome: QuotaOutcome };

/** The sentence a card and refusal add for each custom file that failed. */
const failureText = (errors: readonly (PolicyFailure & { name: string })[]) =>
  errors.map(({ name, error }) => ` Usage limit ${name} could not be evaluated: ${error}${".!?".includes(error.slice(-1)) ? "" : "."}`).join("");

/**
 * The run's card for a usage-limit outcome: refused, over a Log limit, or
 * admitted while a Log custom file failed. Its `quota` metadata names each
 * failed file's error, so Activity shows it.
 */
async function recordQuotaCard(sql: DbClient, org: string, run: QuotaRun, refusal: QuotaRefusal | undefined,
  over: boolean, errors: readonly (PolicyFailure & { name: string })[] = []) {
  const id = Number(run.id);
  const status = refusal ? "cancelled" : "running";
  const label = refusal ? "Blocked by limit" : over ? "Over limit" : "Usage limit failed";
  const content = (refusal
    ? (refusal.limit ? `Usage limit ${refusal.limit}` : "Call limit") + " reached. Try again after " + refusal.retry_at + "."
    : over ? "This call continued above a soft usage limit." : "This call continued: its usage limit is set to Log.")
    + failureText(errors);
  const metadata = { quota: { outcome: refusal ? "refused" : over ? "over" : "admitted", ...refusal,
    ...(errors.length ? { errors: errors.map(({ budget_id, error }) => ({ budget_id, error })) } : {}) } };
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
 * transaction. Each entry whose targets match asks its policy for at most one
 * counter; the counters are then charged together. A matching limit this
 * version cannot read returns its refusal message for the caller to settle the
 * run as blocked.
 */
export async function admitOperationQuota(
  sql: DbClient,
  org: string,
  run: QuotaRun,
  deferEmpty?: () => void,
  span?: Span | null,
): Promise<boolean | QuotaBlock> {
  const id = Number(run.id);
  const receipt = receiptForRun(id, run.run_metadata);
  if (receipt) return receipt.reason === undefined;
  if (!run.connector_key || !run.action_key || run.connection_id == null)
    throw new Error("Incomplete operation quota subject");
  // The claim already holds the conversation's row (lock order: run,
  // conversation, counters), so this read is what the claim records against.
  const call = await runPolicyCall(sql, org, run);
  const qualified = qualifiedOperationKey(run.connector_key, run.action_key);
  const { rules, invalid } = await readQuotaRules(sql, org, qualified);
  // A limit this version cannot read still guards the targets it names.
  const unreadable = invalid.filter((rule) => matchesQuota(rule, qualified, call.connection_id));
  if (unreadable.length) return { refused: unreadableLimitText(unreadable.map(entryName)) };
  const matches = rules.filter((rule) => matchesQuota(rule, qualified, call.connection_id));
  span?.setAttribute("lobu.quota.match_count", matches.length);
  if (matches.length > maxOverlappingQuotas)
    logger.warn({ runId: id, count: matches.length }, "[operation-quota] More than four matching limits");
  const stored = (run.run_metadata?.[POLICY_EVALUATIONS_METADATA_KEY] ?? {}) as Record<string, StoredEvaluation>;
  const limits: ChargedLimit[] = [];
  const failures: (PolicyFailure & { entry: CustomQuotaRule; fatal: boolean })[] = [];
  // A limit kept per person cannot count a call with no verified person.
  const unattributed: QuotaRule[] = [];
  for (const entry of matches) {
    if (!isCustomQuota(entry)) {
      if (entry.per === "person" && call.person === null) {
        unattributed.push(entry);
        continue;
      }
      const limit = usageLimit(call, entry);
      if (limit)
        limits.push({ budget_id: entry.budget_id, on_exceed: entry.on_exceed, keep_call_history: entry.keep_call_history, ...limit,
          name: limitName(entry, limit.max, limit.window) });
      continue;
    }
    // Custom files never run under the claim's locks; a stale result sends the claim back.
    const evaluation = stored[entry.budget_id];
    if (evaluation?.hash !== policyEvaluationHash(entry, call)) throw new PolicyEvaluationNeeded(org, id);
    if ("error" in evaluation)
      failures.push({ budget_id: entry.budget_id, error: evaluation.error, entry, fatal: evaluation.fatal === true });
    else if (evaluation.limit && evaluation.limit.once !== null) {
      const { key, max, window, once } = evaluation.limit;
      limits.push({ budget_id: entry.budget_id, on_exceed: entry.on_exceed, keep_call_history: entry.keep_call_history === true,
        key: `k:${key}`, max, window, ...(once === undefined ? {} : { once }), name: limitName(entry, max, window, evaluation.description) });
    }
  }
  span?.setAttribute("lobu.quota.policy_error_count", failures.length);
  const errors = failures.map(({ budget_id, error }) => ({ budget_id, error }));
  for (const failure of failures)
    logger.warn({ runId: id, budgetId: failure.budget_id, onExceed: failure.entry.on_exceed, error: failure.error },
      "[operation-quota] Custom usage limit failed");
  // A failing Block entry refuses the call; a failing Log entry only records the
  // error, unless the entry itself is unusable, which fails closed like an unreadable limit.
  const blocking = failures.find((failure) => failure.fatal || failure.entry.on_exceed === "deny");
  if (blocking) {
    const decision: Decision = { budget_id: blocking.budget_id, outcome: "refused" };
    const receipt = { run_id: id, decided_at: call.now.toISOString(), reason: "policy_error", decisions: [decision], errors };
    // Kept in the entry's call history like any refusal; the history reads the error off the receipt.
    await sql`WITH recorded AS (
      INSERT INTO operation_quota_decisions(organization_id,budget_id,run_id,outcome,decided_at)
      SELECT ${org},d.budget_id,${id},d.outcome,${call.now} FROM jsonb_to_recordset(${sql.json(blocking.entry.keep_call_history ? [decision] : [])}::jsonb)
      AS d(budget_id uuid,outcome text)
    )
    UPDATE runs SET run_metadata=coalesce(run_metadata,'{}') || ${sql.json({ operation_quota_receipt: receipt })}::jsonb
      WHERE id=${id} AND organization_id=${org}`;
    return {
      refused: `Usage limit ${entryName(blocking.entry)} failed (${blocking.error}), so this operation is blocked. A workspace admin must fix its policy file or set it to Log.`,
      quota: { limit: entryName(blocking.entry), errors },
    };
  }
  // Retrying cannot add a person, so a Block limit kept per person refuses the call outright.
  // Every matching per-person entry records its own decision: refused under Block, over under Log.
  if (unattributed.some((entry) => entry.on_exceed === "deny")) {
    const decisions = unattributed.map((entry) => ({
      budget_id: entry.budget_id,
      outcome: entry.on_exceed === "deny" ? "refused" : "over",
    }));
    const history = unattributed.flatMap((entry, i) => (entry.keep_call_history ? [decisions[i]!] : []));
    const receipt = { run_id: id, decided_at: call.now.toISOString(), reason: "no_person", decisions,
      ...(errors.length ? { errors } : {}) };
    await sql`WITH recorded AS (
      INSERT INTO operation_quota_decisions(organization_id,budget_id,run_id,outcome,decided_at)
      SELECT ${org},d.budget_id,${id},d.outcome,${call.now} FROM jsonb_to_recordset(${sql.json(history)}::jsonb)
      AS d(budget_id uuid,outcome text)
    )
    UPDATE runs SET run_metadata=coalesce(run_metadata,'{}') || ${sql.json({ operation_quota_receipt: receipt })}::jsonb
      WHERE id=${id} AND organization_id=${org}`;
    const names = unattributed.filter((entry) => entry.on_exceed === "deny").map(entryName);
    return {
      refused: `${names.length > 1 ? "Usage limits" : "Usage limit"} ${names.join(", ")} ${names.length > 1 ? "count" : "counts"} each person, and this call has no verified person, so it is blocked.`,
    };
  }
  // A Log file that failed counted nothing, so the call is admitted by it; its
  // receipt, card and call history all carry the error.
  const failed = failures.map((failure) => ({ budget_id: failure.budget_id, error: failure.error,
    name: entryName(failure.entry), keep: failure.entry.keep_call_history === true }));
  if (!limits.length && !unattributed.length) {
    if (failed.length) {
      const decisions: Decision[] = failed.map(({ budget_id }) => ({ budget_id, outcome: "admitted" }));
      const history = decisions.filter((_, i) => failed[i]!.keep);
      await sql`WITH recorded AS (
        INSERT INTO operation_quota_decisions(organization_id,budget_id,run_id,outcome,decided_at)
        SELECT ${org},d.budget_id,${id},d.outcome,${call.now} FROM jsonb_to_recordset(${sql.json(history)}::jsonb)
        AS d(budget_id uuid,outcome text)
      )
      UPDATE runs SET run_metadata=coalesce(run_metadata,'{}') || ${sql.json({ operation_quota_receipt: { run_id: id, decided_at: call.now.toISOString(), decisions, errors } })}::jsonb
        WHERE id=${id} AND organization_id=${org}`;
      await recordQuotaCard(sql, org, run, undefined, false, failed);
    } else if (deferEmpty) deferEmpty();
    else
      await sql`UPDATE runs SET run_metadata=${withEmptyQuotaReceipt(sql)} WHERE id=${id} AND organization_id=${org}`;
    return true;
  }
  return chargeOperationBudgets(sql, org, run, limits, unattributed, failed, span);
}

/** Applies the selected counters together, in the same transaction as the claim. */
async function chargeOperationBudgets(
  sql: DbClient,
  org: string,
  run: QuotaRun,
  budgets: readonly ChargedLimit[],
  unattributed: readonly UnattributedLimit[],
  failed: readonly (PolicyFailure & { name: string; keep: boolean })[],
  span?: Span | null,
): Promise<boolean> {
  const errors = failed.map(({ budget_id, error }) => ({ budget_id, error }));
  const id = Number(run.id);
  const [{ previous }] =
    await sql`SELECT current_setting('lock_timeout') AS previous, set_config('lock_timeout','250ms',true)`;
  const key = (budget: ChargedLimit, metric: QuotaMetric) => limitCounterKey(org, budget.budget_id, budget.key, metric);
  const member = (budget: ChargedLimit) =>
    budget.once === undefined ? null : limitMemberKey(org, budget.budget_id, budget.key, budget.once);
  // ON CONFLICT locks its target before evaluating WHERE. This takes every
  // primary lock in order without rewriting an exhausted used row on refusal.
  // Those locks survive the next SELECT, including races with expiry cleanup.
  const keys = budgets.map((budget) => key(budget, "used"));
  // A distinct value's row belongs to one counter, so its locked `used` row
  // already serializes every reader and writer of it: it is read here, after
  // the primary locks, and never locked first.
  const members = budgets.flatMap((budget) => member(budget) ?? []);
  const waitStarted = performance.now();
  if (keys.length)
    await sql`INSERT INTO rate_limits AS r (key,count,window_started_at,expires_at)
    SELECT k,0,'epoch','epoch' FROM unnest(${pgTextArray(keys)}::text[]) k ORDER BY k COLLATE "C"
    ON CONFLICT (key) DO UPDATE SET key=EXCLUDED.key WHERE false`;
  span?.setAttribute("lobu.quota.primary_lock_ms", performance.now() - waitStarted);
  const locked = await sql<Partial<CounterRow> & { observed_at: Date }>
    `WITH observed AS MATERIALIZED (SELECT clock_timestamp() AS observed_at)
     SELECT r.key,r.count,r.window_started_at,r.expires_at,observed.observed_at
     FROM observed LEFT JOIN rate_limits r ON r.key=ANY(${pgTextArray([...keys, ...members])}::text[])`;
  const byKey = new Map(locked.flatMap((row) => (row.key ? [[row.key, row as CounterRow]] : [])));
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
    // A value this counter has already seen in its window costs nothing.
    const seenRow = member(rule) === null ? undefined : byKey.get(member(rule)!);
    const seen = !!seenRow && active &&
      +new Date(seenRow.window_started_at) === Date.parse(period.start) &&
      +new Date(seenRow.expires_at) === Date.parse(period.end);
    return { rule, period, seen, full: !seen && active && used.count >= rule.max };
  });
  const vetoes = buckets.filter((b) => b.full && b.rule.on_exceed === "deny");
  const retryAt = vetoes.reduce((max, b) => Math.max(max, Date.parse(b.period.end)), 0);
  // Name the limit(s) whose window sets retry_at: with several overlapping, the caller learns which.
  const refusal: QuotaRefusal | undefined = vetoes.length
    ? { reason: "quota_exhausted", retry_at: new Date(retryAt).toISOString(),
        limit: [...new Set(vetoes.filter((b) => Date.parse(b.period.end) === retryAt).map((b) => b.rule.name))].join(", ") }
    : undefined;
  const decisions: Decision[] = [];
  const history: Decision[] = [];
  const deltas: Delta[] = [];
  for (const { rule, period, seen, full } of refusal ? vetoes : buckets) {
    const outcome = refusal ? "refused" : full ? "over" : "admitted";
    decisions.push({ budget_id: rule.budget_id, outcome });
    if (rule.keep_call_history) history.push({ budget_id: rule.budget_id, outcome });
    // A gap is measured from the latest call that ran, admitted or over a Log
    // limit, so every executed call opens a new one.
    const charged = !refusal && rule.window.kind === "gap" ? quotaWindow(rule.window, clock) : period;
    if (!refusal && !seen) deltas.push({ key: key(rule, "used"), ...charged, increment: 1 });
    if (!refusal && member(rule) !== null) deltas.push({ key: member(rule)!, ...charged, increment: 1 });
    if (outcome !== "admitted") deltas.push({ key: key(rule, outcome), ...charged, increment: 1 });
  }
  // A call with no person is over a Log limit kept per person, with no counter to charge.
  // A Log file that failed charged nothing: the call is admitted by it.
  if (!refusal) {
    for (const rule of unattributed) {
      decisions.push({ budget_id: rule.budget_id, outcome: "over" });
      if (rule.keep_call_history) history.push({ budget_id: rule.budget_id, outcome: "over" });
    }
    for (const failure of failed) {
      decisions.push({ budget_id: failure.budget_id, outcome: "admitted" });
      if (failure.keep) history.push({ budget_id: failure.budget_id, outcome: "admitted" });
    }
  }
  const metadata = {
    operation_quota_receipt: { run_id: id, decided_at: clock.toISOString(), decisions, ...(errors.length ? { errors } : {}), ...refusal },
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
    ${refusal ? sql`,status='cancelled',completed_at=clock_timestamp(),error_message=${quotaRefusalMessage(refusal)}` : sql``}
    WHERE organization_id=${org} AND id=${id}`;
  await sql`SELECT set_config('lock_timeout',${previous},true)`;
  const over = decisions.some((d) => d.outcome === "over");
  if (refusal || over || failed.length) await recordQuotaCard(sql, org, run, refusal, over, failed);
  return !refusal;
}
