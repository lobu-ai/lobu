import { decrypt, encrypt } from "@lobu/core";
import type { Context } from "hono";
import { POLICY_WRITE_SCOPE } from "../auth/oauth/scopes";
import { compileRunConnectionVisibility } from "../authz/connection-visibility";
import { quotaBudgetId, readQuotaRules } from "../authz/operation-quota";
import { loadQuotaUsage } from "../authz/operation-quota-usage";
import { usageLimit } from "../policies/usage-limit";
import { type DbClient, getDb } from "../db/client";
import { requireHumanWorkspaceAdmin } from "./permission-policy-write";

export async function quotaSnapshot(sql: DbClient, org: string) {
  const { rules, invalid, revision } = await readQuotaRules(sql, org);
  // Without a connection, only an entry's shared counter exists.
  const pooled = rules.filter((r) => usageLimit({ connection_id: null }, r) !== null);
  const usage = await loadQuotaUsage(
    sql,
    org,
    pooled.map((rule) => ({ rule, connectionId: null })),
  );
  return {
    rules,
    revision,
    usage: Object.fromEntries(pooled.map((r) => [r.budget_id, usage(r, null)])),
    // A stored limit this version cannot read. It stays until a replacement names it in delete_invalid.
    ...(invalid.length ? { invalid: invalid.map(({ budget_id, error, config_key }) => ({ budget_id, error, ...(config_key ? { config_key } : {}) })) } : {}),
  };
}
export function quotaCollectionAccess(c: Context) {
  const denied = requireHumanWorkspaceAdmin(c, { acceptScopedToken: POLICY_WRITE_SCOPE });
  if (denied) return denied;
  if (Object.keys(c.req.queries()).some((k) => k !== "hook"))
    return c.json({ error: "invalid_request", message: "Usage limits apply to the workspace." }, 400);
  return undefined;
}
export async function readQuotaCollection(c: Context) {
  const denied = quotaCollectionAccess(c);
  if (denied) return denied;
  return c.json(await quotaSnapshot(getDb(), c.get("organizationId")!));
}

export async function readQuotaCalls(c: Context) {
  const denied = requireHumanWorkspaceAdmin(c, { acceptScopedToken: POLICY_WRITE_SCOPE });
  if (denied) return denied;
  const org = c.get("organizationId")!;
  const principal = c.get("user")!.id;
  const budget = c.req.param("budgetId");
  const missing = () => c.json({ error: "not_found" }, 404);
  if (!quotaBudgetId.safeParse(budget).success) return missing();
  const input = c.req.query("limit") ?? "25";
  if (
    Object.keys(c.req.queries()).some((k) => k !== "cursor" && k !== "limit") ||
    !/^[1-9][0-9]{0,2}$/.test(input) ||
    +input > 100
  )
    return c.json({ error: "invalid_request", message: "Use limit 1–100 and an optional cursor." }, 400);
  const sql = getDb();
  const binding = JSON.stringify(["operation-quota-calls:v1", org, budget, principal]);
  let before: string | null = null;
  const cursor = c.req.query("cursor");
  if (cursor !== undefined) {
    try {
      if (cursor.length > 2048) throw new Error();
      const [scope, id] = JSON.parse(decrypt(cursor));
      if (
        scope !== binding ||
        typeof id !== "string" ||
        !/^[1-9][0-9]{0,18}$/.test(id) ||
        BigInt(id) > 9223372036854775807n
      )
        throw new Error();
      before = id;
    } catch {
      return c.json({ error: "invalid_request", message: "Invalid usage-limit cursor." }, 400);
    }
  }
  const visible = sql.unsafe(compileRunConnectionVisibility({ organizationId: org, principal }, "r"));
  // Bounded reference scan. Page boundaries are encrypted and can cross private calls.
  const batch = Math.max(50, +input * 4);
  const refs = await sql`WITH page AS MATERIALIZED (
    SELECT d.id,d.run_id,d.decided_at,d.outcome FROM operation_quota_decisions d
    WHERE d.organization_id=${org} AND d.budget_id=${budget} AND d.decided_at>now()-interval '30 days'
    ${before ? sql`AND d.id<${before}::bigint` : sql``} ORDER BY d.id DESC LIMIT ${batch + 1})
    SELECT page.id::text AS cursor_id, page.decided_at, page.outcome, r.id AS visible_run_id FROM page
    LEFT JOIN runs r ON r.id=page.run_id AND r.organization_id=${org} ${visible}
    ORDER BY page.id DESC`;
  const [known] =
    await sql`SELECT 1 FROM write_approval_policies WHERE organization_id=${org} AND hook='operation_quota' AND condition#>>'{0,budget_id}'=${budget!}
    UNION ALL SELECT 1 FROM current_event_records WHERE organization_id=${org} AND semantic_type='change'
      AND metadata->>'category'='config' AND metadata->>'resource_kind'='guardrail' AND metadata->>'resource_id'=${budget} LIMIT 1`;
  if (!known && !refs.some((r) => r.visible_run_id != null)) return missing();
  const calls = [];
  let scanned = 0;
  while (scanned < Math.min(batch, refs.length) && calls.length < +input) {
    const ref = refs[scanned++]!;
    if (ref.visible_run_id != null)
      calls.push({ run_id: Number(ref.visible_run_id), outcome: ref.outcome, decided_at: ref.decided_at });
  }
  return c.json({
    calls,
    next_cursor:
      scanned < refs.length ? encrypt(JSON.stringify([binding, refs[scanned - 1]!.cursor_id])) : null,
  });
}
