import { createHash, randomUUID } from "node:crypto";
import type { Context } from "hono";
import { z } from "zod";
import { compileConnectionRowVisibility } from "../authz/connection-visibility";
import {
  customQuotaConfig,
  isCustomQuota,
  keyedBudgetId,
  matchesQuota,
  quotaBudgetId,
  maxOverlappingQuotas,
  quotaConfig,
  quotaMode,
  type QuotaEntry,
  type QuotaRule,
  readQuotaRules,
  usageLimitProblem,
} from "../authz/operation-quota";
import {
  configKeyHeldElsewhere,
  configKeyTaken,
  managedInCode,
  parseConfigKey,
  touchedConfigKey,
  writesConfigKeys,
} from "../authz/policy-config-key";
import { getDb } from "../db/client";
import {
  describeCustomPolicy,
  MAX_POLICY_CONFIG_BYTES,
  MAX_POLICY_SOURCE_BYTES,
  PolicyRuntimeUnavailable,
  PolicySourceError,
  policyConfigProblem,
} from "../policies/custom";
import { emit } from "../events/emitter";
import { listOperations } from "../operations/connector-operations";
import { qualifiedOperationKey } from "../tools/admin/manage_operations/handlers/shared";
import { insertConfigChangeEventInTransaction } from "../utils/insert-event";
import { quotaCollectionAccess, quotaSnapshot } from "./operation-quota";
import { policyDryRun, policyWriteTransaction } from "./policy-dry-run";

const configKey = z.string().optional().transform((key, ctx) => {
  if (key === undefined) return undefined;
  try {
    return parseConfigKey(key, "config_key");
  } catch (err) {
    ctx.addIssue({ code: "custom", message: (err as Error).message });
    return z.NEVER;
  }
});
const usageLimitInput = quotaConfig
  .partial({ budget_id: true, per: true, keep_call_history: true })
  .extend({ on_exceed: quotaMode.optional(), config_key: configKey });
const customInput = customQuotaConfig
  .partial({ budget_id: true, config: true })
  .extend({ on_exceed: quotaMode.optional(), config_key: configKey, keep_call_history: z.boolean().optional() });
/** A rule with `policy: "custom"` is a custom policy file; one without is a usage limit. */
const ruleInput = z.custom<z.input<typeof usageLimitInput> | z.input<typeof customInput>>().transform((rule, ctx) => {
  const kind = typeof rule === "object" && rule !== null && "policy" in rule ? customInput : usageLimitInput;
  const parsed = kind.safeParse(rule);
  if (parsed.success) return parsed.data;
  for (const issue of parsed.error.issues) ctx.addIssue({ ...issue, code: "custom" });
  return z.NEVER;
});
type RuleInput = z.infer<typeof usageLimitInput> | z.infer<typeof customInput>;
const put = z
  .object({
    revision: z.string().regex(/^[0-9a-f]{64}$/),
    rules: z.array(ruleInput).max(64),
    // Unreadable limits stay, failing closed, until named here.
    delete_invalid: z.array(quotaBudgetId).max(64).optional(),
  })
  .strict();
type Target = QuotaRule["targets"][number];
const targetKey = (target: Target) => JSON.stringify([target.operation_key, target.connection_id ?? null]);

function resolveRules(org: string, inputs: RuleInput[], existing: QuotaEntry[]) {
  const old = new Map(existing.map((r) => [r.budget_id, r]));
  const seen = new Set<string>();
  const scopes = new Map<string, Set<number | undefined>>();
  const rules = inputs.map((input): QuotaEntry => {
    // A declared limit's id follows from its key, so re-applying it keeps its counters.
    const keyedId = input.config_key === undefined ? undefined : keyedBudgetId(org, input.config_key);
    if (keyedId && input.budget_id && input.budget_id !== keyedId)
      throw Error(`budget_id does not belong to config_key "${input.config_key}".`);
    const id = keyedId ?? input.budget_id;
    const saved = id ? old.get(id) : undefined;
    if (saved?.config_key !== undefined && input.config_key !== saved.config_key)
      throw Error("Keep config_key to update a limit declared in lobu.config.");
    if (id && ((!saved && !keyedId) || seen.has(id)))
      throw Error(keyedId ? `Duplicate config_key "${input.config_key}".` : "Unknown or duplicate budget ID.");
    const custom = "policy" in input;
    if (saved && !keyedId && isCustomQuota(saved) !== custom) throw Error("Create a new limit to change its kind.");
    if (saved && !keyedId && !custom && !isCustomQuota(saved) && input.per !== undefined && input.per !== saved.per)
      throw Error("Create a new limit to change how calls are grouped.");
    const targets = [...input.targets].sort((a, b) => targetKey(a).localeCompare(targetKey(b)));
    const named = new Map<string, Set<number | undefined>>();
    for (const { operation_key, connection_id } of targets) {
      const ids = named.get(operation_key) ?? new Set();
      if (ids.has(connection_id) || ids.has(undefined) || (connection_id === undefined && ids.size))
        throw Error("Duplicate or overlapping targets in the same limit.");
      ids.add(connection_id);
      named.set(operation_key, ids);
      const all = scopes.get(operation_key) ?? new Set();
      all.add(connection_id);
      scopes.set(operation_key, all);
    }
    const budget_id = keyedId ?? saved?.budget_id ?? randomUUID();
    seen.add(budget_id);
    const on_exceed = input.on_exceed ?? saved?.on_exceed ?? "deny";
    const keyed = input.config_key === undefined ? {} : { config_key: input.config_key };
    if (custom) {
      const keep = input.keep_call_history ?? (saved && isCustomQuota(saved) ? saved.keep_call_history === true : false);
      return {
        ...customQuotaConfig.parse({ budget_id, policy: "custom", targets, source: input.source, config: input.config ?? {},
          ...(keep ? { keep_call_history: true } : {}) }),
        on_exceed,
        ...keyed,
      };
    }
    const previous = saved && !isCustomQuota(saved) ? saved : undefined;
    const rule = quotaConfig.parse({
      budget_id,
      targets,
      window: input.window,
      max_calls: input.max_calls,
      per: input.per ?? previous?.per ?? "pooled",
      keep_call_history: input.keep_call_history ?? previous?.keep_call_history ?? false,
      ...(input.count_by ? { count_by: input.count_by } : {}),
    });
    const problem = usageLimitProblem(rule);
    if (problem) throw Error(problem);
    return { ...rule, on_exceed, ...keyed };
  });
  return { rules, scopes };
}

/**
 * A custom entry's file must fit, compile, export a policy, and accept its
 * config. Returns the first problem, with the compiler's message.
 */
async function customPolicyProblem(rule: QuotaEntry, index: number): Promise<string | null> {
  if (!isCustomQuota(rule)) return null;
  // A new entry's budget_id is minted for this request, so name it by its place (and key).
  const name = entryLabel(rule, index);
  if (Buffer.byteLength(rule.source, "utf8") > MAX_POLICY_SOURCE_BYTES)
    return `${name}: source is larger than ${MAX_POLICY_SOURCE_BYTES / 1024} KB.`;
  if (Buffer.byteLength(JSON.stringify(rule.config), "utf8") > MAX_POLICY_CONFIG_BYTES)
    return `${name}: config is larger than ${MAX_POLICY_CONFIG_BYTES / 1024} KB.`;
  let configSchema: Record<string, unknown> | null;
  try {
    ({ configSchema } = await describeCustomPolicy(rule.source));
  } catch (err) {
    if (err instanceof PolicySourceError) return `${name}: ${err.message}`;
    throw err;
  }
  const problem = configSchema && policyConfigProblem(configSchema, rule.config);
  return problem ? `${name}: ${problem}` : null;
}

async function validateTargets(org: string, editor: string, rules: QuotaEntry[], existing: QuotaEntry[]) {
  const sql = getDb();
  const visible = compileConnectionRowVisibility({ organizationId: org, principal: editor }, "c");
  const old = new Map(existing.map((r) => [r.budget_id, new Set(r.targets.map(targetKey))]));
  const groups = new Map<string, { connector: string; connectionId?: number; targets: Set<string> }>();
  for (const rule of rules)
    for (const t of rule.targets) {
      if (old.get(rule.budget_id)?.has(targetKey(t))) continue;
      const connector = t.operation_key.split("::")[0]!;
      const key = JSON.stringify([connector, t.connection_id ?? null]);
      const group = groups.get(key) ?? {
        connector,
        connectionId: t.connection_id,
        targets: new Set<string>(),
      };
      group.targets.add(t.operation_key);
      groups.set(key, group);
    }
  for (const group of groups.values()) {
    if (group.connectionId !== undefined) {
      const rows =
        await sql`SELECT c.id FROM connections c JOIN connector_definitions d ON d.organization_id=c.organization_id AND d.key=c.connector_key
        WHERE c.organization_id=${org} AND c.id=${group.connectionId} AND c.connector_key=${group.connector} AND c.deleted_at IS NULL
        AND d.status='active' ${sql.unsafe(visible)} LIMIT 1`;
      if (!rows.length) return "Action or connection unavailable.";
    }
    const catalog = await listOperations({
      organizationId: org,
      discoveryUserId: editor,
      connectorKey: group.connector,
      connectionId: group.connectionId,
      includeInputSchema: false,
      includeOutputSchema: false,
      limit: Number.MAX_SAFE_INTEGER,
    });
    const available = new Set(
      catalog.operations.map((op) => qualifiedOperationKey(op.connector_key, op.operation_key)),
    );
    if ([...group.targets].some((t) => !available.has(t))) return "Action or connection unavailable.";
  }
  return null;
}

/** How a write error names an entry: its place in the request, and its config key when it has one. */
function entryLabel(rule: QuotaEntry, index: number) {
  return `rules[${index}]${rule.config_key ? ` ("${rule.config_key}")` : ""}`;
}

function auditState(rule: QuotaEntry | undefined, revision: string) {
  if (!rule) return null;
  // A configuration change is workspace-visible; never disclose names or IDs of private targets,
  // nor a custom file's source or config. Its hash still shows that the file changed.
  if (isCustomQuota(rule)) {
    const { targets, source, config, ...entry } = rule;
    const source_sha256 = createHash("sha256").update(source).digest("hex");
    return { ...entry, source_sha256, target_count: targets.length, revision };
  }
  const { targets, ...config } = rule;
  return { ...config, target_count: targets.length, revision };
}
export async function replaceQuotaCollection(c: Context) {
  const denied = quotaCollectionAccess(c);
  if (denied) return denied;
  const dryRun = policyDryRun(c);
  if (dryRun instanceof Response) return dryRun;
  const org = c.get("organizationId")!;
  const editor = c.get("user")!.id;
  const invalid = (message: string) => c.json({ error: "invalid_request", message }, 400);
  const conflict = () =>
    c.json({ error: "policy_conflict", message: "Policies changed. Reload and review your draft." }, 409);
  let body: z.infer<typeof put>;
  try {
    body = put.parse(await c.req.json());
  } catch (err) {
    return invalid((err as Error).message);
  }
  const sql = getDb();
  const { rules: existing, invalid: unreadable, revision } = await readQuotaRules(sql, org);
  if (body.revision !== revision) return conflict();
  const deleteInvalid = new Set(body.delete_invalid);
  if (
    deleteInvalid.size !== (body.delete_invalid?.length ?? 0) ||
    [...deleteInvalid].some((id) => !unreadable.some((r) => r.budget_id === id))
  )
    return invalid("delete_invalid may only name each unreadable limit once.");
  let desired: ReturnType<typeof resolveRules>;
  try {
    desired = resolveRules(org, body.rules, existing);
  } catch (err) {
    return invalid((err as Error).message);
  }
  if (desired.rules.some((rule) => deleteInvalid.has(rule.budget_id)))
    return invalid("A limit cannot be replaced and named in delete_invalid in the same request.");
  // Limits declared in lobu.config change only through lobu apply.
  if (!writesConfigKeys(c)) {
    const keyed = (rules: QuotaEntry[]) =>
      new Map(rules.flatMap((rule) => (rule.config_key ? [[rule.config_key, JSON.stringify(rule)] as const] : [])));
    const touched =
      touchedConfigKey(keyed(existing), keyed(desired.rules)) ??
      unreadable.find((rule) => rule.config_key && deleteInvalid.has(rule.budget_id))?.config_key ??
      null;
    if (touched !== null) return managedInCode(c, touched);
  }
  try {
    for (const [index, rule] of desired.rules.entries()) {
      const problem = await customPolicyProblem(rule, index);
      if (problem) return invalid(problem);
    }
  } catch (err) {
    if (!(err instanceof PolicyRuntimeUnavailable)) throw err;
    return c.json({ error: "policy_runtime_unavailable", message: "Policy files cannot be checked right now. Try again." }, 503);
  }
  const problem = await validateTargets(org, editor, desired.rules, existing);
  if (problem) return invalid(problem);
  for (const [operation, connections] of desired.scopes)
    for (const connectionId of connections) {
      const matched = desired.rules.filter((r) => matchesQuota(r, operation, connectionId));
      if (matched.length <= maxOverlappingQuotas) continue;
      if (connectionId !== undefined) {
        const visible = compileConnectionRowVisibility({ organizationId: org, principal: editor }, "c");
        if (
          !(
            await sql`SELECT c.id FROM connections c WHERE c.organization_id=${org} AND c.id=${connectionId} AND c.deleted_at IS NULL ${sql.unsafe(visible)}`
          ).length
        )
          return invalid("More than four limits overlap on an unavailable connection.");
      }
      return invalid(
        "More than four limits match " +
          operation +
          " on " +
          (connectionId === undefined ? "all connections" : "connection " + connectionId) +
          ": " +
          matched.map((r) => entryLabel(r, desired.rules.indexOf(r))).join(", "),
      );
    }
  const result = await policyWriteTransaction(c, org, dryRun, async (tx) => {
    const { rules: before, revision: current } = await readQuotaRules(tx, org);
    if (body.revision !== current) return conflict();
    const taken = await configKeyHeldElsewhere(
      tx,
      org,
      desired.rules.flatMap((rule) => rule.config_key ?? []),
      (row) => row.hook === "operation_quota",
    );
    if (taken !== null) return configKeyTaken(c, taken);
    const old = new Map(before.map((rule) => [rule.budget_id, rule]));
    const next = new Map(desired.rules.map((rule) => [rule.budget_id, rule]));
    const changes = [] as { previous?: QuotaEntry; current?: QuotaEntry }[];
    for (const [id, current] of next) {
      const previous = old.get(id);
      if (JSON.stringify(previous) === JSON.stringify(current)) continue;
      const { on_exceed, config_key, ...config } = current;
      const [row] =
        await tx`INSERT INTO write_approval_policies(organization_id,resource_class,kind,hook,condition,config_key)
        VALUES(${org},'connector_action','guardrail','operation_quota',${tx.json([config])}::jsonb,${config_key ?? null})
        ON CONFLICT (organization_id,scope_key) DO UPDATE SET condition=excluded.condition,updated_at=now() RETURNING id`;
      await tx`INSERT INTO write_policy_action_effects(policy_id,action,effect) VALUES(${row.id},'execute',${on_exceed})
        ON CONFLICT(policy_id,action) DO UPDATE SET effect=excluded.effect`;
      changes.push({ previous, current });
    }
    for (const [id, previous] of old)
      if (!next.has(id)) {
        await tx`DELETE FROM write_approval_policies WHERE organization_id=${org} AND hook='operation_quota' AND condition#>>'{0,budget_id}'=${id}`;
        changes.push({ previous });
      }
    // The revision covers stored rows, so these are still the unreadable ones named.
    for (const budget_id of deleteInvalid) {
      await tx`DELETE FROM write_approval_policies WHERE organization_id=${org} AND hook='operation_quota' AND condition#>>'{0,budget_id}'=${budget_id}`;
      await insertConfigChangeEventInTransaction(
        {
          organizationId: org,
          resourceKind: "guardrail",
          resourceId: budget_id,
          createdBy: editor,
          op: "deleted",
          summary: "Usage limit deleted",
          action: "operation_quota",
          before: { invalid: true, revision: body.revision },
          state: null,
        },
        tx,
      );
    }
    const saved = await quotaSnapshot(tx, org);
    for (const { current, previous } of changes) {
      const op = current ? (previous ? "updated" : "created") : "deleted";
      await insertConfigChangeEventInTransaction(
        {
          organizationId: org,
          resourceKind: "guardrail",
          resourceId: (current ?? previous)!.budget_id,
          createdBy: editor,
          op,
          summary: "Usage limit " + op,
          action: "operation_quota",
          before: auditState(previous, body.revision),
          state: auditState(current, saved.revision),
        },
        tx,
      );
    }
    return c.json(saved);
  });
  if (result.status === 200 && !dryRun) emit(org, { keys: ["write-permissions", "agent-permissions"] });
  return result;
}
