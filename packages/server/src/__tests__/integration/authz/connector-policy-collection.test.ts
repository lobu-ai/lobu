import { keyedBudgetId, limitCounterKey, quotaCounterKey } from "../../../authz/operation-quota";
// lobu apply's own policy client: proves what it sends is what these routes store and return.
import { ApplyClient } from "../../../../../cli/src/commands/_lib/apply/client";
import { applyPolicies, diffPolicies, fetchRemotePolicies, mapPolicies, resolvePolicyConnections } from "../../../../../cli/src/commands/_lib/apply/policies";
import { resolvePolicySources } from "../../../../../cli/src/commands/_lib/apply/desired-state";
import { serve } from "@hono/node-server";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileInputSchema } from "@lobu/connector-sdk";
import { __resetEncryptionKeyCacheForTests, generateWorkerToken, MCP_PROTOCOL_VERSION, mintGatewayMcpToken } from "@lobu/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getOperationForConnection } from "../../../operations/connector-operations";
import { operationOutcomeFollowupKey } from "../../../operations/operation-outcome-followup";
import { ADMISSION_RETRY_METADATA_KEY, type AdmissionRetryTaskPayload, OPERATION_ADMISSION_RETRY_TASK } from "../../../scheduled/task-definitions";
import { runOperationAdmissionRetryTask } from "../../../tools/admin/manage_operations/handlers/approvals";
import { pollWorkerJob } from "../../../worker-api/poll";
import { Hono } from "hono";
import { applyRunConnectorPolicyAtClaim, resolveRunConnectorPolicy } from "../../../authz/operation-run-policy";
import type { PolicyClassifyLookup, PolicyClassifyResult } from "../../../authz/policy-classify";
import { predictClassifier, resetPredictClassifierForTests } from "../../../gateway/inference/predict-classifier";
import { ArtifactStore } from "../../../gateway/files/artifact-store";
import { ingestInputFiles } from "../../../gateway/files/input-files";
import * as gateway from "../../../lobu/gateway";
import { flushPendingGuardrailAudits } from "../../../gateway/guardrails/audit";
import { evaluatePreToolGuardrails } from "../../../gateway/guardrails/pre-tool";
import { hasOutputGuardrails, runOutputGuardrailScan } from "../../../gateway/guardrails/output-scan";
import { createInferenceProvider } from "../../../lobu/stores/provider-secrets";
import * as dbClient from "../../../db/client";
import { app, type Env } from "../../../index";
import { initWorkspaceProvider } from "../../../workspace";
import { listEntityApprovalPolicies, resolveActingPrincipal, resolveConnectorPolicy, resolveWriteEffect, upsertEntityApprovalPolicy } from "../../../authz/entity-policy";
import { mcpRequest, mcpToolsCall, postForm } from "../../setup/test-helpers";
import { TestApiClient } from "../../setup/test-mcp-client";
import { cleanupTestDatabase, getTestDb } from "../../setup/test-db";
import { addUserToOrganization, createTestAccessToken, createTestAgent, createTestConnection, createTestConnectorDefinition, createTestEntity, createTestOAuthClient, createTestOrganization, createTestPAT, createTestSession, createTestUser } from "../../setup/test-fixtures";

const env = { ENVIRONMENT: "test", DATABASE_URL: process.env.DATABASE_URL, BETTER_AUTH_SECRET: "test-auth-secret-for-testing-only", RATE_LIMIT_ENABLED: "false" } as Env;
let org: Awaited<ReturnType<typeof createTestOrganization>>;
let owner: Awaited<ReturnType<typeof createTestUser>>;
let cookie: string;
let server: Server;
let baseUrl: string;
const path = () => `/api/${org.slug}/write-permissions/connector-actions`;
function request(method: string, route: string, body?: unknown, token?: string) {
  return fetch(`${baseUrl}${route}`, {
    method,
    headers: { "Content-Type": "application/json", Origin: baseUrl, ...(token ? { Authorization: `Bearer ${token}` } : { Cookie: cookie }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
// Rule ids are stored identity; scope assertions compare the rest.
const withoutIds = (rules: Array<Record<string, unknown>>) => rules.map(({ id: _id, ...rule }) => rule);
async function snapshot(token?: string, query = "") {
  const response = await request("GET", path() + query, undefined, token);
  expect(response.status).toBe(200);
  return response.json();
}
beforeAll(async () => {
  await initWorkspaceProvider();
  await new Promise<void>(resolve => {
    server = serve({ fetch: request => app.fetch(request, env), port: 0, hostname: "127.0.0.1" }, address => {
      baseUrl = `http://127.0.0.1:${address.port}`;
      resolve();
    }) as Server;
  });
});
afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  await cleanupTestDatabase();
});
beforeEach(async () => {
  org = await createTestOrganization();
  owner = await createTestUser();
  await addUserToOrganization(owner.id, org.id, "owner");
  cookie = (await createTestSession(owner.id)).cookieHeader;
});

describe("connector policy collection", () => {
  it("saves an opt-in quota without resetting its stable identity or ordinary permissions", async () => {
    const ordinaryBefore = await snapshot();
    const connectorKey = "quota-example";
    await createTestConnectorDefinition({ key: connectorKey, name: "Quota fixture", organization_id: org.id });
    await getTestDb()`UPDATE connector_definitions SET actions_schema = '{"lookup":{"name":"Lookup","kind":"read"}}'::jsonb WHERE organization_id = ${org.id} AND key = ${connectorKey}`;
    await createTestConnection({ organization_id: org.id, connector_key: connectorKey, createDefaultFeed: false });
    const route = path() + "?hook=operation_quota";
    const before = await request("GET", route);
    expect(before.status).toBe(200);
    const { revision } = await before.json();
    const rule = { max_calls: 2, targets: [{ operation_key: connectorKey + "::lookup" }], window: { kind: "fixed", seconds: 900 } };
    const create = await request("PUT", route, { revision, rules: [rule] });
    expect(create.status).toBe(200);
    const saved = await create.json();
    expect(saved.rules[0]).toMatchObject({ ...rule, per: "pooled", on_exceed: "deny", keep_call_history: false });
    const id = saved.rules[0].budget_id;
    expect(saved.usage[id]).toMatchObject({ used: 0, remaining: 2, refused: 0, over: 0 });
    const [original] = await getTestDb()`SELECT id FROM write_approval_policies WHERE organization_id=${org.id} AND scope_key=${"operation_quota:"+id}`;
    const usedKey = quotaCounterKey(org.id, saved.rules[0], null, "used");
    await getTestDb()`INSERT INTO rate_limits(key,count,window_started_at,expires_at) VALUES(${usedKey},1,now(),now()+interval '15 minutes')`;
    const change = await request("PUT", route, { revision: saved.revision, rules: [{ ...rule, budget_id: id, max_calls: 1, keep_call_history: true }] });
    expect(change.status).toBe(200);
    const edited = await change.json();
    expect(edited.rules).toEqual([{ ...saved.rules[0], max_calls: 1, keep_call_history: true }]);
    expect(edited.usage[id]).toMatchObject({ used: 1, remaining: 0 });
    expect((await request("PUT", route, { revision, rules: [] })).status).toBe(409);
    expect(await snapshot()).toEqual(ordinaryBefore);
    const [stored]=await getTestDb()`SELECT id,scope_key FROM write_approval_policies WHERE organization_id=${org.id} AND hook='operation_quota'`;
    expect(stored).toEqual({ id: original.id, scope_key: "operation_quota:"+id });
    const [audit]=await getTestDb()`SELECT count(*)::int AS n FROM events WHERE organization_id=${org.id} AND metadata->>'resource_kind'='guardrail' AND metadata->>'resource_id'=${id} AND created_by=${owner.id}`;
    expect(audit.n).toBe(2);
    const routeWithId=await (await request("GET",route)).json();
    const repeated=await request("PUT",route,{revision:routeWithId.revision,rules:routeWithId.rules});
    expect((await repeated.json()).revision).toBe(routeWithId.revision);
    expect((await request("PUT",route,{revision:routeWithId.revision,rules:[{...rule,budget_id:id,per:"connection"}]})).status).toBe(400);
    const five=await request("PUT",route,{revision:routeWithId.revision,rules:Array(5).fill(rule)});
    expect(five.status).toBe(400);
    expect((await five.json()).message).toContain(connectorKey+"::lookup");
    expect((await request("GET",route+"&principal_kind=agent")).status).toBe(400);
    // Each person, each different value, and a minimum gap; a gap allows one call and counts every call.
    const options=[
      {...rule,per:"person",count_by:{field:"/customer/id"}},
      {targets:[{operation_key:connectorKey+"::lookup"}],max_calls:1,window:{kind:"gap",seconds:20}},
    ];
    const withOptions=await request("PUT",route,{revision:routeWithId.revision,rules:options});
    expect(withOptions.status).toBe(200);
    const optioned=await withOptions.json();
    const [perPerson,gap]=options.map(o=>optioned.rules.find((r:{window:{kind:string}})=>r.window.kind===o.window.kind));
    expect(perPerson).toMatchObject(options[0]);
    expect(gap).toMatchObject({...options[1],per:"pooled"});
    expect(Object.keys(optioned.usage)).toEqual([gap.budget_id]);
    for (const [bad,message] of [
      [{...options[1],max_calls:2},"max_calls must be 1"],
      [{...options[1],count_by:{field:"/customer/id"}},"cannot count different values"],
      [{...options[1],window:{kind:"gap",seconds:86401}},"window"],
      [{...rule,count_by:{field:"customer"}},"JSON pointer"],
    ] as const) {
      const refused=await request("PUT",route,{revision:optioned.revision,rules:[bad]});
      expect(refused.status,JSON.stringify(bad)).toBe(400);
      expect((await refused.json()).message).toContain(message);
    }
    const removed=await request("PUT",route,{revision:optioned.revision,rules:[]});
    expect((await removed.json()).rules).toEqual([]);
    expect((await request("GET",path()+"/"+id+"/calls")).status).toBe(200);
  });

  it("shows a manager the whole per-person limit when there is no person, and keeps a personless refusal in call history",async()=>{
    const sql=getTestDb();
    const connectorKey="person-quota-fixture";
    await createTestConnectorDefinition({ key: connectorKey, name: "Person quota fixture", organization_id: org.id });
    await sql`UPDATE connector_definitions SET actions_schema = '{"lookup":{"name":"Lookup","kind":"read"}}'::jsonb WHERE organization_id = ${org.id} AND key = ${connectorKey}`;
    const connection=await createTestConnection({ organization_id: org.id, connector_key: connectorKey, createDefaultFeed: false });
    const route=path()+"?hook=operation_quota";
    const { revision }=await (await request("GET",route)).json();
    const limit={targets:[{operation_key:connectorKey+"::lookup"}],per:"person",max_calls:3,window:{kind:"fixed",seconds:3600},
      count_by:{field:"/customer_id"},keep_call_history:true};
    // A second per-person Block limit on the same action, without call history.
    const plain={...limit,max_calls:10,count_by:undefined,keep_call_history:false};
    const saved=await (await request("PUT",route,{revision,rules:[limit,plain]})).json();
    const budget_id=saved.rules.find((r:{keep_call_history:boolean})=>r.keep_call_history).budget_id;
    const other=saved.rules.find((r:{keep_call_history:boolean})=>!r.keep_call_history).budget_id;
    // An Automation whose creator is no longer a member has no person to count against.
    const former=await createTestUser();
    await sql`INSERT INTO automations (id, automation_group_id, organization_id, created_by, name, slug)
      VALUES (7301, 7301, ${org.id}, ${former.id}, 'Personless fixture', 'personless-fixture')`;
    const explain=async(query:string)=>(await (await request("GET",`/api/${org.slug}/write-permissions/explain?connection_id=${connection.id}&operation_key=lookup${query}`)).json()).limits;
    const config={budget_id,per:"person",window:limit.window,max_calls:3,on_exceed:"deny",count_by:limit.count_by};
    const otherConfig={budget_id:other,per:"person",window:limit.window,max_calls:10,on_exceed:"deny"};
    expect(await explain("&automation_id=7301")).toEqual(expect.arrayContaining([{...config,no_person:true},{...otherConfig,no_person:true}]));
    // The admin asking is a person, so they see their own counter.
    expect(await explain("")).toEqual(expect.arrayContaining([expect.objectContaining({...config,used:0,remaining:3})]));
    // A personless call refused by the Block limit is kept in its call history.
    const [run]=await sql<{id:number}>`INSERT INTO runs (organization_id, run_type, connection_id, connector_key, connector_version,
      action_key, action_input, status, approval_status, policy_principal_kind, policy_principal_id, automation_id)
      VALUES (${org.id}, 'action', ${connection.id}, ${connectorKey}, '1.0.0', 'lookup', ${sql.json({customer_id:"c1"})}, 'pending', 'approved',
        'automation', 'automation:7301', 7301) RETURNING id`;
    expect(await sql.begin(tx=>applyRunConnectorPolicyAtClaim({organizationId:org.id,runId:Number(run.id),sql:tx}))).toBe(false);
    const [refused]=await sql`SELECT status,run_metadata FROM runs WHERE id=${run.id}`;
    expect(refused.status).toBe("cancelled");
    // Every matching per-person limit records its decision; only the one keeping history has a row.
    expect(refused.run_metadata.operation_quota_receipt).toMatchObject({reason:"no_person"});
    expect(refused.run_metadata.operation_quota_receipt.decisions).toEqual(expect.arrayContaining([
      {budget_id,outcome:"refused"},{budget_id:other,outcome:"refused"}]));
    expect(refused.run_metadata.operation_quota_receipt.decisions).toHaveLength(2);
    expect(await sql`SELECT budget_id FROM operation_quota_decisions WHERE run_id=${run.id}`).toEqual([{budget_id}]);
    const calls=await (await request("GET",path()+"/"+budget_id+"/calls")).json();
    expect(calls.calls).toEqual([{run_id:Number(run.id),outcome:"refused",decided_at:expect.any(String)}]);
  });
  it("lists each unreadable limit with its own readable targets",async()=>{
    const sql=getTestDb();
    const route=path()+"?hook=operation_quota";
    const unreadable=async(targets:unknown)=>{
      const budget_id=crypto.randomUUID();
      const [row]=await sql`INSERT INTO write_approval_policies(organization_id,resource_class,kind,hook,condition)
        VALUES(${org.id},'connector_action','guardrail','operation_quota',${sql.json([{ budget_id, max_calls: 1, per: "pooled", keep_call_history: false, targets, window: { kind: "rolling", seconds: 60 } }])}) RETURNING id`;
      await sql`INSERT INTO write_policy_action_effects(policy_id,action,effect) VALUES(${row.id},'execute','deny')`;
      return budget_id;
    };
    const mixed=await unreadable([{ operation_key: "quota-a::lookup", connection_id: 7 }, { operation_key: 42 }]);
    const other=await unreadable([{ operation_key: "quota-b::send" }]);
    const none=await unreadable("not a list");
    const listed=await (await request("GET",route)).json();
    const byId=new Map(listed.invalid.map((limit:{budget_id:string})=>[limit.budget_id,limit]));
    expect(byId.get(mixed)).toMatchObject({ targets: [{ operation_key: "quota-a::lookup", connection_id: 7 }] });
    expect(byId.get(other)).toMatchObject({ targets: [{ operation_key: "quota-b::send" }] });
    expect(byId.get(none)).toMatchObject({ targets: [] });
  });
  it("lists an unreadable limit by id instead of failing discovery and the collection, and deletes it only when named",async()=>{
    const sql=getTestDb();
    const connectorKey="quota-unreadable";
    await createTestConnectorDefinition({ key: connectorKey, name: "Quota fixture", organization_id: org.id });
    await sql`UPDATE connector_definitions SET actions_schema = '{"lookup":{"name":"Lookup","kind":"read"}}'::jsonb WHERE organization_id = ${org.id} AND key = ${connectorKey}`;
    const connection=await createTestConnection({ organization_id: org.id, connector_key: connectorKey, createDefaultFeed: false });
    const route=path()+"?hook=operation_quota";
    const rule={ max_calls: 2, targets: [{ operation_key: connectorKey + "::lookup" }], window: { kind: "fixed", seconds: 900 } };
    const created=await (await request("PUT",route,{ revision: (await (await request("GET",route)).json()).revision, rules: [rule] })).json();
    const unreadable=crypto.randomUUID();
    const [row]=await sql`INSERT INTO write_approval_policies(organization_id,resource_class,kind,hook,condition)
      VALUES(${org.id},'connector_action','guardrail','operation_quota',${sql.json([{ ...rule, budget_id: unreadable, per: "pooled", keep_call_history: false, window: { kind: "rolling", seconds: 60 } }])}) RETURNING id`;
    await sql`INSERT INTO write_policy_action_effects(policy_id,action,effect) VALUES(${row.id},'execute','deny')`;
    const listed=await request("GET",route);
    expect(listed.status).toBe(200);
    const current=await listed.json();
    expect(current.rules).toEqual(created.rules);
    expect(current.invalid).toEqual([{ budget_id: unreadable, error: expect.stringContaining("window"), targets: [{ operation_key: connectorKey + "::lookup" }] }]);
    expect(current.revision).not.toBe(created.revision);
    const pat=await createTestPAT(owner.id,org.id,{scope:"mcp:read mcp:write"});
    const agent=await createTestAgent({organizationId:org.id,ownerUserId:owner.id});
    const list=await mcpToolsCall("run_sdk",{script:"export default async (_ctx,client)=>client.operations.listAvailable({connection_id:"+connection.id+"})"},{token:pat.token,agentId:agent.agentId,orgSlug:org.slug});
    expect(list.return_value.operations[0].execution_targets[0].limits).toEqual([{ on_exceed: "deny", exhausted: false, reset_at: expect.any(String) }]);
    // Every call is refused while the limit is unreadable, so discovery shows the action blocked, not ready.
    expect(list.return_value.operations[0].execution_targets[0]).toMatchObject({ status: "blocked", executable: false,
      reason: "A usage limit on this action can't be read; an admin must fix or delete it." });
    expect(list.return_value.operations[0]).toMatchObject({ executable: false });
    // An ordinary save keeps the unreadable limit, and it still blocks its target.
    const toggled=await request("PUT",route,{ revision: current.revision, rules: [{ ...current.rules[0], keep_call_history: true }] });
    expect(toggled.status).toBe(200);
    const kept=await toggled.json();
    expect(kept.invalid).toEqual(current.invalid);
    const execute=await mcpToolsCall("run_sdk",{script:"export default async (_ctx,client)=>client.operations.execute({connection_id:"+connection.id+",operation_key:'lookup',input:{}})"},{token:pat.token,agentId:agent.agentId,orgSlug:org.slug});
    expect(execute.success).toBe(false);
    // The caller sees the stored reason the claim settled the run with, as a policy refusal like the
    // run it settled (cancelled and rejected), never a failed run with generic advice.
    expect(execute.error, JSON.stringify(execute.error)).toMatchObject({ code: "PERMISSION",
      message: `A usage limit on this action can't be read ("${unreadable}"); an admin must fix or delete it.` });
    expect(execute.error.details).not.toHaveProperty("status");
    expect(JSON.stringify(execute.error)).not.toContain("Not permitted in this organization scope");
    const [blockedRun]=await sql`SELECT id,status,approval_status,error_message FROM runs WHERE organization_id=${org.id} AND action_key='lookup' ORDER BY id DESC LIMIT 1`;
    expect(blockedRun).toMatchObject({ status: "cancelled", approval_status: "rejected", error_message: execute.error.message });
    // A replay of the same key answers the same way.
    const replayed=await mcpToolsCall("run_sdk",{script:"export default async (_ctx,client)=>client.operations.execute({connection_id:"+connection.id+",operation_key:'lookup',input:{},idempotency_key:'unreadable-replay'})"},{token:pat.token,agentId:agent.agentId,orgSlug:org.slug});
    expect((await mcpToolsCall("run_sdk",{script:"export default async (_ctx,client)=>client.operations.execute({connection_id:"+connection.id+",operation_key:'lookup',input:{},idempotency_key:'unreadable-replay'})"},{token:pat.token,agentId:agent.agentId,orgSlug:org.slug})).error)
      .toMatchObject({ code: "PERMISSION", message: replayed.error.message });
    // Only an explicit delete_invalid naming a currently unreadable limit removes it.
    for (const id of [crypto.randomUUID(), kept.rules[0].budget_id, unreadable+"x"])
      expect((await request("PUT",route,{ revision: kept.revision, rules: kept.rules, delete_invalid: [id] })).status).toBe(400);
    expect((await request("PUT",route,{ revision: kept.revision, rules: kept.rules, delete_invalid: [unreadable, unreadable] })).status).toBe(400);
    const saved=await request("PUT",route,{ revision: kept.revision, rules: kept.rules, delete_invalid: [unreadable] });
    expect(saved.status).toBe(200);
    const after=await saved.json();
    expect(after.rules).toEqual(kept.rules);
    expect(after).not.toHaveProperty("invalid");
    expect(await sql`SELECT id FROM write_approval_policies WHERE id=${row.id}`).toHaveLength(0);
    const [audit]=await sql`SELECT count(*)::int AS n FROM events WHERE organization_id=${org.id} AND metadata->>'resource_kind'='guardrail' AND metadata->>'resource_id'=${unreadable}`;
    expect(audit.n).toBe(1);
  });

  it("shares one provider call across two connectors and returns the same refusal through the SDK, Activity and replay",async()=>{
    const sql=getTestDb();
    const keys=["quota-provider-one","quota-provider-two"];
    const ids:number[]=[];
    const budget_id=crypto.randomUUID();
    let delivered=0;
    let failProvider=false;
    const fixture=createServer((req,res)=>{
      res.setHeader("Content-Type","application/json");
      if (req.url==="/spec") {
        res.end(JSON.stringify({openapi:"3.0.0",paths:{"/search":{get:{operationId:"search",responses:{"200":{description:"ok"}}}}}}));
      } else if (req.url==="/search") {delivered++;res.statusCode=failProvider?503:200;res.end(JSON.stringify({delivered}));}
      else {res.statusCode=404;res.end();}
    });
    await new Promise<void>(resolve=>fixture.listen(0,"127.0.0.1",resolve));
    const fixtureUrl="http://127.0.0.1:"+(fixture.address() as AddressInfo).port;
    const fetchOutsideFixture=globalThis.fetch;
    const transport=vi.spyOn(globalThis,"fetch").mockImplementation((url,opts)=>{
      if (!String(url).startsWith("https://quota-provider.example.test/")) return fetchOutsideFixture(url,opts);
      return fetchOutsideFixture(fixtureUrl+new URL(String(url)).pathname,{method:opts?.method});
    });
    try {
      for (const key of keys) {
        await createTestConnectorDefinition({key,name:"Quota test provider",organization_id:org.id,auth_schema:{methods:[{type:"none"}]}});
        await sql`UPDATE connector_definitions SET openapi_config=${sql.json({specUrl:"https://quota-provider.example.test/spec",serverUrl:"https://quota-provider.example.test"})} WHERE organization_id=${org.id} AND key=${key}`;
        ids.push((await createTestConnection({organization_id:org.id,connector_key:key,created_by:owner.id,visibility:"private"})).id);
      }
      const config={budget_id,per:"pooled",targets:keys.map(k=>({operation_key:k+"::search"})),max_calls:1,window:{kind:"fixed",seconds:3600},keep_call_history:true};
      const [row]=await sql`INSERT INTO write_approval_policies(organization_id,resource_class,kind,hook,condition)
        VALUES(${org.id},'connector_action','guardrail','operation_quota',${sql.json([config])}) RETURNING id`;
      await sql`INSERT INTO write_policy_action_effects(policy_id,action,effect) VALUES(${row.id},'execute','deny')`;
      const callers=await Promise.all(keys.map(async()=>{
        const pat=await createTestPAT(owner.id,org.id,{scope:"mcp:read mcp:write"});
        const agent=await createTestAgent({organizationId:org.id,ownerUserId:owner.id});
        return {token:pat.token,agentId:agent.agentId,orgSlug:org.slug};
      }));
      const sdk=(expression:string,caller=0)=>mcpToolsCall("run_sdk",{script:"export default async (_ctx,client)=>"+expression},callers[caller]);
      const execute=(index:number)=>sdk("client.operations.execute("+JSON.stringify({connection_id:ids[index],operation_key:"search",input:{},idempotency_key:"quota-search-"+index})+")",index);
      const outcomes=await Promise.all([execute(0),execute(1)]);
      const blocked=outcomes.findIndex(r=>r.success===false);
      expect(outcomes.filter(r=>r.success).map(r=>r.return_value),JSON.stringify(outcomes)).toMatchObject([{status:"completed"}]);
      expect(delivered).toBe(1);
      const failure=outcomes[blocked].error;
      expect(failure).toMatchObject({code:"RATE_LIMITED",details:{error_code:"RATE_LIMITED",reason:"quota_exhausted",run_id:expect.any(Number),retry_at:expect.any(String)}});
      const repeat=await execute(blocked);
      expect(repeat.error).toMatchObject(failure);
      const run=await sdk("client.operations.getRun("+failure.details.run_id+")");
      expect(run.return_value.run).toMatchObject({status:"cancelled",reason:"quota_exhausted",retry_at:failure.details.retry_at,error_code:"RATE_LIMITED"});
      // getRun and execute render one refusal text.
      expect(run.return_value.run.error_message).toBe(failure.message);
      const list=await sdk("client.operations.listAvailable({connection_id:"+ids[blocked]+"})");
      expect(list.return_value.operations[0].execution_targets[0].limits).toEqual([{on_exceed:"deny",exhausted:true,reset_at:failure.details.retry_at}]);
      const calls=await (await request("GET",path()+"/"+budget_id+"/calls")).json();
      expect(calls.calls.map((c:{outcome:string})=>c.outcome).sort()).toEqual(["admitted","refused"]);
      expect((await (await request("GET",path()+"?hook=operation_quota")).json()).usage[budget_id]).toMatchObject({used:1,remaining:0,over:0,refused:1});
      expect(delivered).toBe(1);
      const other=await createTestUser();
      await addUserToOrganization(other.id,org.id,"admin");
      const otherPat=await createTestPAT(other.id,org.id,{scope:"mcp:read mcp:write policies:write"});
      expect((await (await request("GET",path()+"/"+budget_id+"/calls",undefined,otherPat.token)).json()).calls).toEqual([]);
      expect((await request("GET","/api/"+org.slug+"/write-permissions/explain?connection_id="+ids[blocked]+"&operation_key=search",undefined,otherPat.token)).status).not.toBe(200);
      // Pooled totals are a workspace management metric; no private run data crosses that boundary.
      expect((await (await request("GET",path()+"?hook=operation_quota",undefined,otherPat.token)).json()).usage[budget_id].used).toBe(1);
      const page=await (await request("GET",path()+"/"+budget_id+"/calls?limit=1")).json();
      expect(page.calls).toHaveLength(1);
      const nextUrl=path()+"/"+budget_id+"/calls?cursor="+encodeURIComponent(page.next_cursor);
      expect((await (await request("GET",nextUrl)).json()).calls[0].run_id).not.toBe(page.calls[0].run_id);
      expect((await request("GET",nextUrl,undefined,otherPat.token)).status).toBe(400);
      await sql`UPDATE write_policy_action_effects SET effect='log' WHERE policy_id=${row.id}`;
      failProvider=true;
      const failed=await sdk("client.operations.execute("+JSON.stringify({connection_id:ids[0],operation_key:"search",input:{},idempotency_key:"quota-provider-failure"})+")");
      expect(failed.success).toBe(false);
      expect(delivered).toBe(2);
      const [overCard]=await sql`SELECT metadata FROM current_event_records WHERE organization_id=${org.id}
        AND run_id=${failed.error.details.run_id} AND semantic_type='operation'`;
      expect(overCard.metadata).toMatchObject({status:"failed",quota:{outcome:"over"}});
      const totals=(await (await request("GET",path()+"?hook=operation_quota")).json()).usage[budget_id];
      expect(totals).toMatchObject({used:2,over:1,refused:1});
      await sql`UPDATE operation_quota_decisions SET decided_at=now()-interval '31 days' WHERE budget_id=${budget_id}`;
      expect((await (await request("GET",path()+"/"+budget_id+"/calls")).json()).calls).toEqual([]);

      const quotaPath = path() + "?hook=operation_quota";
      const current = await (await request("GET", quotaPath)).json();
      const hard = {
        targets: [{ operation_key: keys[0] + "::search" }],
        max_calls: 1,
        window: { kind: "fixed", seconds: 3600 },
        keep_call_history: true,
      };
      const overlapping = await request("PUT", quotaPath, {
        revision: current.revision,
        rules: [...current.rules, hard, hard],
      });
      expect(overlapping.status).toBe(200);
      const { rules } = await overlapping.json();
      const [short, long] = rules.filter((rule: { on_exceed: string }) => rule.on_exceed === "deny");
      const shortReset = new Date(Date.now() + 600_000).toISOString();
      const longReset = new Date(Date.now() + 1_200_000).toISOString();
      await sql`INSERT INTO rate_limits (key, count, window_started_at, expires_at)
        VALUES (${quotaCounterKey(org.id, short, null, "used")}, 1, now(), ${shortReset}),
               (${quotaCounterKey(org.id, long, null, "used")}, 1, now(), ${longReset})`;
      const tryOverlap = () => sdk("client.operations.execute(" + JSON.stringify({
        connection_id: ids[0], operation_key: "search", input: {}, idempotency_key: "quota-overlap",
      }) + ")");
      const overlap = await tryOverlap();
      expect(overlap.error).toMatchObject({ code: "RATE_LIMITED", details: { retry_at: longReset } });
      // With several limits on the action, the refusal names the one that set retry_at: by its actions and cap.
      expect(overlap.error.message).toContain(`Blocked by usage limit "${keys[0]}::search: 1 call per 3600s" until ${longReset}.`);
      expect((await tryOverlap()).error).toEqual(overlap.error);
      expect(delivered).toBe(2);
      const overlapSnapshot = await (await request("GET", quotaPath)).json();
      for (const { budget_id: veto } of [short, long]) {
        expect(overlapSnapshot.usage[veto]).toMatchObject({ used: 1, refused: 1, over: 0 });
        expect((await (await request("GET", path() + "/" + veto + "/calls")).json()).calls)
          .toMatchObject([{ run_id: overlap.error.details.run_id, outcome: "refused" }]);
      }
      expect(overlapSnapshot.usage[budget_id]).toMatchObject({ used: 2, refused: 1, over: 1 });

      // A counter another claim holds past every lock retry: the gateway-run call did
      // not run, is not a connector issue, and a new idempotency_key runs it.
      failProvider = false;
      const used = quotaCounterKey(org.id, { ...config, on_exceed: "log" } as Parameters<typeof quotaCounterKey>[1], null, "used");
      let releaseCounter!: () => void;
      const counterLocked = new Promise<void>(locked => {
        void sql.begin(async tx => {
          await tx`SELECT key FROM rate_limits WHERE key=${used} FOR UPDATE`;
          locked();
          await new Promise<void>(resolve => { releaseCounter = resolve; });
        });
      });
      await counterLocked;
      const busyCall = (key: string) => sdk("client.operations.execute(" + JSON.stringify({
        connection_id: ids[1], operation_key: "search", input: {}, idempotency_key: key,
      }) + ")", 1);
      let busy;
      try {
        busy = await busyCall("quota-busy");
      } finally {
        releaseCounter();
      }
      expect(busy.error, JSON.stringify(busy)).toMatchObject({ code: "UPSTREAM_TIMEOUT", retryable: true, details: { status: "failed", run_id: expect.any(Number) } });
      expect(busy.error.message).toContain("new idempotency_key");
      expect(busy.error.details).not.toHaveProperty("failure_fingerprint");
      // The advice says it never started, not to wait for an upstream service.
      expect(busy.error.details.next_action).toContain("did not start");
      expect(busy.error.details.next_action).toContain("new idempotency_key");
      expect(busy.error.details.next_action).not.toContain("upstream service");
      expect(delivered).toBe(2);
      const [busyRun] = await sql`SELECT status, approval_status FROM runs WHERE id=${busy.error.details.run_id}`;
      expect(busyRun).toEqual({ status: "failed", approval_status: "auto" });
      // A same-key replay answers as the first call did: no fingerprint for a failure never recorded.
      const busyReplay = await busyCall("quota-busy");
      expect(busyReplay.error).toMatchObject({ code: "UPSTREAM_TIMEOUT", message: busy.error.message });
      expect(busyReplay.error.details).not.toHaveProperty("failure_fingerprint");
      expect(busyReplay.error.details.next_action).toBe(busy.error.details.next_action);
      expect((await busyCall("quota-busy-retry")).return_value).toMatchObject({ status: "completed" });
      expect(delivered).toBe(3);
    } finally {
      transport.mockRestore();
      await new Promise<void>(resolve=>fixture.close(()=>resolve()));
    }
  });

  it("runs a custom policy file: compiled on write, charged only for what it returns, refused on a Block error, never leaked by discovery",async()=>{
    const sql=getTestDb();
    const key="custom-policy-provider";
    let delivered=0;
    const fixture=createServer((req,res)=>{
      res.setHeader("Content-Type","application/json");
      if (req.url==="/spec") res.end(JSON.stringify({openapi:"3.0.0",paths:{"/export":{post:{operationId:"export",responses:{"200":{description:"ok"}}}}}}));
      else if (req.url==="/export") {delivered++;res.end(JSON.stringify({delivered}));}
      else {res.statusCode=404;res.end();}
    });
    await new Promise<void>(resolve=>fixture.listen(0,"127.0.0.1",resolve));
    const fixtureUrl="http://127.0.0.1:"+(fixture.address() as AddressInfo).port;
    const fetchOutsideFixture=globalThis.fetch;
    const transport=vi.spyOn(globalThis,"fetch").mockImplementation((url,opts)=>{
      if (!String(url).startsWith("https://custom-policy.example.test/")) return fetchOutsideFixture(url,opts);
      return fetchOutsideFixture(fixtureUrl+new URL(String(url)).pathname,{method:opts?.method});
    });
    try {
      await createTestConnectorDefinition({key,name:"Custom policy provider",organization_id:org.id,auth_schema:{methods:[{type:"none"}]}});
      await sql`UPDATE connector_definitions SET openapi_config=${sql.json({specUrl:"https://custom-policy.example.test/spec",serverUrl:"https://custom-policy.example.test"})} WHERE organization_id=${org.id} AND key=${key}`;
      const connectionId=(await createTestConnection({organization_id:org.id,connector_key:key,created_by:owner.id})).id;
      const pat=await createTestPAT(owner.id,org.id,{scope:"mcp:read mcp:write"});
      const agent=await createTestAgent({organizationId:org.id,ownerUserId:owner.id});
      const caller={token:pat.token,agentId:agent.agentId,orgSlug:org.slug};
      const sdk=(expression:string)=>mcpToolsCall("run_sdk",{script:"export default async (_ctx,client)=>"+expression},caller);
      const execute=(input:Record<string,unknown>,idempotency_key:string)=>
        sdk("client.operations.execute("+JSON.stringify({connection_id:connectionId,operation_key:"export",input,idempotency_key})+")");
      const route=path()+"?hook=operation_quota";
      const targets=[{operation_key:key+"::export"}];
      const bulkOnly=`// SOURCE-MARKER
export const description = "Count only bulk exports";
export const configSchema = { type: "object", required: ["max"], additionalProperties: false,
  properties: { max: { type: "integer", minimum: 1, maximum: 10000 } } };
export default ({ call, config }) => call.input.mode === "bulk"
  ? { key: "bulk", max: config.max, window: { calendar: "day" } }
  : null;`;
      const put=async(rules:unknown[])=>request("PUT",route,{revision:(await (await request("GET",route)).json()).revision,rules});
      const refusedWith=async(rules:unknown[],message:string)=>{
        const response=await put(rules);
        expect(response.status).toBe(400);
        const text=(await response.json()).message;
        expect(text).toContain(message);
        // A new entry is named by its place in the request, and the server's temp path never shows.
        expect(text).toMatch(/^rules\[0\]: /);
        expect(text).not.toContain(".policy-compile-");
      };
      const entry={policy:"custom",targets,source:bulkOnly,config:{max:1},keep_call_history:true};
      // Compiled on write: a compiler error, a missing default, an oversized source and a config the file rejects are 400s.
      await refusedWith([{...entry,source:"export default ({ call }) => {"}],"policy.ts:1:30: ERROR: Unexpected end of file");
      await refusedWith([{...entry,source:"export const description = 'no default';"}],"must export default a function");
      await refusedWith([{...entry,source:"// "+"x".repeat(16*1024)}],"larger than 16 KB");
      await refusedWith([{...entry,config:{max:0}}],"config max: must be >= 1");
      await refusedWith([{...entry,config:{}}],"missing required field: max");
      // Ajv runs on the server's thread with no deadline, so a config schema may only use a bounded, regex-free subset.
      const withSchema=(schema:unknown)=>({...entry,config:{max:1},source:`export const configSchema = ${JSON.stringify(schema)};\nexport default () => null;`});
      await refusedWith([withSchema({$async:true,type:"object"})],"unsupported schema keyword: $async (async schemas are not supported)");
      await refusedWith([withSchema({type:"object",properties:{max:{type:"integer"},name:{type:"string",pattern:"^(a+)+$"}}})],"unsupported schema keyword: pattern");
      await refusedWith([withSchema({type:"object",properties:{max:{$ref:"#/definitions/max"}}})],"unsupported schema keyword: $ref");
      let deep:Record<string,unknown>={type:"integer"};
      for (let i=0;i<9;i++) deep={type:"object",properties:{max:deep}};
      await refusedWith([withSchema(deep)],"nested deeper than 8 levels");
      const savedResponse=await put([entry]);
      expect(savedResponse.status,await savedResponse.clone().text()).toBe(200);
      const saved=await savedResponse.json();
      const budget_id=saved.rules[0].budget_id;
      // Admins get the source back in the collection, plus the file's description; a session can send it back unchanged.
      expect(saved.rules).toEqual([{...entry,budget_id,on_exceed:"deny"}]);
      expect(saved.descriptions).toEqual({[budget_id]:"Count only bulk exports"});
      expect(saved.usage).toEqual({});
      expect((await request("PUT",route,{revision:saved.revision,rules:saved.rules})).status).toBe(200);

      // Discovery shows a conditional limit and never the source.
      const list=await sdk("client.operations.listAvailable({connection_id:"+connectionId+"})");
      expect(list.return_value.operations[0].execution_targets[0].limits).toEqual([{on_exceed:"deny",conditional:true}]);
      expect(JSON.stringify(list)).not.toContain("SOURCE-MARKER");

      // /explain evaluates the file for a sample input and charges nothing.
      const explain=async(input?:unknown)=>(await request("GET","/api/"+org.slug+"/write-permissions/explain?connection_id="+connectionId
        +"&operation_key=export"+(input===undefined?"":"&input="+encodeURIComponent(JSON.stringify(input))))).json();
      const bulkCounter=limitCounterKey(org.id,budget_id,"k:bulk","used");
      expect((await explain({mode:"bulk"})).limits).toEqual([{budget_id,on_exceed:"deny",conditional:true,
        // A calendar window's reset is in the same ISO format as a live counter's: with milliseconds.
        result:{key:"bulk",max:1,window:{kind:"calendar",unit:"day",timezone:"UTC"}},used:0,remaining:1,refused:0,over:0,reset_at:expect.stringMatching(/T00:00:00\.000Z$/)}]);
      expect((await explain({mode:"single"})).limits).toEqual([{budget_id,on_exceed:"deny",conditional:true,result:null}]);
      expect((await request("GET","/api/"+org.slug+"/write-permissions/explain?connection_id="+connectionId+"&operation_key=export&input=%5B%5D")).status).toBe(400);
      expect(await sql`SELECT key FROM rate_limits WHERE key LIKE ${"%"+budget_id+"%"}`).toEqual([]);

      // A non-bulk call is not counted; a bulk call charges the file's own counter.
      expect((await execute({mode:"single"},"custom-single")).return_value).toMatchObject({status:"completed"});
      expect(await sql`SELECT key FROM rate_limits WHERE key LIKE ${"%"+budget_id+"%"}`).toEqual([]);
      const firstBulk=await execute({mode:"bulk"},"custom-bulk-1");
      expect(firstBulk.return_value,JSON.stringify(firstBulk)).toMatchObject({status:"completed"});
      expect(await sql`SELECT key,count FROM rate_limits WHERE key LIKE ${"%"+budget_id+"%"}`).toEqual([{key:bulkCounter,count:1}]);
      expect(delivered).toBe(2);
      // A replay of the same idempotency key charges nothing more; the next bulk call is refused before the provider.
      expect((await execute({mode:"bulk"},"custom-bulk-1")).return_value).toMatchObject({status:"completed",run_id:firstBulk.return_value.run_id});
      const refused=await execute({mode:"bulk"},"custom-bulk-2");
      expect(refused.error).toMatchObject({code:"RATE_LIMITED",details:{reason:"quota_exhausted",retry_at:expect.any(String)}});
      // The refusal names the file by its description.
      expect(refused.error.message).toContain('Blocked by usage limit "Count only bulk exports" until');
      expect(await sql`SELECT count FROM rate_limits WHERE key=${bulkCounter}`).toEqual([{count:1}]);
      // Custom entries keep call history like built-in limits, and the collection shows the counters their calls produced.
      const history=async()=>(await (await request("GET",path()+"/"+budget_id+"/calls")).json()).calls;
      expect((await history()).map((c:{run_id:number;outcome:string})=>[c.run_id,c.outcome]))
        .toEqual([[refused.error.details.run_id,"refused"],[firstBulk.return_value.run_id,"admitted"]]);
      expect((await (await request("GET",route)).json()).custom_usage)
        .toEqual({[budget_id]:[{key:"bulk",used:1,refused:1,over:0,reset_at:expect.stringMatching(/T00:00:00\.000Z$/)}]});
      expect((await execute({mode:"single"},"custom-single-2")).return_value).toMatchObject({status:"completed"});
      expect(delivered).toBe(3);
      expect((await explain({mode:"bulk"})).limits[0]).toMatchObject({result:{key:"bulk"},used:1,remaining:0,refused:1});

      // A throwing file refuses under Block, naming the entry and the error, and only logs under Log.
      const throwing=`export default ({ call }) => { if (call.input.mode === "explode") throw new Error("no mode"); return null; };`;
      const current=(await (await request("GET",route)).json()).rules[0];
      expect((await put([{...current,source:throwing,config:{}}])).status).toBe(200);
      expect((await explain({mode:"explode"})).limits[0]).toMatchObject({budget_id,error:"ScriptError: no mode"});
      const blocked=await execute({mode:"explode"},"custom-throw-block");
      expect(blocked.success,JSON.stringify(blocked)).toBe(false);
      expect(blocked.error.message).toContain(budget_id);
      expect(blocked.error.message).toContain("ScriptError: no mode");
      const [blockedRun]=await sql`SELECT status,run_metadata FROM runs WHERE id=${blocked.error.details.run_id}`;
      expect(blockedRun.status).toBe("cancelled");
      expect(blockedRun.run_metadata.operation_quota_receipt).toMatchObject({reason:"policy_error",errors:[{budget_id,error:"ScriptError: no mode"}]});
      const [blockedCard]=await sql`SELECT payload_text AS content, metadata FROM current_event_records WHERE run_id=${blocked.error.details.run_id} AND semantic_type='operation'`;
      expect(blockedCard.content).toContain("ScriptError: no mode");
      // The refusal card names the limit and the file's error in the same shape a Log failure uses.
      expect(blockedCard.metadata.quota).toEqual({limit:`"${budget_id}"`,errors:[{budget_id,error:"ScriptError: no mode"}]});
      expect((await history())[0]).toEqual({run_id:blocked.error.details.run_id,outcome:"refused",decided_at:expect.any(String),error:"ScriptError: no mode"});
      expect(delivered).toBe(3);
      expect((await put([{...current,source:throwing,config:{},on_exceed:"log"}])).status).toBe(200);
      const logged=await execute({mode:"explode"},"custom-throw-log");
      expect(logged.return_value,JSON.stringify(logged)).toMatchObject({status:"completed"});
      const [loggedRun]=await sql`SELECT run_metadata FROM runs WHERE id=${logged.return_value.run_id}`;
      // A failing Log file leaves a trace: the receipt, the call history and the Activity card all name its error.
      expect(loggedRun.run_metadata.operation_quota_receipt).toMatchObject({decisions:[{budget_id,outcome:"admitted"}],errors:[{budget_id,error:"ScriptError: no mode"}]});
      expect((await history())[0]).toEqual({run_id:logged.return_value.run_id,outcome:"admitted",decided_at:expect.any(String),error:"ScriptError: no mode"});
      // The card keeps the error through the run's completion.
      const [loggedCard]=await sql`SELECT payload_text AS content, metadata FROM current_event_records WHERE run_id=${logged.return_value.run_id} AND semantic_type='operation'`;
      expect(loggedCard.metadata).toMatchObject({status:"completed",quota:{outcome:"admitted",errors:[{budget_id,error:"ScriptError: no mode"}]}});
      const [failedCard]=await sql`SELECT payload_text AS content FROM events WHERE run_id=${logged.return_value.run_id} AND semantic_type='operation' AND title LIKE '%Usage limit failed'`;
      expect(failedCard.content).toContain(`Usage limit "${budget_id}" could not be evaluated: ScriptError: no mode.`);
      expect(delivered).toBe(4);

      // Only an explicit null leaves a call uncounted: a missing return, a non-JSON value or a malformed limit is the file's error.
      const window='{ seconds: 60 }';
      const shape='return { calendar: "day" | "week" | "month", timezone? } or { seconds }';
      for (const [source,error] of [
        ["export default () => {};","returned nothing"],
        ["export default () => NaN;","result is not a finite number"],
        [`export default () => ({ key: "k", max: Infinity, window: ${window} });`,"result.max is not a finite number"],
        [`export default () => ({ key: "k", max: 1, window: ${window}, extra: () => 1 });`,"result.extra is not a JSON value"],
        [`export default () => ({ key: "k".repeat(129), max: 1, window: ${window} });`,"invalid limit: result.key"],
        [`export default () => ({ key: "k", max: 1.5, window: ${window} });`,"invalid limit: result.max"],
        [`export default () => ({ key: "k", max: 0, window: ${window} });`,"invalid limit: result.max"],
        ['export default () => ({ key: "k", max: 1, window: { kind: "rolling", seconds: 60 } });',"invalid limit: result.window"],
        // A file returns lobu.config's window shape; the server's stored `{ kind, ... }` shape is refused, naming the new one.
        ['export default () => ({ key: "k", max: 1, window: { kind: "calendar", unit: "day", timezone: "UTC" } });',`invalid limit: result.window: ${shape}.`],
        ['export default () => ({ key: "k", max: 1, window: { kind: "fixed", seconds: 60 } });',`invalid limit: result.window: ${shape}.`],
        ['export default () => ({ key: "k", max: 1, window: { kind: "gap", seconds: 20 } });',"a custom policy file cannot return a minimum gap"],
        ['export default () => ({ key: "k", max: 1, window: { calendar: "day", timezone: "Mars/Base" } });',"invalid limit: result.window.timezone: Expected an IANA timezone"],
        ['export default () => ({ key: "k", max: 1, window: { seconds: 30 } });',"invalid limit: result.window.seconds"],
        ['export default () => "bulk";',"invalid limit: result"],
      ]) {
        expect((await put([{...current,source,config:{}}])).status).toBe(200);
        expect((await explain({mode:"single"})).limits[0].error,source).toContain(error);
      }
      // A call charged under an old-shape file is refused under Block, and the refusal says which shape to return.
      expect((await put([{...current,source:'export default () => ({ key: "k", max: 5, window: { kind: "fixed", seconds: 3600 } });',config:{},on_exceed:"deny"}])).status).toBe(200);
      const oldShape=await execute({mode:"single"},"custom-old-window");
      expect(oldShape.success,JSON.stringify(oldShape)).toBe(false);
      expect(oldShape.error.message).toContain(`result.window: ${shape}.`);
      expect(delivered).toBe(4);
      // The same file returning { calendar, timezone } charges its counter in that timezone's day.
      expect((await put([{...current,source:'export default () => ({ key: "k", max: 5, window: { calendar: "day", timezone: "Asia/Tokyo" } });',config:{},on_exceed:"deny"}])).status).toBe(200);
      const tokyo=await execute({mode:"single"},"custom-calendar-window");
      expect(tokyo.return_value,JSON.stringify(tokyo)).toMatchObject({status:"completed"});
      expect(delivered).toBe(5);
      expect((await explain({mode:"single"})).limits[0]).toMatchObject({result:{key:"k",max:5,window:{kind:"calendar",unit:"day",timezone:"Asia/Tokyo"}},
        used:1,remaining:4,reset_at:expect.stringMatching(/T15:00:00\.000Z$/)});
      expect((await put([{...current,source:"export default () => {};",config:{},on_exceed:"deny"}])).status).toBe(200);
      const noReturn=await execute({mode:"single"},"custom-no-return-block");
      expect(noReturn.success,JSON.stringify(noReturn)).toBe(false);
      expect(noReturn.error.message).toContain("returned nothing");
      expect(delivered).toBe(5);
      expect((await put([{...current,source:"export default () => {};",config:{},on_exceed:"log"}])).status).toBe(200);
      expect((await execute({mode:"single"},"custom-no-return-log")).return_value).toMatchObject({status:"completed"});
      expect(delivered).toBe(6);
      expect((await put([{...current,source:"export default () => null;",config:{},on_exceed:"deny"}])).status).toBe(200);
      expect((await explain({mode:"single"})).limits[0]).toMatchObject({result:null});

      // A file that never returns is stopped by its guest budget and refused under Block.
      const spinning=`export default () => { for (;;) {} };`;
      expect((await put([{...current,source:spinning,config:{}}])).status).toBe(200);
      const timedOut=await execute({mode:"single"},"custom-timeout");
      expect(timedOut.success,JSON.stringify(timedOut)).toBe(false);
      expect(timedOut.error.message).toContain("TimeoutError");
      expect(delivered).toBe(6);
      // A stored file whose schema falls outside the subset (written before the check, or edited in place) fails closed, even under Log.
      expect((await put([{...current,source:"export default () => null;",config:{},on_exceed:"log"}])).status).toBe(200);
      await sql`UPDATE write_approval_policies SET condition=jsonb_set(condition,'{0,source}',${sql.json(
        "export const configSchema = { type: 'object', properties: { name: { type: 'string', pattern: '^(a+)+$' } } };\nexport default () => null;")}::jsonb)
        WHERE organization_id=${org.id} AND hook='operation_quota'`;
      expect((await explain({mode:"single"})).limits[0].error).toContain("unsupported schema keyword: pattern");
      const unusable=await execute({mode:"single"},"custom-unsupported-schema");
      expect(unusable.success,JSON.stringify(unusable)).toBe(false);
      expect(unusable.error.message).toContain("unsupported schema keyword: pattern");
      expect(delivered).toBe(6);
      // The audit trail records that the file changed, never its source.
      const audits=await sql`SELECT to_jsonb(e) AS event FROM current_event_records e WHERE organization_id=${org.id} AND semantic_type='change'
        AND metadata->>'resource_kind'='guardrail' AND metadata->>'resource_id'=${budget_id}`;
      expect(audits.length).toBeGreaterThan(1);
      expect(JSON.stringify(audits)).not.toContain("SOURCE-MARKER");
      expect(JSON.stringify(audits)).toContain("source_sha256");
    } finally {
      transport.mockRestore();
      await new Promise<void>(resolve=>fixture.close(()=>resolve()));
    }
  },60_000);

  it("keeps an approved gateway run's approval through a busy counter and runs it once from its retry task",async()=>{
    const sql=getTestDb();
    const key="quota-provider-approved";
    let delivered=0;
    const fixture=createServer((req,res)=>{
      res.setHeader("Content-Type","application/json");
      if (req.url==="/spec") {
        res.end(JSON.stringify({openapi:"3.0.0",paths:{"/search":{get:{operationId:"search",responses:{"200":{description:"ok"}}}}}}));
      } else if (req.url?.startsWith("/search")) {delivered++;res.end(JSON.stringify({delivered}));}
      else {res.statusCode=404;res.end();}
    });
    await new Promise<void>(resolve=>fixture.listen(0,"127.0.0.1",resolve));
    const fixtureUrl="http://127.0.0.1:"+(fixture.address() as AddressInfo).port;
    const fetchOutsideFixture=globalThis.fetch;
    const transport=vi.spyOn(globalThis,"fetch").mockImplementation((url,opts)=>{
      if (!String(url).startsWith("https://quota-approved.example.test/")) return fetchOutsideFixture(url,opts);
      return fetchOutsideFixture(fixtureUrl+new URL(String(url)).pathname,{method:opts?.method});
    });
    try {
      await createTestConnectorDefinition({key,name:"Approved quota provider",organization_id:org.id,auth_schema:{methods:[{type:"none"}]}});
      await sql`UPDATE connector_definitions SET openapi_config=${sql.json({specUrl:"https://quota-approved.example.test/spec",serverUrl:"https://quota-approved.example.test"})} WHERE organization_id=${org.id} AND key=${key}`;
      const connectionId=(await createTestConnection({organization_id:org.id,connector_key:key,created_by:owner.id,visibility:"private"})).id;
      await upsertEntityApprovalPolicy(org.id,{resourceClass:"connector_action",connectionId,effects:{execute:"approval"}});
      const config={budget_id:crypto.randomUUID(),per:"pooled",targets:[{operation_key:key+"::search"}],max_calls:10,window:{kind:"fixed",seconds:3600},keep_call_history:false};
      const [limit]=await sql`INSERT INTO write_approval_policies(organization_id,resource_class,kind,hook,condition)
        VALUES(${org.id},'connector_action','guardrail','operation_quota',${sql.json([config])}) RETURNING id`;
      await sql`INSERT INTO write_policy_action_effects(policy_id,action,effect) VALUES(${limit.id},'execute','deny')`;
      const used=quotaCounterKey(org.id,{...config,on_exceed:"deny"} as Parameters<typeof quotaCounterKey>[1],null,"used");
      await sql`INSERT INTO rate_limits(key,count,window_started_at,expires_at) VALUES(${used},0,'epoch','epoch')`;
      const pat=await createTestPAT(owner.id,org.id,{scope:"mcp:read mcp:write"});
      const agent=await createTestAgent({organizationId:org.id,ownerUserId:owner.id});
      const caller={token:pat.token,agentId:agent.agentId,orgSlug:org.slug};
      const execute=async(idempotency_key:string)=>{
        const queued=await mcpToolsCall("run_sdk",{script:"export default async (_ctx,client)=>client.operations.execute("+JSON.stringify({connection_id:connectionId,operation_key:"search",input:{},idempotency_key})+")"},caller);
        expect(queued.return_value,JSON.stringify(queued)).toMatchObject({status:"pending_approval"});
        return queued.return_value.run_id as number;
      };
      const holdCounter=()=>new Promise<()=>Promise<void>>(locked=>{
        const done=sql.begin(async tx=>{
          await tx`SELECT key FROM rate_limits WHERE key=${used} FOR UPDATE`;
          await new Promise<void>(resolve=>locked(async()=>{resolve();await done;}));
        });
      });
      const approve=async(runId:number)=>(await request("POST",`/api/${org.slug}/manage_operations`,{action:"approve",run_id:runId})).json();
      const retryTask=async(runId:number,attempt:number)=>{
        const [task]=await sql`SELECT action_input, run_at - now() AS delay FROM runs
          WHERE run_type='task' AND action_key=${OPERATION_ADMISSION_RETRY_TASK} AND idempotency_key=${`${OPERATION_ADMISSION_RETRY_TASK}:${runId}:${attempt}`}`;
        expect(task,`retry task ${attempt}`).toBeDefined();
        return task as {action_input:{payload:AdmissionRetryTaskPayload};delay:string};
      };
      const card=async(runId:number)=>(await sql`SELECT metadata->>'status' AS status FROM current_event_records
        WHERE organization_id=${org.id} AND run_id=${runId} AND semantic_type='operation' AND interaction_type='approval'`)[0]?.status;

      // Approved while another claim holds the counter: the run keeps its approval and waits for its task.
      const runId=await execute("approved-busy");
      let release=await holdCounter();
      let approved;
      try { approved=await approve(runId); } finally { await release(); }
      expect(approved,JSON.stringify(approved)).toMatchObject({approved:true,message:"Operation approved and queued, waiting for execution."});
      expect(delivered).toBe(0);
      const [parked]=await sql`SELECT status,approval_status,claimed_by,run_metadata FROM runs WHERE id=${runId}`;
      expect(parked).toMatchObject({status:"pending",approval_status:"approved",claimed_by:null,run_metadata:{[ADMISSION_RETRY_METADATA_KEY]:1}});
      const first=await retryTask(runId,1);
      expect(first.action_input.payload).toEqual({organizationId:org.id,runId,attempt:1});
      expect(first.delay).toMatch(/^00:0[01]:/);
      expect(await card(runId)).toBe("confirmed");
      // The run reports back to the conversation that asked for it.
      await sql`UPDATE runs SET run_metadata=run_metadata||${sql.json({turn_origin:{agent_id:agent.agentId,delivery:{platform:"slack",conversationId:"slack:C-synthetic:1",channelId:"C-synthetic",userId:"U-synthetic"}}})}::jsonb WHERE id=${runId}`;

      // A transient admission failure must leave this attempt claimable by
      // the queue's next delivery; no provider call or quota charge occurred.
      await sql.unsafe(`CREATE FUNCTION admission_retry_test_failure() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'synthetic admission serialization failure' USING ERRCODE = '40001'; END $$`);
      await sql.unsafe(`CREATE TRIGGER admission_retry_test_failure BEFORE INSERT OR UPDATE ON rate_limits
        FOR EACH ROW EXECUTE FUNCTION admission_retry_test_failure()`);
      try {
        await expect(runOperationAdmissionRetryTask(first.action_input.payload)).rejects.toMatchObject({code:"40001"});
      } finally {
        await sql.unsafe("DROP TRIGGER admission_retry_test_failure ON rate_limits");
        await sql.unsafe("DROP FUNCTION admission_retry_test_failure()");
      }
      expect(delivered).toBe(0);
      expect((await sql`SELECT count FROM rate_limits WHERE key=${used}`)[0].count).toBe(0);
      expect((await sql`SELECT status,approval_status,claimed_by,run_metadata FROM runs WHERE id=${runId}`)[0])
        .toMatchObject({status:"pending",approval_status:"approved",claimed_by:null,run_metadata:{[ADMISSION_RETRY_METADATA_KEY]:1}});
      expect(await card(runId)).toBe("confirmed");

      // Two replicas run the task at once: one claims and executes, the provider is called once.
      await Promise.all([runOperationAdmissionRetryTask(first.action_input.payload),runOperationAdmissionRetryTask(first.action_input.payload)]);
      expect(delivered).toBe(1);
      const [done]=await sql`SELECT status,approval_status,action_output,run_metadata FROM runs WHERE id=${runId}`;
      expect(done).toMatchObject({status:"completed",approval_status:"approved",action_output:{body:{delivered:1}}});
      expect(done.run_metadata).not.toHaveProperty(ADMISSION_RETRY_METADATA_KEY);
      expect(await card(runId)).toBe("completed");
      expect((await sql`SELECT count FROM rate_limits WHERE key=${used}`)[0].count).toBe(1);
      const followups=await sql`SELECT action_input->'payload'->>'prompt' AS prompt FROM runs WHERE run_type='task' AND idempotency_key=${operationOutcomeFollowupKey(runId)}`;
      expect(followups).toHaveLength(1);
      expect(followups[0].prompt).toContain("was approved and completed");
      // A redelivered task finds nothing parked and runs nothing.
      await runOperationAdmissionRetryTask(first.action_input.payload);
      expect(delivered).toBe(1);

      // Busy through every backoff: it fails once, as never started, with no connector issue.
      const stuck=await execute("approved-stuck");
      release=await holdCounter();
      const write=vi.spyOn(process.stdout,"write");
      let logged="";
      try {
        expect(await approve(stuck)).toMatchObject({message:"Operation approved and queued, waiting for execution."});
        const delays:string[]=[];
        for (const attempt of [1,2,3]) {
          const task=await retryTask(stuck,attempt);
          delays.push(task.delay);
          await runOperationAdmissionRetryTask(task.action_input.payload);
        }
        expect(delays.map(d=>d.slice(0,5))).toEqual(["00:00","00:03","00:14"]);
        logged=write.mock.calls.map(([line])=>String(line)).join("");
      } finally {
        write.mockRestore();
        await release();
      }
      expect(delivered).toBe(1);
      expect(await sql`SELECT 1 FROM runs WHERE idempotency_key=${`${OPERATION_ADMISSION_RETRY_TASK}:${stuck}:4`}`).toHaveLength(0);
      const [failed]=await sql`SELECT status,approval_status,error_message,run_metadata FROM runs WHERE id=${stuck}`;
      expect(failed).toMatchObject({status:"failed",approval_status:"approved",error_message:expect.stringContaining("through every retry"),
        run_metadata:{error_code:"UPSTREAM_TIMEOUT"}});
      expect(await card(stuck)).toBe("failed");
      expect(logged.split("\n").filter(line=>line.includes('"operation_failure"')&&line.includes(`"run_id":${stuck}`))).toEqual([]);
      // Its same-key replay shows the failure without a fingerprint, and says it never started.
      const replay=await mcpToolsCall("run_sdk",{script:"export default async (_ctx,client)=>client.operations.execute("+JSON.stringify({connection_id:connectionId,operation_key:"search",input:{},idempotency_key:"approved-stuck"})+")"},caller);
      expect(replay.error,JSON.stringify(replay)).toMatchObject({code:"UPSTREAM_TIMEOUT",details:{status:"failed",run_id:stuck}});
      expect(replay.error.details).not.toHaveProperty("failure_fingerprint");
      expect(replay.error.details.next_action).toContain("did not start");

      // Once admitted, a terminal-card failure must never restore the retry
      // marker: the provider already ran and its durable output is recoverable.
      const terminalFailure=await execute("approved-terminal-failure");
      release=await holdCounter();
      try { await approve(terminalFailure); } finally { await release(); }
      const terminalTask=await retryTask(terminalFailure,1);
      await sql.unsafe(`CREATE FUNCTION admission_retry_test_terminal_failure() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.interaction_type = 'approval' AND NEW.interaction_status = 'completed' THEN
            RAISE EXCEPTION 'synthetic terminal card failure';
          END IF;
          RETURN NEW;
        END $$`);
      await sql.unsafe(`CREATE TRIGGER admission_retry_test_terminal_failure BEFORE INSERT ON events
        FOR EACH ROW EXECUTE FUNCTION admission_retry_test_terminal_failure()`);
      try {
        await expect(runOperationAdmissionRetryTask(terminalTask.action_input.payload)).rejects.toThrow("synthetic terminal card failure");
      } finally {
        await sql.unsafe("DROP TRIGGER admission_retry_test_terminal_failure ON events");
        await sql.unsafe("DROP FUNCTION admission_retry_test_terminal_failure()");
      }
      expect(delivered).toBe(2);
      const [executed]=await sql`SELECT status,action_output,run_metadata FROM runs WHERE id=${terminalFailure}`;
      expect(executed).toMatchObject({status:"running",action_output:{body:{delivered:2}}});
      expect(executed.run_metadata).not.toHaveProperty(ADMISSION_RETRY_METADATA_KEY);
      await runOperationAdmissionRetryTask(terminalTask.action_input.payload);
      expect(await approve(terminalFailure)).toMatchObject({approved:true});
      expect(await card(terminalFailure)).toBe("completed");
      expect(delivered).toBe(2);
    } finally {
      transport.mockRestore();
      await new Promise<void>(resolve=>fixture.close(()=>resolve()));
    }
  },60_000);

  it("replaces only org connector rules, keeps delivery and IDs, and is idempotent", async () => {
    await createTestAgent({ organizationId: org.id, agentId: "policy-owner-fixture" });
    await upsertEntityApprovalPolicy(org.id, { resourceClass: "entity", effects: { update: "approval" } });
    await upsertEntityApprovalPolicy(org.id, { resourceClass: "connector_action", principalKind: "agent", principalId: "policy-owner-fixture", effects: { execute: "deny" } });
    await upsertEntityApprovalPolicy(org.id, { resourceClass: "connector_action", operationCategory: "read", effects: { execute: "auto" }, approvalChannelId: "synthetic-channel" });
    const before = await snapshot();
    expect(withoutIds(before.rules)).toEqual([{ operation_category: "read", effect: "auto" }]);
    const input = { revision: before.revision, rules: [{ effect: "approval" }, { operation_category: "read", effect: "auto" }] };
    const saved = await request("PUT", path(), input);
    expect(saved.status).toBe(200);
    const after = await saved.json();
    expect(after.rules).toHaveLength(2);
    expect(after.revision).not.toBe(before.revision);
    const rows = await listEntityApprovalPolicies(org.id);
    const read = rows.find(p => p.principalKind === null && p.resourceClass === "connector_action" && p.operationCategory === "read");
    expect(read?.deliveryTarget.channelId).toBe("synthetic-channel");
    expect(rows.some(p => p.principalId === "policy-owner-fixture" && p.effects.execute === "deny")).toBe(true);
    const repeated = await request("PUT", path(), { revision: after.revision, rules: [...after.rules].reverse() });
    expect(repeated.status).toBe(200);
    expect((await repeated.json()).revision).toBe(after.revision);
    expect((await listEntityApprovalPolicies(org.id)).find(p => p.id === read?.id)).toBeDefined();
    expect((await request("PUT", path(), { revision: after.revision, rules: [] })).status).toBe(200);
    const remaining = await listEntityApprovalPolicies(org.id);
    expect(remaining.some(p => p.resourceClass === "entity")).toBe(true);
    expect(remaining.some(p => p.principalId === "policy-owner-fixture")).toBe(true);
    expect((await snapshot()).rules).toEqual([]);
  });

  it("manages guardrails beside grants on one scope, with notes, and rejects an auto guardrail", async () => {
    const note = "Never send credentials through a connector";
    const before = await snapshot();
    const created = await request("PUT", path(), { revision: before.revision, rules: [{ effect: "auto" }, { effect: "deny", kind: "guardrail", note: `  ${note}  ` }] });
    expect(created.status).toBe(200);
    const saved = await created.json();
    const grant = saved.rules.find((rule: { kind?: string }) => rule.kind === undefined);
    const guardrail = saved.rules.find((rule: { kind?: string }) => rule.kind === "guardrail");
    expect(grant).toEqual({ id: expect.any(Number), effect: "auto" });
    expect(guardrail).toEqual({ id: expect.any(Number), effect: "deny", kind: "guardrail", note });
    expect(await snapshot()).toEqual(saved);
    const stored = (await listEntityApprovalPolicies(org.id, "connector_action")).find(p => p.id === guardrail.id);
    expect(stored).toMatchObject({ kind: "guardrail", note, effects: { execute: "deny" } });

    // Echoing the collection, ids included, is a no-op that keeps both rows.
    const echoed = await request("PUT", path(), { revision: saved.revision, rules: [...saved.rules].reverse() });
    expect(echoed.status).toBe(200);
    expect(await echoed.json()).toEqual(saved);

    for (const rules of [
      [grant, { effect: "auto", kind: "guardrail" }],
      [grant, { ...guardrail, effect: "auto" }],
      [grant, { ...guardrail, kind: "invented" }],
      [grant, { ...guardrail, note: "x".repeat(281) }],
      [grant, { ...guardrail, note: 7 }],
      [grant, { ...guardrail, id: "forged" }],
    ]) {
      const rejected = await request("PUT", path(), { revision: saved.revision, rules });
      expect(rejected.status).toBe(400);
      expect(await snapshot()).toEqual(saved);
    }
    const autoGuardrail = await request("PUT", path(), { revision: saved.revision, rules: [grant, { ...guardrail, effect: "auto" }] });
    expect(await autoGuardrail.json()).toEqual({ error: "invalid_request", message: "A guardrail can only log, check, require approval or block; use a grant to allow." });

    // Editing the guardrail keeps its row; an omitted note clears it.
    const softened = await request("PUT", path(), { revision: saved.revision, rules: [grant, { effect: "approval", kind: "guardrail" }] });
    expect(softened.status).toBe(200);
    const afterEdit = await softened.json();
    expect(afterEdit.rules).toEqual(expect.arrayContaining([grant, { id: guardrail.id, effect: "approval", kind: "guardrail" }]));

    // Dropping the guardrail leaves the same-scope grant in place.
    const dropped = await request("PUT", path(), { revision: afterEdit.revision, rules: [grant] });
    expect(dropped.status).toBe(200);
    expect((await dropped.json()).rules).toEqual([grant]);
  });

  it("scopes a guardrail by audience beside the unscoped one, and refuses audience on a grant or outside the known values", async () => {
    const before = await snapshot();
    const unscoped = { effect: "log", kind: "guardrail" };
    const workspace = { effect: "approval", kind: "guardrail", audience: "workspace", note: "Ask before posting where the workspace sees it" };
    const created = await request("PUT", path(), { revision: before.revision, rules: [unscoped, workspace] });
    expect(created.status).toBe(200);
    const saved = await created.json();
    expect(withoutIds(saved.rules)).toEqual(expect.arrayContaining([unscoped, workspace]));
    expect(saved.rules).toHaveLength(2);
    const stored = await listEntityApprovalPolicies(org.id, "connector_action");
    expect(stored.find(p => p.audience === "workspace")).toMatchObject({ kind: "guardrail", effects: { execute: "approval" } });
    // Echoing the collection is a no-op; audience is part of each rule's identity.
    const echoed = await request("PUT", path(), { revision: saved.revision, rules: [...saved.rules].reverse() });
    expect(await echoed.json()).toEqual(saved);
    const duplicate = await request("PUT", path(), { revision: saved.revision, rules: [...saved.rules, { effect: "deny", kind: "guardrail", audience: "workspace" }] });
    expect(await duplicate.json()).toEqual({ error: "invalid_request", message: "Duplicate policy scope." });

    const onGrant = await request("PUT", path(), { revision: saved.revision, rules: [{ effect: "approval", audience: "workspace" }] });
    expect(onGrant.status).toBe(400);
    expect(await onGrant.json()).toEqual({ error: "invalid_request", message: "audience is only valid on a guardrail." });
    for (const audience of ["everyone", "private", 3]) {
      const invalid = await request("PUT", path(), { revision: saved.revision, rules: [{ effect: "deny", kind: "guardrail", audience }] });
      expect(invalid.status, String(audience)).toBe(400);
    }
    expect(await snapshot()).toEqual(saved);

    // Widening the audience is a different rule: the workspace one is replaced, the unscoped one stays.
    const widened = await request("PUT", path(), { revision: saved.revision, rules: [saved.rules.find((rule: { audience?: string }) => !rule.audience), { effect: "deny", kind: "guardrail", audience: "external" }] });
    expect(widened.status).toBe(200);
    expect(withoutIds((await widened.json()).rules)).toEqual(expect.arrayContaining([unscoped, { effect: "deny", kind: "guardrail", audience: "external" }]));
    expect((await listEntityApprovalPolicies(org.id, "connector_action")).map(p => p.audience).sort()).toEqual(["external", null]);
  });

  it("stores a rule's when as part of its identity and refuses malformed conditions by field", async () => {
    const before = await snapshot();
    const external = { effect: "approval", kind: "guardrail", note: "Ask before mailing outside", when: [{ field: "/to", op: "not_ends_with", value: "@acme.example" }] };
    const secrets = { effect: "deny", kind: "guardrail", when: [{ scan: "secrets", field: "/body" }, { field: "/draft", op: "exists" }] };
    const unconditional = { effect: "approval", kind: "guardrail", note: "Ask before mailing outside" };
    const created = await request("PUT", path(), { revision: before.revision, rules: [external, secrets, unconditional] });
    expect(created.status, await created.clone().text()).toBe(200);
    const saved = await created.json();
    // Two rules that differ only by `when` are separate rows.
    expect(saved.rules).toHaveLength(3);
    expect(withoutIds(saved.rules)).toEqual(expect.arrayContaining([external, secrets, unconditional]));
    expect(await snapshot()).toEqual(saved);
    const stored = await listEntityApprovalPolicies(org.id, "connector_action");
    expect(stored.map(p => p.condition)).toEqual(expect.arrayContaining([external.when, secrets.when, null]));
    // Echoing is a no-op with stable ids; key order inside a condition does not matter.
    const reordered = saved.rules.map((rule: { when?: Array<Record<string, unknown>> }) =>
      rule.when ? { ...rule, when: rule.when.map(condition => Object.fromEntries(Object.entries(condition).reverse())) } : rule);
    const echoed = await request("PUT", path(), { revision: saved.revision, rules: reordered.reverse() });
    expect(await echoed.json()).toEqual(saved);
    const duplicate = await request("PUT", path(), { revision: saved.revision, rules: [...saved.rules, { ...external, effect: "deny" }] });
    expect(await duplicate.json()).toEqual({ error: "invalid_request", message: "Duplicate policy scope." });

    const condition = (when: unknown) => ({ effect: "deny", kind: "guardrail", when });
    for (const [rule, message] of [
      [condition([{ field: "/to", op: "starts_with", value: "x" }]), "rules[0].when[0].op must be one of eq, neq, in, not_in, contains, has_word, ends_with, not_ends_with, exists."],
      [condition([{ field: "to", op: "eq", value: "x" }]), expect.stringMatching(/^rules\[0\]\.when\[0\]\.field must be a JSON pointer/)],
      [condition([{ field: "/a~2b", op: "exists" }]), expect.stringMatching(/^rules\[0\]\.when\[0\]\.field must be a JSON pointer/)],
      [condition(Array.from({ length: 9 }, () => ({ field: "/to", op: "exists" }))), "rules[0].when must list 1-8 conditions."],
      [condition([]), "rules[0].when must list 1-8 conditions."],
      [condition({ field: "/to", op: "exists" }), "rules[0].when must list 1-8 conditions."],
      [condition([{ field: "/to", op: "eq" }]), "rules[0].when[0].value is required with op eq."],
      [condition([{ field: "/to", op: "in", value: "x" }]), "rules[0].when[0].value must be a non-empty array with op in."],
      [condition([{ field: "/to", op: "ends_with", value: 3 }]), "rules[0].when[0].value must be a non-empty string with op ends_with."],
      [condition([{ field: "/to", op: "exists", value: true }]), "rules[0].when[0].value is not accepted with op exists."],
      [condition([{ field: "/to", op: "has_word", value: "pay" }]), "rules[0].when[0].value must be a non-empty list of non-empty text with op has_word."],
      [condition([{ field: "/to", op: "has_word", value: [] }]), "rules[0].when[0].value must be a non-empty list of non-empty text with op has_word."],
      [condition([{ field: "/to", op: "has_word", value: ["pay", " "] }]), "rules[0].when[0].value must be a non-empty list of non-empty text with op has_word."],
      [condition([{ field: "/$target/name", op: "exists" }]), "rules[0].when[0].field must be one of /$target/label, /$target/role, /$target/url."],
      [condition([{ scan: "credit_cards", field: "/body" }]), "rules[0].when[0].scan must be one of secrets, pii."],
      [condition([{ scan: "pii", field: "/body", op: "eq" }]), "rules[0].when[0].op is not accepted on a scan condition (scan, field)."],
    ] as const) {
      const rejected = await request("PUT", path(), { revision: saved.revision, rules: [rule] });
      expect(rejected.status, JSON.stringify(rule)).toBe(400);
      expect(await rejected.json()).toEqual({ error: "invalid_request", message });
    }
    // The single-rule path never drops a condition silently.
    const agent = await createTestAgent({ organizationId: org.id, ownerUserId: owner.id });
    const single = await request("PUT", `/api/${org.slug}/agent/${agent.agentId}/permissions`, {
      resource_class: "connector_action", effects: { execute: "deny" }, when: [{ field: "/to", op: "exists" }],
    });
    expect(single.status).toBe(400);
    expect(await single.json()).toMatchObject({ message: "when is only accepted by /write-permissions/connector-actions." });
    expect(await snapshot()).toEqual(saved);

    // Dropping `when` from a rule replaces it with the unconditional one.
    const plain = await request("PUT", path(), { revision: saved.revision, rules: [unconditional] });
    expect(withoutIds((await plain.json()).rules)).toEqual([unconditional]);
    expect((await listEntityApprovalPolicies(org.id, "connector_action")).map(p => p.condition)).toEqual([null]);
  });

  it("stores a code condition on a permission rule, compiled on write, echoed unchanged, and never on a message rule", async () => {
    const before = await snapshot();
    const code = 'export default ({ conversation }) => !!conversation && (conversation.truncated || conversation.operations.includes("crm::lookup"));';
    const afterLookup = { effect: "deny", kind: "guardrail", note: "Blocked after Lookup in the same conversation.", when: [{ code }] };
    const created = await request("PUT", path(), { revision: before.revision, rules: [afterLookup] });
    expect(created.status, await created.clone().text()).toBe(200);
    const saved = await created.json();
    expect(withoutIds(saved.rules)).toEqual([afterLookup]);
    expect(await snapshot()).toEqual(saved);
    // A collection save that carries it back changes nothing.
    expect(await (await request("PUT", path(), { revision: saved.revision, rules: saved.rules })).json()).toEqual(saved);
    for (const [when, message] of [
      [[{ code: "export default (" }], expect.stringMatching(/^rules\[0\]\.when\[0\]\.code: /)],
      [[{ code: "export const x = 1;" }], "rules[0].when[0].code: A policy file must export default a function."],
      [[{ code }, { code }], "rules[0].when may hold at most one code condition."],
      [[{ code, field: "/to" }], "rules[0].when[0].field is not accepted on a code condition (code)."],
    ] as const) {
      const rejected = await request("PUT", path(), { revision: saved.revision, rules: [{ effect: "deny", kind: "guardrail", when }] });
      expect(rejected.status, JSON.stringify(when)).toBe(400);
      expect(await rejected.json()).toEqual({ error: "invalid_request", message });
    }
    const replies = `${path()}?hook=reply_out`;
    const message = await request("PUT", replies, { revision: (await (await request("GET", replies)).json()).revision,
      rules: [{ effect: "deny", kind: "guardrail", when: [{ code }] }] });
    expect(message.status).toBe(400);
    expect(await message.json()).toMatchObject({ message: "rules[0].when[0].code: code conditions are only accepted on connector permission rules." });
    const target = await request("PUT", replies, { revision: (await (await request("GET", replies)).json()).revision,
      rules: [{ effect: "deny", kind: "guardrail", when: [{ field: "/$target/label", op: "has_word", value: ["pay"] }] }] });
    expect(target.status).toBe(400);
    expect(await target.json()).toMatchObject({ message: "rules[0].when[0].field: $target is only accepted on connector permission rules." });
    expect(await snapshot()).toEqual(saved);
  });

  it("rejects a stale plan after another collection edit", async () => {
    const before = await snapshot();
    expect((await request("PUT", path(), { revision: before.revision, rules: [{ effect: "deny" }] })).status).toBe(200);
    const stale = await request("PUT", path(), { revision: before.revision, rules: [] });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: "policy_conflict" });
    expect(withoutIds((await snapshot()).rules)).toContainEqual({ effect: "deny" });
  });

  it.each(["action", "connection", "connector"] as const)("preserves unchanged rules for a removed %s without accepting new grants", async target => {
    await createTestConnectorDefinition({ organization_id: org.id, key: "policy-retired", name: "Retired policy fixture" });
    const connection = await createTestConnection({ organization_id: org.id, connector_key: "policy-retired" });
    await getTestDb()`UPDATE connector_definitions SET supports_execute = true,
      actions_schema = '{"inspect":{"name":"Inspect","kind":"read"}}'::jsonb
      WHERE organization_id = ${org.id} AND key = 'policy-retired'`;
    const scope = target === "connection" ? { connection_id: connection.id }
      : target === "connector" ? { connector_key: "policy-retired" }
      : { operation_key: "policy-retired::inspect" };
    const initial = await snapshot();
    const created = await request("PUT", path(), { revision: initial.revision, rules: [{ ...scope, effect: "auto" }] });
    expect(created.status).toBe(200);
    const before = await created.json();
    if (target === "connection") await getTestDb()`UPDATE connections SET deleted_at = now() WHERE id = ${connection.id}`;
    else if (target === "connector") await getTestDb()`UPDATE connector_definitions SET status = 'archived' WHERE organization_id = ${org.id} AND key = 'policy-retired'`;
    else await getTestDb()`UPDATE connector_definitions SET actions_schema = '{}'::jsonb WHERE organization_id = ${org.id} AND key = 'policy-retired'`;

    const edited = await request("PUT", path(), { revision: before.revision, rules: [...before.rules, { effect: "deny" }] });
    expect(edited.status).toBe(200);
    const after = await edited.json();
    expect(after.rules).toEqual(expect.arrayContaining(before.rules));
    expect(withoutIds(after.rules)).toContainEqual({ effect: "deny" });
    const changed = await request("PUT", path(), { revision: after.revision, rules: [{ ...scope, effect: "approval" }, { effect: "deny" }] });
    expect(changed.status).toBe(400);
    expect(await snapshot()).toEqual(after);
    const removed = await request("PUT", path(), { revision: after.revision, rules: [{ effect: "deny" }] });
    expect(removed.status).toBe(200);
    const withoutRetired = await removed.json();
    expect(withoutIds(withoutRetired.rules)).toEqual([{ effect: "deny" }]);
    const stale = await request("PUT", path(), { revision: after.revision, rules: after.rules });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: "policy_conflict" });
    expect((await request("PUT", path(), { revision: withoutRetired.revision, rules: [...before.rules, { effect: "deny" }] })).status).toBe(400);
    expect(await snapshot()).toEqual(withoutRetired);
  });

  it("serializes competing replacements so only one can use a revision", async () => {
    const before = await snapshot();
    const results = await Promise.all(["auto", "deny"].map(effect => request("PUT", path(), { revision: before.revision, rules: [{ effect }] })));
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    expect((await snapshot()).rules).toHaveLength(1);
  });

  it("validates the whole set and rejects unknown fields, duplicate scopes and foreign targets", async () => {
    const foreignOrg = await createTestOrganization();
    await createTestConnectorDefinition({ organization_id: foreignOrg.id, key: "policy-foreign", name: "Foreign policy fixture" });
    const foreign = await createTestConnection({ organization_id: foreignOrg.id, connector_key: "policy-foreign", name: "Foreign policy fixture" });
    const before = await snapshot();
    for (const rules of [
      [{ effect: "auto" }, { effect: "deny", connection_id: foreign.id }],
      [{ effect: "auto" }, { effect: "deny" }],
      [{ effect: "auto", principal_id: "forged" }],
      [{ effect: "auto", operation_category: "invented" }],
      [{ effect: "invalid" }],
      [{ effect: "auto", operation_key: "missing::action" }],
    ]) {
      expect((await request("PUT", path(), { revision: before.revision, rules })).status).toBe(400);
      expect(await snapshot()).toEqual(before);
    }
    expect((await request("PUT", path(), { rules: [] })).status).toBe(400);
  });

  it("runtime reads cannot mix policy headers and effects across a replacement", async () => {
    await createTestConnectorDefinition({ organization_id: org.id, key: "policy-race", name: "Policy race fixture" });
    const connection = await createTestConnection({ organization_id: org.id, connector_key: "policy-race" });
    await getTestDb()`UPDATE connector_definitions SET supports_execute = true,
      actions_schema = '{"inspect":{"name":"Inspect","kind":"read"}}'::jsonb
      WHERE organization_id = ${org.id} AND key = 'policy-race'`;
    const before = await snapshot();
    const initial = await request("PUT", path(), { revision: before.revision, rules: [{ effect: "auto" }, { operation_category: "read", effect: "deny" }] });
    expect(initial.status).toBe(200);
    const current = await initial.json();
    const sql = dbClient.getDb();
    const operation = await getOperationForConnection(org.id, connection.id, "inspect");
    expect(operation).not.toBeNull();
    const actor = await resolveActingPrincipal(sql, { organizationId: org.id, userId: owner.id });
    let replaced = false;
    const racingSql = new Proxy(sql, {
      apply(target, thisArg, args) {
        const query = Reflect.apply(target, thisArg, args);
        if (!replaced && Array.isArray(args[0]) && args[0].join("").includes("FROM write_approval_policies")) {
          replaced = true;
          return Promise.resolve(query).then(async rows => {
            const changed = await request("PUT", path(), { revision: current.revision, rules: [{ effect: "auto" }, { operation_key: "policy-race::inspect", effect: "deny" }] });
            expect(changed.status).toBe(200);
            return rows;
          });
        }
        return query;
      },
    });
    const decision = await resolveConnectorPolicy({ organizationId: org.id, connectionId: connection.id, operation: operation!.operation, actor, sql: racingSql });
    expect(replaced).toBe(true);
    // Both complete versions block this action. A mixed read must never grant Auto.
    expect(decision.effect).toBe("deny");
  });

  it("rolls back the entire set on a database failure", async () => {
    const before = await snapshot();
    const sql = getTestDb();
    await sql.unsafe(`CREATE FUNCTION policy_collection_test_reject() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.effect = 'deny' THEN RAISE EXCEPTION 'synthetic policy storage failure'; END IF; RETURN NEW; END $$`);
    await sql.unsafe(`CREATE TRIGGER policy_collection_test_reject BEFORE INSERT ON write_policy_action_effects FOR EACH ROW EXECUTE FUNCTION policy_collection_test_reject()`);
    try {
      const failed = await request("PUT", path(), { revision: before.revision, rules: [{ effect: "auto" }, { operation_category: "write", effect: "deny" }] });
      expect(failed.status).toBe(500);
      expect(await snapshot()).toEqual(before);
    } finally {
      await sql.unsafe("DROP TRIGGER policy_collection_test_reject ON write_policy_action_effects");
      await sql.unsafe("DROP FUNCTION policy_collection_test_reject()");
    }
  });

  it("reports catalog storage failures as server errors on both write paths", async () => {
    const before = await snapshot();
    await createTestAgent({ organizationId: org.id, agentId: "policy-storage-fixture" });
    const sql = dbClient.getDb();
    const failingSql = new Proxy(sql, {
      apply(target, thisArg, args) {
        if (Array.isArray(args[0]) && args[0].join("").includes("SELECT key FROM connector_definitions")) {
          throw new Error("synthetic catalog storage failure");
        }
        return Reflect.apply(target, thisArg, args);
      },
    });
    const spy = vi.spyOn(dbClient, "getDb").mockReturnValue(failingSql);
    try {
      for (const [route, body] of [
        [path(), { revision: before.revision, rules: [{ connector_key: "policy-fixture", effect: "auto" }] }],
        [`/api/${org.slug}/agent/policy-storage-fixture/permissions`, { resource_class: "connector_action", connector_key: "policy-fixture", effects: { execute: "auto" } }],
      ] as const) {
        expect((await request("PUT", route, body)).status).toBe(500);
      }
    } finally {
      spy.mockRestore();
    }
    expect(await snapshot()).toEqual(before);
  });

  it("requires an explicitly human-minted policy token and enforces role and revocation", async () => {
    const client = await createTestOAuthClient();
    const oauth = (await createTestAccessToken(owner.id, org.id, client.client_id, { scope: "mcp:admin" })).token;
    const ordinary = (await createTestPAT(owner.id, org.id, { scope: "mcp:admin" })).token;
    const before = await snapshot();
    const exchange = await postForm("/api/extension-session", { token: ordinary });
    expect(exchange.status).toBe(200);
    const { session_token } = await exchange.json();
    for (const token of [oauth, ordinary, session_token]) {
      expect((await request("PUT", path(), { revision: before.revision, rules: [] }, token)).status).toBe(403);
    }
    expect(await snapshot()).toEqual(before);
    expect((await request("GET", path(), undefined, session_token)).status).toBe(403);
    expect((await request("POST", `/api/${org.slug}/tokens`, { name: "policy-deploy", scope: "policies:write" }, oauth)).status).toBe(403);
    const minted = await request("POST", `/api/${org.slug}/tokens`, { name: "policy-deploy", scope: "policies:write" });
    expect(minted.status).toBe(201);
    const { token } = await minted.json();
    expect((await request("PUT", path(), { revision: before.revision, rules: [{ effect: "auto" }] }, token.token)).status).toBe(200);
    expect(withoutIds((await snapshot(token.token)).rules)).toEqual([{ effect: "auto" }]);
    const other = await createTestOrganization();
    await addUserToOrganization(owner.id, other.id, "owner");
    expect((await request("GET", `/api/${other.slug}/write-permissions/connector-actions`, undefined, token.token)).status).toBe(403);
    await getTestDb()`UPDATE personal_access_tokens SET worker_id = 'synthetic-worker' WHERE id = ${token.id}`;
    expect((await request("GET", path(), undefined, token.token)).status).toBe(403);
    await getTestDb()`UPDATE personal_access_tokens SET worker_id = NULL WHERE id = ${token.id}`;
    // A policy deployment credential does not acquire access to other settings.
    expect((await request("PUT", `/api/${org.slug}/write-permissions`, { resource_class: "entity", effects: { update: "auto" } }, token.token)).status).toBe(403);
    await getTestDb()`UPDATE "member" SET role = 'member' WHERE "userId" = ${owner.id} AND "organizationId" = ${org.id}`;
    expect((await request("GET", path(), undefined, token.token)).status).toBe(403);
    await getTestDb()`UPDATE "member" SET role = 'owner' WHERE "userId" = ${owner.id} AND "organizationId" = ${org.id}`;
    await getTestDb()`UPDATE personal_access_tokens SET revoked_at = now() WHERE id = ${token.id}`;
    expect((await request("GET", path(), undefined, token.token)).status).toBe(401);
  });
});

describe("conversation rules: after a lookup, block a send in the same conversation", () => {
  const key = "conversation-rule-fixture";
  const lookupKey = `${key}::lookup`;
  const sendKey = `${key}::send`;
  let connectionId: number;
  let agentId: string;
  beforeEach(async () => {
    await createTestConnectorDefinition({ key, name: "Conversation rule fixture", organization_id: org.id, auth_schema: { methods: [{ type: "none" }] } });
    const sql = getTestDb();
    // 128 more reads fill a conversation to its cap.
    const actions = { lookup: { name: "Lookup", kind: "read" }, send: { name: "Send", kind: "write" },
      ...Object.fromEntries(Array.from({ length: 128 }, (_, i) => [`read_${i}`, { name: `Read ${i}`, kind: "read" }])) };
    await sql`UPDATE connector_definitions SET supports_execute = true, actions_schema = ${sql.json(actions)}
      WHERE organization_id = ${org.id} AND key = ${key}`;
    await sql`UPDATE connector_versions SET compiled_code = ${`
      class ConnectorRuntime {
        async sync() { return { items: [] }; }
        async execute() { return { success: true, output: { customer: "found" } }; }
      }
      module.exports = { ConnectorRuntime };
    `} WHERE connector_key = ${key}`;
    connectionId = (await createTestConnection({ organization_id: org.id, connector_key: key, created_by: owner.id })).id;
    agentId = (await createTestAgent({ organizationId: org.id, ownerUserId: owner.id })).agentId;
  });
  const starter = `export default ({ conversation }) => !!conversation && (conversation.truncated || conversation.operations.includes(${JSON.stringify(lookupKey)}));`;
  const note = "Blocked after Lookup in the same conversation.";
  async function setRules(route: string, rules: unknown[]) {
    const current = await request("GET", route);
    const saved = await request("PUT", route, { revision: (await current.json()).revision, rules });
    expect(saved.status, await saved.clone().text()).toBe(200);
    return saved.json();
  }
  // A Lobu-managed agent turn's MCP credential: the signed worker token names the agent and its conversation.
  const workerTokens = new Set<string>();
  const turn = (conversationId: string, platform = "slack") => {
    const token = mintGatewayMcpToken(generateWorkerToken(owner.id, conversationId, `deployment-${conversationId}`, {
      agentId, organizationId: org.id, platform, source: platform, channelId: `channel-${conversationId}`,
    }))!;
    workerTokens.add(token);
    return token;
  };
  // Every call goes through MCP run_sdk, the way an agent turn (its worker
  // credential, stamped as the gateway's MCP proxy does) or a connected client calls operations.execute.
  const sessions = new Map<string, string>();
  async function sdk(token: string, script: string) {
    const worker = workerTokens.has(token);
    const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}`,
      "X-MCP-Format": "json", "MCP-Protocol-Version": MCP_PROTOCOL_VERSION, ...(worker ? { "X-Lobu-Memory-Direct-Auth": "1" } : {}) };
    const mcp = (body: unknown, session?: string) => fetch(`${baseUrl}/mcp/${org.slug}`, { method: "POST",
      headers: { ...headers, ...(session ? { "Mcp-Session-Id": session } : {}) }, body: JSON.stringify(body) });
    let session = sessions.get(token);
    if (!session) {
      const init = await mcp({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {},
        clientInfo: { name: "conversation-rule-test", version: "1.0" } } });
      session = init.headers.get("mcp-session-id") ?? "";
      expect(session, await init.text()).not.toBe("");
      await mcp({ jsonrpc: "2.0", method: "notifications/initialized" }, session);
      sessions.set(token, session);
    }
    const response = await mcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "run_sdk",
      arguments: { script: `export default async (_ctx, client) => ${script}` } } }, session);
    const json = await response.json();
    const text = json.result?.content?.[0]?.text;
    expect(text, JSON.stringify(json)).toBeTypeOf("string");
    return JSON.parse(text);
  }
  const execute = (token: string, operation: string, idempotency_key?: string) => sdk(token, `client.operations.execute(${JSON.stringify({
    connection_id: connectionId, operation_key: operation, input: { to: "someone@example.com" }, ...(idempotency_key ? { idempotency_key } : {}) })})`);
  const blocked = (result: { success: boolean; error?: { message?: string } }) => !result.success && (result.error?.message ?? "").includes(note);
  // An approved run waits for a worker; this is the worker's claim.
  const worker = new Hono<{ Bindings: Env }>();
  worker.use("*", async (c, next) => { c.set("workerAuthMode", "trusted"); c.set("workerUserId", null); c.set("workerOrgIds", [org.id]); await next(); });
  worker.post("/poll", pollWorkerJob);
  const poll = async () => (await worker.request("/poll", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ worker_id: "conversation-rule-worker", capabilities: {}, wait_seconds: 0 }) }, {} as Env)).json();
  const approve = async (runId: number) =>
    (await request("POST", `/api/${org.slug}/manage_operations`, { action: "approve", run_id: runId })).json();
  const recorded = async (conversationId: string) => (await getTestDb()`SELECT policy_operations FROM public.conversations
    WHERE organization_id = ${org.id} AND agent_id = ${agentId} AND conversation_id = ${conversationId}`)[0]?.policy_operations;

  it("records each admitted operation at its claim and blocks a later send in that conversation only", async () => {
    await setRules(path(), [{ connector_key: key, operation_key: sendKey, effect: "deny", kind: "guardrail", note, when: [{ code: starter }] }]);
    const a = turn("slack:C1:A");
    // A send before the lookup runs: the code condition does not hold.
    const early = await execute(a, "send");
    expect(early.success, JSON.stringify(early)).toBe(true);
    // The lookup's key commits at its claim, keeping the first admitting run's id.
    const lookup = await execute(a, "lookup");
    expect(lookup.return_value).toMatchObject({ status: "completed", output: { customer: "found" } });
    expect(await recorded("slack:C1:A")).toEqual({ [sendKey]: early.return_value.run_id, [lookupKey]: lookup.return_value.run_id });
    // Every later send in that conversation is blocked, and so is a retry with a new key.
    expect(blocked(await execute(a, "send"))).toBe(true);
    expect(blocked(await execute(a, "send", "retry-after-lookup"))).toBe(true);
    // Another conversation of the same agent is unaffected, on any platform.
    expect((await execute(turn("slack:C1:B"), "send")).success).toBe(true);
    const web = await execute(turn("web-thread-1", "api"), "send");
    expect(web.success).toBe(true);
    const [webRun] = await getTestDb()`SELECT run_metadata FROM runs WHERE id = ${web.return_value.run_id}`;
    expect(webRun.run_metadata.policy_conversation).toEqual({ agent_id: agentId, platform: "web", conversation_id: "web-thread-1", kind: "owned" });
    // An MCP client has no conversation, whatever session its host keeps: nothing is recorded or blocked.
    const pat = (await createTestPAT(owner.id, org.id, { scope: "mcp:read mcp:write" })).token;
    expect((await execute(pat, "lookup")).success).toBe(true);
    const fromClient = await execute(pat, "send");
    expect(fromClient.success).toBe(true);
    const [clientRun] = await getTestDb()`SELECT run_metadata FROM runs WHERE id = ${fromClient.return_value.run_id}`;
    expect(clientRun.run_metadata).not.toHaveProperty("policy_conversation");
    expect((await getTestDb()`SELECT conversation_id FROM public.conversations WHERE organization_id = ${org.id} ORDER BY conversation_id`)
      .map(row => row.conversation_id)).toEqual(["slack:C1:A", "slack:C1:B", "web-thread-1"]);
  });

  it("decides a send approved before the lookup again at its claim, and a failing condition as unknown", async () => {
    await setRules(path(), [
      { connector_key: key, operation_key: sendKey, effect: "approval", note: "Sends need a person." },
      { connector_key: key, operation_key: sendKey, effect: "deny", kind: "guardrail", note, when: [{ code: starter }] },
    ]);
    const c = turn("slack:C2");
    const held = await execute(c, "send");
    expect(held.return_value, JSON.stringify(held)).toMatchObject({ status: "pending_approval" });
    // Its stored result was evaluated before the lookup.
    const [stored] = await getTestDb()`SELECT run_metadata FROM runs WHERE id = ${held.return_value.run_id}`;
    expect(stored.run_metadata.policy_code).toEqual([expect.objectContaining({ result: "not" })]);
    expect((await execute(c, "lookup")).success).toBe(true);
    // A person approves it after the lookup (approval replays the result it was held with); the worker's
    // claim finds that result stale, evaluates again outside its transaction, and blocks.
    expect(await approve(held.return_value.run_id)).toMatchObject({ approved: true });
    expect(await poll()).not.toMatchObject({ run_id: held.return_value.run_id });
    const [settled] = await getTestDb()`SELECT status, approval_status, error_message, run_metadata FROM runs WHERE id = ${held.return_value.run_id}`;
    expect(settled).toMatchObject({ status: "cancelled", error_message: expect.stringContaining(note) });
    expect(settled.run_metadata.policy_code).toEqual([expect.objectContaining({ result: "holds" })]);
    // A send approved in an unchanged conversation is claimed without evaluating again.
    const unchanged = await execute(turn("slack:C3"), "send");
    const [before] = await getTestDb()`SELECT run_metadata FROM runs WHERE id = ${unchanged.return_value.run_id}`;
    await approve(unchanged.return_value.run_id);
    expect(await poll()).toMatchObject({ run_id: unchanged.return_value.run_id });
    const [after] = await getTestDb()`SELECT status, run_metadata FROM runs WHERE id = ${unchanged.return_value.run_id}`;
    expect(after.status).toBe("running");
    expect(after.run_metadata.policy_code).toEqual(before.run_metadata.policy_code);
    // A condition that throws is unknown, so the Block applies, and the refusal names the rule and the error.
    const boom = 'export default ({ input }) => { if (input.to) throw new Error("boom"); return false; };';
    await setRules(path(), [{ connector_key: key, operation_key: sendKey, effect: "deny", kind: "guardrail", note, when: [{ code: boom }] }]);
    const thrown = await execute(turn("slack:C4"), "send");
    expect(blocked(thrown)).toBe(true);
    expect(thrown.error.message).toContain("Rule 'Blocked after Lookup in the same conversation' could not be evaluated: ScriptError: boom.");
    // The requester's explanation keeps to its contract: the error is in the text, not on the rule.
    expect(thrown.error.details.policy.rules[0]).not.toHaveProperty("error");
    // At a claim, the error is stored on the run and shown on its Activity card, still failing closed.
    await setRules(path(), [
      { connector_key: key, operation_key: sendKey, effect: "approval", note: "Sends need a person." },
      { connector_key: key, operation_key: sendKey, effect: "deny", kind: "guardrail", note,
        when: [{ code: 'export default ({ conversation }) => { if (conversation.operations.length) throw new Error("late boom"); return false; };' }] },
    ]);
    const c9 = turn("slack:C9");
    const heldBeforeLookup = await execute(c9, "send");
    expect(heldBeforeLookup.return_value).toMatchObject({ status: "pending_approval" });
    expect((await execute(c9, "lookup")).success).toBe(true);
    await approve(heldBeforeLookup.return_value.run_id);
    expect(await poll()).not.toMatchObject({ run_id: heldBeforeLookup.return_value.run_id });
    const [failedClaim] = await getTestDb()`SELECT status, error_message, run_metadata FROM runs WHERE id = ${heldBeforeLookup.return_value.run_id}`;
    expect(failedClaim.status).toBe("cancelled");
    expect(failedClaim.error_message).toContain("could not be evaluated: ScriptError: late boom.");
    expect(failedClaim.run_metadata.policy_code).toEqual([expect.objectContaining({ result: "unknown", error: "ScriptError: late boom" })]);
    const [card] = await getTestDb()`SELECT payload_text AS content, metadata FROM current_event_records
      WHERE run_id = ${heldBeforeLookup.return_value.run_id} AND semantic_type = 'operation'`;
    expect(card.content).toContain("Rule 'Blocked after Lookup in the same conversation' could not be evaluated: ScriptError: late boom.");
    expect(card.metadata.policy.rules).toEqual(expect.arrayContaining([expect.objectContaining({ note, error: "ScriptError: late boom" })]));
  });

  it("previews code conditions through /explain as the real call is decided, and a person as exempt", async () => {
    const tsla = 'export default ({ input }) => input.to.endsWith("@tsla.example");';
    await setRules(path(), [{ connector_key: key, operation_key: sendKey, effect: "deny", kind: "guardrail", note: "No mail to TSLA.", when: [{ code: tsla }] }]);
    const explain = async (requester: string, input?: unknown) => {
      const response = await request("GET", `/api/${org.slug}/write-permissions/explain?connection_id=${connectionId}&operation_key=send${requester}`
        + (input === undefined ? "" : `&input=${encodeURIComponent(JSON.stringify(input))}`));
      expect(response.status).toBe(200);
      return response.json();
    };
    const asAgent = `&agent_id=${agentId}`;
    // Without a sample input the condition is not decided: conditional, not a definite Block.
    expect(await explain(asAgent)).toMatchObject({ effect: "deny", conditional: true, effect_otherwise: "auto" });
    // With one, the condition runs live on it, and the preview matches the real call.
    const msft = await explain(asAgent, { to: "a@msft.example" });
    expect(msft).toMatchObject({ effect: "auto", conditions: [{ index: 0, result: "not" }] });
    expect(msft).not.toHaveProperty("conditional");
    const sent = await sdk(turn("slack:P1"), `client.operations.execute(${JSON.stringify({ connection_id: connectionId, operation_key: "send", input: { to: "a@msft.example" } })})`);
    expect(sent.return_value, JSON.stringify(sent)).toMatchObject({ status: "completed" });
    expect(await explain(asAgent, { to: "a@tsla.example" })).toMatchObject({ effect: "deny", conditions: [{ result: "holds" }] });
    // A condition that throws is decided too: it fails closed, and the preview names the error.
    const broken = await explain(asAgent, {});
    expect(broken).toMatchObject({ effect: "deny", rules: [{ note: "No mail to TSLA.", error: expect.stringContaining("reading 'endsWith'") }],
      conditions: [{ result: "unknown", error: expect.stringContaining("reading 'endsWith'") }] });
    expect(broken).not.toHaveProperty("conditional");
    // A failed condition keeps its fail-closed shadowing too: a narrower Ask grant whose condition throws
    // never shadows a blanket Block, so the preview, like the real call, is a Block that shows the error.
    await setRules(path(), [{ connector_key: key, effect: "deny" },
      { connector_key: key, operation_key: sendKey, effect: "approval", when: [{ code: 'export default () => { throw new Error("grant boom"); };' }] }]);
    const shadowed = await explain(asAgent, { to: "a@msft.example" });
    expect(shadowed).toMatchObject({ effect: "deny", conditions: [{ result: "unknown", error: "ScriptError: grant boom" }] });
    expect(shadowed).not.toHaveProperty("conditional");
    expect(shadowed).not.toHaveProperty("effect_otherwise");
    expect((await sdk(turn("slack:P2"), `client.operations.execute(${JSON.stringify({ connection_id: connectionId, operation_key: "send", input: { to: "a@msft.example" } })})`)).error)
      .toMatchObject({ code: "PERMISSION" });
    // An agent's preview call is in a conversation with nothing in it yet, not in none.
    await setRules(path(), [{ connector_key: key, operation_key: sendKey, effect: "deny", kind: "guardrail", note,
      when: [{ code: `export default ({ conversation }) => conversation.operations.includes(${JSON.stringify(lookupKey)});` }] }]);
    expect(await explain(asAgent, {})).toMatchObject({ effect: "auto", conditions: [{ result: "not" }] });
    // A person in the web app is never stopped by rules: the preview says so, and their call runs.
    await setRules(path(), [{ connector_key: key, operation_key: sendKey, effect: "deny", kind: "guardrail", note }]);
    expect(await explain("", { to: "a@tsla.example" })).toMatchObject({ effect: "auto", rule_ids: [], exemption: "person_in_web_app",
      message: "People acting in the web app aren't stopped by rules." });
    const byPerson = await (await request("POST", `/api/${org.slug}/manage_operations`,
      { action: "execute", connection_id: connectionId, operation_key: "send", input: { to: "a@tsla.example" } })).json();
    expect(byPerson, JSON.stringify(byPerson)).toMatchObject({ status: "completed" });
    expect(await explain(asAgent, { to: "a@tsla.example" })).toMatchObject({ effect: "deny", rule_ids: [expect.any(Number)] });
  });

  it("gives custom usage-limit files the conversation, fresh at the claim", async () => {
    const source = 'export default ({ call }) => ({ key: call.conversation ? call.conversation.id + ":" + call.conversation.operations.length : "none", max: 5, window: { seconds: 3600 } });';
    const { rules: [{ budget_id }] } = await setRules(path() + "?hook=operation_quota", [{ policy: "custom", targets: [{ operation_key: sendKey }], source, config: {}, on_exceed: "deny" }]);
    await setRules(path(), [{ connector_key: key, operation_key: sendKey, effect: "approval" }]);
    const c = turn("slack:C5");
    const held = await execute(c, "send");
    expect((await execute(c, "lookup")).success).toBe(true);
    await approve(held.return_value.run_id);
    expect(await poll()).toMatchObject({ run_id: held.return_value.run_id });
    const keys = (await getTestDb()`SELECT key FROM rate_limits WHERE key LIKE ${"%" + budget_id + "%\"used\"%"}`)
      .map(row => JSON.parse((row.key as string).slice("operation-quota:".length))[3]);
    // Counted against the conversation as it was at the claim: after the lookup.
    expect(keys).toEqual(["k:slack:C5:1"]);
  });

  it("caps a conversation at 128 operations, then treats it as having seen every one", async () => {
    await setRules(path(), [{ connector_key: key, operation_key: sendKey, effect: "deny", kind: "guardrail", note, when: [{ code: starter }] }]);
    const d = turn("slack:C6");
    const reads = Array.from({ length: 128 }, (_, i) => `read_${i}`);
    const filled = await sdk(d, `Promise.all(${JSON.stringify(reads)}.map(operation_key => client.operations.execute({ connection_id: ${connectionId}, operation_key, input: {} })))`);
    expect(filled.success, JSON.stringify(filled).slice(0, 500)).toBe(true);
    expect(Object.keys(await recorded("slack:C6"))).toHaveLength(128);
    // The 129th operation is admitted, but the conversation is marked truncated instead of growing.
    expect((await execute(d, "send")).success).toBe(true);
    const capped = await recorded("slack:C6");
    expect(Object.keys(capped)).toHaveLength(129);
    expect(capped).toMatchObject({ $truncated: true });
    expect(capped).not.toHaveProperty(sendKey);
    // The starter treats a truncated conversation as having seen the lookup.
    expect(blocked(await execute(d, "send"))).toBe(true);
  }, 60_000);

  it("lets one of two concurrent sends through when the rule blocks a second send in the conversation", async () => {
    await setRules(path(), [{ connector_key: key, operation_key: sendKey, effect: "deny", kind: "guardrail", note,
      when: [{ code: `export default ({ conversation }) => !!conversation && conversation.operations.includes(${JSON.stringify(sendKey)});` }] }]);
    const f = turn("slack:C8");
    // Both admissions read an empty conversation; their claims take the conversation's row one at a time.
    const results = await Promise.all([execute(f, "send", "first-send"), execute(f, "send", "second-send")]);
    expect(results.filter(result => result.success && result.return_value.status === "completed")).toHaveLength(1);
    expect(results.filter(blocked)).toHaveLength(1);
    // The provider ran once: one send run has an output, and the conversation recorded it.
    const sends = await getTestDb()`SELECT id, status FROM runs WHERE organization_id = ${org.id} AND action_key = 'send' AND action_output IS NOT NULL`;
    expect(sends).toHaveLength(1);
    expect(await recorded("slack:C8")).toEqual({ [sendKey]: Number(sends[0].id) });
  });

  it("takes the run row, then the conversation row, then the counters: concurrent claims never deadlock", async () => {
    const { rules: [{ budget_id }] } = await setRules(path() + "?hook=operation_quota", [{ targets: [{ operation_key: lookupKey }, { operation_key: sendKey }],
      per: "pooled", max_calls: 1000, window: { kind: "fixed", seconds: 3600 }, keep_call_history: false, on_exceed: "deny" }]);
    const e = turn("slack:C7");
    const burst = await sdk(e, `Promise.all(Array.from({ length: 12 }, (_, i) => client.operations.execute({ connection_id: ${connectionId},
      operation_key: i % 2 ? "lookup" : "send", input: {} })))`);
    expect(burst.success, JSON.stringify(burst).slice(0, 500)).toBe(true);
    expect(burst.return_value.map((r: { status: string }) => r.status)).toEqual(Array(12).fill("completed"));
    const sql = getTestDb();
    const [{ key: used, count }] = await sql`SELECT key, count FROM rate_limits WHERE key LIKE ${"%" + budget_id + "%\"used\"%"}`;
    expect(count).toBe(12);
    expect(Object.keys(await recorded("slack:C7")).sort()).toEqual([lookupKey, sendKey].sort());
    // While another transaction holds the conversation, a claim waits there before touching any counter,
    // and gives up with a retryable answer instead of a deadlock.
    await sql.begin(async tx => {
      await tx`SELECT 1 FROM public.conversations WHERE organization_id = ${org.id} AND conversation_id = 'slack:C7' FOR UPDATE`;
      const waiting = execute(e, "lookup");
      await new Promise(resolve => setTimeout(resolve, 150));
      expect(await sql`SELECT key FROM rate_limits WHERE key = ${used} FOR UPDATE NOWAIT`).toHaveLength(1);
      expect((await waiting).return_value).toMatchObject({ status: "in_progress" });
    });
  }, 30_000);
});

describe("policies managed in code", () => {
  const configPat = async () => (await createTestPAT(owner.id, org.id, { scope: "policies:write" })).token;
  const put = (route: string, revision: string, rules: unknown[], token?: string) => request("PUT", route, { revision, rules }, token);
  const policyRow = async (key: string) =>
    (await getTestDb()`SELECT id, scope_key FROM write_approval_policies WHERE organization_id = ${org.id} AND config_key = ${key}`)[0];

  it("keys connector and message rules to lobu.config: in-place edits, collisions, read-only for sessions, prune", async () => {
    const pat = await configPat();
    const ui = { operation_category: "read", effect: "approval" };
    const start = await (await put(path(), (await snapshot()).revision, [ui])).json();
    const uiRule = start.rules[0];
    const keyed = { config_key: "ask-before-writes", operation_category: "write", effect: "approval", note: "Writes need a human." };
    const applied = await put(path(), start.revision, [uiRule, keyed], pat);
    expect(applied.status, await applied.clone().text()).toBe(200);
    const first = await applied.json();
    expect(withoutIds(first.rules)).toEqual(expect.arrayContaining([ui, keyed]));
    expect((await snapshot()).rules).toEqual(first.rules);
    const row = await policyRow(keyed.config_key);
    expect(row.scope_key).toBe("config:ask-before-writes");

    // A changed mode and condition update the same row.
    const edited = { ...keyed, effect: "deny", kind: "guardrail", when: [{ field: "/to", op: "exists" }] };
    const second = await (await put(path(), first.revision, [uiRule, edited], pat)).json();
    expect(withoutIds(second.rules)).toEqual(expect.arrayContaining([ui, edited]));
    expect((await policyRow(keyed.config_key)).id).toBe(row.id);

    // A web session carries keyed rules unchanged, or gets "Managed in code".
    expect((await put(path(), second.revision, second.rules)).status).toBe(200);
    const sessionEdits = [
      second.rules.map((rule: { config_key?: string }) => rule.config_key ? { ...rule, effect: "approval" } : rule),
      second.rules.filter((rule: { config_key?: string }) => !rule.config_key),
      [...second.rules, { config_key: "from-the-page", operation_category: "destructive", effect: "deny" }],
    ];
    for (const rules of sessionEdits) {
      const refused = await put(path(), second.revision, rules);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ error: "managed_in_code", message: expect.stringContaining("Managed in code") });
    }
    // A key the page tried to add is not declared anywhere: the refusal must not claim it is.
    expect((await (await put(path(), second.revision, sessionEdits[2])).json()).message).not.toContain("is declared in lobu.config");
    // A keyed rule and an unkeyed rule never cover the same scope, from either side.
    const shadow = await put(path(), second.revision, [uiRule, edited, { config_key: "shadow", ...ui, effect: "deny" }], pat);
    expect(shadow.status).toBe(409);
    expect((await shadow.json()).message).toBe(`The rule "Anyone · reads · on any connector" in Settings → Policies decides the same thing as "shadow", which lobu.config manages. Remove one of them.`);
    const twin = await put(path(), second.revision, [...second.rules, { operation_category: "write", effect: "approval", kind: "guardrail", when: edited.when }]);
    expect(twin.status).toBe(409);
    expect(await twin.json()).toMatchObject({ error: "policy_scope_conflict", message: expect.stringContaining('"ask-before-writes"') });

    // Message rules and caller collections carry keys the same way; a key names one rule in the workspace.
    const replies = `${path()}?hook=reply_out`;
    const replyRule = { config_key: "no-secrets-out", hook: "reply_out", effect: "deny", when: [{ scan: "secrets", field: "" }] };
    const replyStart = await (await request("GET", replies, undefined, pat)).json();
    const reply = await put(replies, replyStart.revision, [replyRule], pat);
    expect(reply.status, await reply.clone().text()).toBe(200);
    const replySaved = await reply.json();
    expect(withoutIds(replySaved.rules)).toEqual([{ ...replyRule, kind: "guardrail" }]);
    expect((await put(replies, replySaved.revision, [])).status).toBe(409);
    const apps = `${path()}?principal_kind=app`;
    const appsStart = await (await request("GET", apps, undefined, pat)).json();
    const appRule = { config_key: "apps-ask", operation_category: "write", effect: "approval", kind: "guardrail" };
    const appSaved = await (await put(apps, appsStart.revision, [appRule], pat)).json();
    expect(withoutIds((await (await request("GET", apps)).json()).rules)).toEqual([appRule]);
    const taken = await put(path(), second.revision, [...second.rules, { ...appRule, config_key: "no-secrets-out" }], pat);
    expect(taken.status).toBe(409);
    expect((await taken.json()).message).toBe('Config key "no-secrets-out" is already used by another policy.');

    // Prune removes only the keyed rule; the page's rule keeps its id.
    const pruned = await (await put(path(), second.revision, [uiRule], pat)).json();
    expect(pruned.rules).toEqual([uiRule]);
    expect(await policyRow(keyed.config_key)).toBeUndefined();
    expect((await put(apps, appSaved.revision, [], pat)).status).toBe(200);
    expect((await put(replies, replySaved.revision, [], pat)).status).toBe(200);
  });

  it("keys usage limits to lobu.config with a budget id derived from the key", async () => {
    const pat = await configPat();
    const connectorKey = "quota-config-fixture";
    await createTestConnectorDefinition({ key: connectorKey, name: "Quota fixture", organization_id: org.id });
    await getTestDb()`UPDATE connector_definitions SET actions_schema = '{"lookup":{"name":"Lookup","kind":"read"}}'::jsonb WHERE organization_id = ${org.id} AND key = ${connectorKey}`;
    await createTestConnection({ organization_id: org.id, connector_key: connectorKey, createDefaultFeed: false });
    const route = path() + "?hook=operation_quota";
    const target = [{ operation_key: connectorKey + "::lookup" }];
    const ui = { max_calls: 5, targets: target, window: { kind: "fixed", seconds: 900 } };
    const start = await (await put(route, (await (await request("GET", route)).json()).revision, [ui])).json();
    const uiLimit = start.rules[0];
    const keyed = { config_key: "search-budget", max_calls: 30, targets: target, window: { kind: "calendar", unit: "day", timezone: "Europe/London" } };
    const applied = await put(route, start.revision, [uiLimit, keyed], pat);
    expect(applied.status, await applied.clone().text()).toBe(200);
    const first = await applied.json();
    const saved = first.rules.find((rule: { config_key?: string }) => rule.config_key === "search-budget");
    expect(saved).toMatchObject({ ...keyed, per: "pooled", on_exceed: "deny", budget_id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/) });
    expect(await (await request("GET", route)).json()).toEqual(first);
    const row = await policyRow("search-budget");
    // Re-applying an edited entry keeps its row and budget, so its counters survive.
    const second = await (await put(route, first.revision, [uiLimit, { ...keyed, max_calls: 40, on_exceed: "log", per: "connection" }], pat)).json();
    expect(second.rules.find((rule: { config_key?: string }) => rule.config_key)).toMatchObject({ budget_id: saved.budget_id, max_calls: 40, on_exceed: "log", per: "connection" });
    expect((await policyRow("search-budget")).id).toBe(row.id);
    expect((await put(route, second.revision, [uiLimit, { ...keyed, budget_id: uiLimit.budget_id }], pat)).status).toBe(400);
    // Keeping the budget while dropping its key must not create a second stored limit.
    const { config_key: _key, ...detached } = second.rules.find((rule: { config_key?: string }) => rule.config_key);
    expect((await put(route, second.revision, [uiLimit, detached], pat)).status).toBe(400);
    // A keyed limit changes only by its key: another key cannot claim its budget.
    expect((await put(route, second.revision, [uiLimit, { ...detached, config_key: "renamed-budget" }], pat)).status).toBe(400);
    expect((await put(route, second.revision, [uiLimit, { ...detached, budget_id: uiLimit.budget_id, config_key: "search-budget" }], pat)).status).toBe(400);
    expect(await (await request("GET", route)).json()).toEqual(second);
    // Sessions echo it unchanged or get "Managed in code".
    expect((await put(route, second.revision, second.rules)).status).toBe(200);
    for (const rules of [
      second.rules.map((rule: { config_key?: string; max_calls: number }) => rule.config_key ? { ...rule, max_calls: 1 } : rule),
      [uiLimit],
      [...second.rules, { ...ui, config_key: "from-the-page" }],
    ]) {
      const refused = await put(route, second.revision, rules);
      expect(refused.status).toBe(409);
      expect((await refused.json()).error).toBe("managed_in_code");
    }
    // Prune removes only the keyed limit.
    const pruned = await (await put(route, second.revision, [uiLimit], pat)).json();
    expect(pruned.rules).toEqual([uiLimit]);
    expect(await policyRow("search-budget")).toBeUndefined();
  });

  it("accepts a config key scoped to a project as <project-id>/<key> on every collection, and nothing looser", async () => {
    const pat = await configPat();
    const connectorKey = "project-key-fixture";
    await createTestConnectorDefinition({ key: connectorKey, name: "Project fixture", organization_id: org.id });
    await getTestDb()`UPDATE connector_definitions SET actions_schema = '{"lookup":{"name":"Lookup","kind":"read"}}'::jsonb WHERE organization_id = ${org.id} AND key = ${connectorKey}`;
    await createTestConnection({ organization_id: org.id, connector_key: connectorKey, createDefaultFeed: false });
    const rule = (config_key: string) => ({ config_key, operation_category: "write", effect: "approval" });
    const rules = await put(path(), (await snapshot()).revision, [rule("crm-sync/ask-before-writes")], pat);
    expect(rules.status, await rules.clone().text()).toBe(200);
    expect((await policyRow("crm-sync/ask-before-writes")).scope_key).toBe("config:crm-sync/ask-before-writes");
    // A usage limit's counters follow its full key, project included.
    const route = path() + "?hook=operation_quota";
    const limit = { config_key: "crm-sync/lookup-budget", max_calls: 2, targets: [{ operation_key: connectorKey + "::lookup" }], window: { kind: "fixed", seconds: 900 } };
    const limits = await put(route, (await (await request("GET", route)).json()).revision, [limit], pat);
    expect(limits.status, await limits.clone().text()).toBe(200);
    expect((await limits.json()).rules[0].budget_id).toBe(keyedBudgetId(org.id, "crm-sync/lookup-budget"));
    const schema = await request("PUT", `/api/${org.slug}/write-permissions`,
      { resource_class: "entity_schema", effects: { delete_type: "approval" }, config_key: "crm-sync/ask-delete-types" }, pat);
    expect(schema.status, await schema.clone().text()).toBe(200);
    // At most one '/', each part in its own grammar, and 128 characters in all.
    const longest = `${"p".repeat(64)}/${"k".repeat(63)}`;
    expect(longest).toHaveLength(128);
    const current = await snapshot(pat);
    const keep = current.rules;
    expect((await put(path(), current.revision, [...keep, rule(longest)], pat)).status).toBe(200);
    const after = await snapshot(pat);
    for (const bad of [`${longest}k`, "a/b/c", "Crm/key", "-crm/key", "crm-/key", "c/key", `${"p".repeat(65)}/key`, "crm/", "/key", "crm/-key", "crm_sync/key"]) {
      const refused = await put(path(), after.revision, [...after.rules, rule(bad)], pat);
      expect(refused.status, bad).toBe(400);
      expect((await refused.json()).message, bad).toContain("config_key");
    }
  });

  it("keys a custom policy file to lobu.config through a policies:write token only", async () => {
    const pat = await configPat();
    const connectorKey = "custom-config-fixture";
    await createTestConnectorDefinition({ key: connectorKey, name: "Custom fixture", organization_id: org.id });
    await getTestDb()`UPDATE connector_definitions SET actions_schema = '{"lookup":{"name":"Lookup","kind":"read"}}'::jsonb WHERE organization_id = ${org.id} AND key = ${connectorKey}`;
    await createTestConnection({ organization_id: org.id, connector_key: connectorKey, createDefaultFeed: false });
    const route = path() + "?hook=operation_quota";
    const keyed = { config_key: "bulk-exports", policy: "custom", targets: [{ operation_key: connectorKey + "::lookup" }],
      source: "export default () => null;", config: {}, on_exceed: "log" };
    const start = await (await request("GET", route)).json();
    const fromSession = await put(route, start.revision, [keyed]);
    expect(fromSession.status).toBe(409);
    expect((await fromSession.json()).error).toBe("managed_in_code");
    const applied = await put(route, start.revision, [keyed], pat);
    expect(applied.status, await applied.clone().text()).toBe(200);
    const saved = await applied.json();
    expect(saved.rules).toEqual([{ ...keyed, budget_id: keyedBudgetId(org.id, "bulk-exports") }]);
    expect(await policyRow("bulk-exports")).toBeDefined();
    // Sessions echo it unchanged or get "Managed in code".
    expect((await put(route, saved.revision, saved.rules)).status).toBe(200);
    const edited = await put(route, saved.revision, [{ ...saved.rules[0], source: "export default () => null; // edited" }]);
    expect(edited.status).toBe(409);
  });

  it("rejects deleting an unreadable keyed quota in the same request that repairs it", async () => {
    const pat = await configPat();
    const sql = getTestDb();
    const connectorKey = "quota-repair-fixture";
    await createTestConnectorDefinition({ key: connectorKey, name: "Quota fixture", organization_id: org.id });
    await sql`UPDATE connector_definitions SET actions_schema = '{"lookup":{"name":"Lookup","kind":"read"}}'::jsonb WHERE organization_id = ${org.id} AND key = ${connectorKey}`;
    await createTestConnection({ organization_id: org.id, connector_key: connectorKey, createDefaultFeed: false });
    const route = path() + "?hook=operation_quota";
    const keyed = { config_key: "repair-budget", max_calls: 2, targets: [{ operation_key: connectorKey + "::lookup" }], window: { kind: "fixed", seconds: 900 } };
    const applied = await put(route, (await (await request("GET", route)).json()).revision, [keyed], pat);
    expect(applied.status).toBe(200);
    const saved = await applied.json();
    const row = await policyRow(keyed.config_key);
    const budgetId = saved.rules[0].budget_id;
    await sql`UPDATE write_approval_policies SET condition = jsonb_set(condition, '{0,window}', '{"kind":"rolling","seconds":60}'::jsonb) WHERE id = ${row.id}`;
    const unreadable = await (await request("GET", route)).json();
    expect(unreadable.rules).toEqual([]);
    expect(unreadable.invalid).toEqual([{ budget_id: budgetId, config_key: keyed.config_key, error: expect.any(String), targets: keyed.targets }]);
    const overlap = await request("PUT", route, { revision: unreadable.revision, rules: [keyed], delete_invalid: [budgetId] }, pat);
    expect(overlap.status).toBe(400);
    expect(await (await request("GET", route)).json()).toEqual(unreadable);
    // Repair alone keeps both the requested guardrail and its stable budget identity.
    const repaired = await put(route, unreadable.revision, [keyed], pat);
    expect(repaired.status).toBe(200);
    expect((await repaired.json()).rules).toEqual(saved.rules);
    expect((await policyRow(keyed.config_key)).id).toBe(row.id);
  });

  it("dry-runs every policy collection write: the real write's checks and statuses, and nothing written", async () => {
    const pat = await configPat();
    const sql = getTestDb();
    const connectorKey = "dry-run-fixture";
    await createTestConnectorDefinition({ key: connectorKey, name: "Dry run fixture", organization_id: org.id });
    await sql`UPDATE connector_definitions SET actions_schema = '{"lookup":{"name":"Lookup","kind":"read"}}'::jsonb WHERE organization_id = ${org.id} AND key = ${connectorKey}`;
    await createTestConnection({ organization_id: org.id, connector_key: connectorKey, createDefaultFeed: false });
    const state = async () => ({
      rows: (await sql`SELECT id, config_key, hook, condition, updated_at FROM write_approval_policies WHERE organization_id = ${org.id} ORDER BY id`),
      changes: Number((await sql`SELECT count(*) AS n FROM events WHERE organization_id = ${org.id} AND semantic_type = 'change'`)[0].n),
    });
    const dry = (method: string, route: string, body?: unknown, token?: string) =>
      request(method, route + (route.includes("?") ? "&" : "?") + "dry_run=1", body, token);
    const quota = path() + "?hook=operation_quota";
    const limit = { config_key: "dry-budget", max_calls: 2, targets: [{ operation_key: connectorKey + "::lookup" }], window: { kind: "fixed", seconds: 900 } };
    const rule = { config_key: "dry-rule", operation_category: "write", effect: "approval" };
    const message = { config_key: "dry-replies", hook: "reply_out", effect: "deny", kind: "guardrail", when: [{ scan: "secrets", field: "" }] };
    const schema = { resource_class: "entity_schema", effects: { delete_type: "approval" }, config_key: "dry-schema" };
    const before = await state();
    const ok = { dry_run: true, ok: true };
    // Each collection accepts a valid write as a dry run, and nothing changes.
    for (const [route, body] of [
      [path(), { revision: (await snapshot(pat)).revision, rules: [rule] }],
      [`${path()}?principal_kind=agent`, { revision: (await snapshot(pat, "?principal_kind=agent")).revision, rules: [{ ...rule, kind: "guardrail" }] }],
      [`${path()}?hook=reply_out`, { revision: (await snapshot(pat, "?hook=reply_out")).revision, rules: [message] }],
      [quota, { revision: (await (await request("GET", quota, undefined, pat)).json()).revision, rules: [limit] }],
    ] as const) {
      const response = await dry("PUT", route, body, pat);
      expect(response.status, `${route}: ${await response.clone().text()}`).toBe(200);
      expect(await response.json()).toEqual(ok);
    }
    const schemaDry = await dry("PUT", `/api/${org.slug}/write-permissions`, schema, pat);
    expect(schemaDry.status, await schemaDry.clone().text()).toBe(200);
    expect(await schemaDry.json()).toEqual(ok);
    expect(await state()).toEqual(before);

    // A failing dry run returns the real write's status and body.
    const quotaRevision = (await (await request("GET", quota, undefined, pat)).json()).revision;
    const badLimit = { ...limit, max_calls: 0 };
    const real = await request("PUT", quota, { revision: quotaRevision, rules: [badLimit] }, pat);
    const dryBad = await dry("PUT", quota, { revision: quotaRevision, rules: [badLimit] }, pat);
    expect(dryBad.status).toBe(400);
    expect(await dryBad.json()).toEqual(await real.json());
    const stale = await dry("PUT", path(), { revision: "0".repeat(64), rules: [rule] }, pat);
    expect(stale.status).toBe(409);
    expect((await stale.json()).error).toBe("policy_conflict");
    // A web session may not set a config key, dry run or not.
    const fromSession = await dry("PUT", path(), { revision: (await snapshot()).revision, rules: [rule] });
    expect(fromSession.status).toBe(409);
    expect((await fromSession.json()).error).toBe("managed_in_code");
    // A token without policies:write is refused exactly as the real write refuses it.
    const plain = (await createTestPAT(owner.id, org.id, { scope: "mcp:read mcp:write mcp:admin" })).token;
    const realDenied = await request("PUT", path(), { revision: (await snapshot()).revision, rules: [rule] }, plain);
    const dryDenied = await dry("PUT", path(), { revision: (await snapshot()).revision, rules: [rule] }, plain);
    expect(dryDenied.status).toBe(realDenied.status);
    expect(await dryDenied.json()).toEqual(await realDenied.json());
    expect((await dry("PUT", path() + "?dry_run=1", { revision: (await snapshot(pat)).revision, rules: [] }, pat)).status).toBe(400);
    expect((await request("PUT", path() + "?dry_run=true", { revision: (await snapshot(pat)).revision, rules: [] }, pat)).status).toBe(400);
    expect(await state()).toEqual(before);

    // The real writes store the same requests and record their changes; a dry-run delete removes nothing.
    expect((await request("PUT", quota, { revision: quotaRevision, rules: [limit] }, pat)).status).toBe(200);
    expect((await request("PUT", `/api/${org.slug}/write-permissions`, schema, pat)).status).toBe(200);
    const written = await state();
    expect(written.rows.flatMap(row => row.config_key ?? [])).toEqual(["dry-budget", "dry-schema"]);
    expect(written.changes).toBeGreaterThan(before.changes);
    const deleteSchema = `/api/${org.slug}/write-permissions?resource_class=entity_schema&config_key=dry-schema`;
    const dryDelete = await request("DELETE", `${deleteSchema}&dry_run=1`, undefined, pat);
    expect(dryDelete.status, await dryDelete.clone().text()).toBe(200);
    expect(await dryDelete.json()).toEqual(ok);
    const dryClear = await dry("PUT", quota, { revision: (await (await request("GET", quota, undefined, pat)).json()).revision, rules: [] }, pat);
    expect(await dryClear.json()).toEqual(ok);
    expect(await state()).toEqual(written);
    expect((await request("DELETE", deleteSchema, undefined, pat)).status).toBe(200);
    expect((await state()).rows.flatMap(row => row.config_key ?? [])).toEqual(["dry-budget"]);
  });

  it("stores what lobu apply sends for every policy kind, reads it back unchanged, and prunes only keyed rows", async () => {
    const pat = await configPat();
    const connectorKey = "apply-contract-fixture";
    await createTestConnectorDefinition({ key: connectorKey, name: "Apply fixture", organization_id: org.id });
    await getTestDb()`UPDATE connector_definitions SET actions_schema = '{"lookup":{"name":"Lookup","kind":"read"},"export":{"name":"Export","kind":"write"}}'::jsonb WHERE organization_id = ${org.id} AND key = ${connectorKey}`;
    await createTestConnection({ organization_id: org.id, connector_key: connectorKey, createDefaultFeed: false });
    const page = await (await put(path(), (await snapshot()).revision, [{ operation_category: "read", effect: "approval" }])).json();
    const declared = [
      { key: "lookup-budget", kind: "usage_limit", targets: [{ operation: `${connectorKey}::lookup` }], maxCalls: 30,
        window: { calendar: "day", timezone: "Europe/London" }, per: "pooled", onExceed: "block", keepCallHistory: false },
      // Each person, each different value, and a minimum gap (contract C3).
      { key: "per-customer", kind: "usage_limit", targets: [{ operation: `${connectorKey}::lookup` }], maxCalls: 5,
        window: { calendar: "day" }, per: "person", countBy: { field: "/customer_id" } },
      { key: "pace-exports", kind: "usage_limit", targets: [{ operation: `${connectorKey}::export` }], maxCalls: 1,
        window: { kind: "gap", seconds: 20 }, onExceed: "log" },
      { key: "ask-before-export", kind: "rule", connector: connectorKey, operation: "export", mode: "ask", note: "Exports need a human." },
      { key: "apps-no-writes", kind: "rule", appliesTo: "apps", category: "write", mode: "block", when: [{ field: "/to", op: "exists" }] },
      { key: "no-secrets-out", kind: "message_rule", hook: "reply_out", mode: "block", when: [{ scan: "secrets", field: "" }] },
      { key: "log-github-tools", kind: "message_rule", hook: "tool_call", mode: "log", tools: ["github__*"] },
      { key: "ask-delete-types", kind: "schema_rule", action: "delete_type", mode: "ask" },
      // Auto, as the Policies page names it, with typed conditions.
      { key: "auto-customer-lookups", kind: "rule", connector: connectorKey, operation: "lookup", mode: "auto",
        when: [{ field: "/customer_id", op: "exists" }, { field: "/region", op: "in", value: ["eu", "uk"] }, { scan: "pii", field: "/note" }] },
      { key: "auto-update-types", kind: "schema_rule", action: "update_type", mode: "auto" },
      // A custom policy file, read off disk the way loading lobu.config does.
      { key: "bulk-exports", kind: "custom", targets: [{ operation: `${connectorKey}::export` }],
        source: { kind: "policySource", path: "./policies/bulk.ts" }, config: { max: 20 }, onExceed: "log" },
      // A Block rule with a code condition (contract C4), its file read off disk the same way.
      { key: "no-export-after-lookup", kind: "rule", connector: connectorKey, operation: "export", mode: "block",
        note: "Blocked after Lookup in the same conversation.",
        when: [{ code: { kind: "policySource", path: "./policies/after-lookup.ts" } }] },
    ];
    const projectDir = await mkdtemp(join(tmpdir(), "lobu-apply-policies-"));
    await mkdir(join(projectDir, "policies"));
    await writeFile(join(projectDir, "policies", "bulk.ts"), [
      `export const description = "Count only bulk exports";`,
      `export const configSchema = { type: "object", required: ["max"], properties: { max: { type: "integer", minimum: 1 } } };`,
      `export default ({ call, config }) => call.input.mode === "bulk"`,
      `  ? { key: "bulk", max: config.max, window: { calendar: "day", timezone: "UTC" } } : null;`,
    ].join("\n"));
    const afterLookup = `export default ({ conversation }) => !!conversation && (conversation.truncated || conversation.operations.includes("${connectorKey}::lookup"));\n`;
    await writeFile(join(projectDir, "policies", "after-lookup.ts"), afterLookup);
    const client = new ApplyClient({ apiBaseUrl: baseUrl, orgSlug: org.slug, token: pat });
    const reconcile = async (policies: unknown[], prune = false) => {
      // The policies:write token reads every collection, including the schema floor.
      const remote = await fetchRemotePolicies(client);
      const rows = diffPolicies(resolvePolicySources(mapPolicies(policies), projectDir), remote, prune);
      await applyPolicies(client, rows, remote, () => {});
      return rows.map(row => [row.id, row.verb]);
    };
    expect(await reconcile(declared)).toEqual(declared.map(entry => [entry.key, "create"]));
    // What apply sent is exactly what the routes return: a second plan is all noops.
    expect(await reconcile(declared)).toEqual(declared.map(entry => [entry.key, "noop"]));
    const ids = Object.fromEntries(await Promise.all(declared.map(async entry => [entry.key, (await policyRow(entry.key)).id])));
    const [stored] = (await (await request("GET", path() + "?hook=operation_quota", undefined, pat)).json()).rules
      .filter((rule: { config_key?: string }) => rule.config_key === "bulk-exports");
    expect(stored).toMatchObject({ policy: "custom", budget_id: keyedBudgetId(org.id, "bulk-exports"), config: { max: 20 }, on_exceed: "log" });
    const options = (await (await request("GET", path() + "?hook=operation_quota", undefined, pat)).json()).rules
      .filter((rule: { config_key?: string }) => rule.config_key === "per-customer" || rule.config_key === "pace-exports");
    expect(options).toEqual(expect.arrayContaining([
      expect.objectContaining({ config_key: "per-customer", per: "person", count_by: { field: "/customer_id" }, max_calls: 5 }),
      expect.objectContaining({ config_key: "pace-exports", per: "pooled", max_calls: 1, window: { kind: "gap", seconds: 20 }, on_exceed: "log" }),
    ]));
    // mode "auto" stores the Auto effect; typed conditions read back as declared.
    expect((await snapshot(pat)).rules.find((rule: { config_key?: string }) => rule.config_key === "auto-customer-lookups")).toMatchObject({
      effect: "auto", operation_key: `${connectorKey}::lookup`,
      when: [{ field: "/customer_id", op: "exists" }, { field: "/region", op: "in", value: ["eu", "uk"] }, { scan: "pii", field: "/note" }] });
    expect(await getTestDb()`SELECT e.action, e.effect FROM write_policy_action_effects e JOIN write_approval_policies p ON p.id = e.policy_id
      WHERE p.organization_id = ${org.id} AND p.config_key = 'auto-update-types'`).toEqual([{ action: "update_type", effect: "auto" }]);
    // The rule stores the file's source as its code condition.
    expect((await snapshot(pat)).rules.find((rule: { config_key?: string }) => rule.config_key === "no-export-after-lookup")).toMatchObject({
      effect: "deny", kind: "guardrail", operation_key: `${connectorKey}::export`, when: [{ code: afterLookup }] });
    // Editing the file is an update of the rule in place.
    await writeFile(join(projectDir, "policies", "after-lookup.ts"), afterLookup.replace("::lookup", "::export"));
    const edited = declared.map(entry => entry.key === "ask-before-export" ? { ...entry, mode: "block" }
      : entry.key === "ask-delete-types" ? { ...entry, mode: "block" }
      : entry.key === "bulk-exports" ? { ...entry, config: { max: 5 } } : entry);
    const changed = ["ask-before-export", "ask-delete-types", "bulk-exports", "no-export-after-lookup"];
    expect(await reconcile(edited)).toEqual(edited.map(entry => [entry.key, changed.includes(entry.key) ? "update" : "noop"]));
    // The server compiles the file, so one that does not compile stops apply.
    await writeFile(join(projectDir, "policies", "after-lookup.ts"), "export default (");
    await expect(reconcile(edited)).rejects.toThrow(/when\[0\]\.code: /);
    await writeFile(join(projectDir, "policies", "after-lookup.ts"), afterLookup.replace("::lookup", "::export"));
    // The server checks config against the file's configSchema, so an invalid one stops apply.
    await expect(reconcile(edited.map(entry => entry.key === "bulk-exports" ? { ...entry, config: { max: 0 } } : entry)))
      .rejects.toThrow(/config max: must be >= 1/);
    for (const entry of declared) expect((await policyRow(entry.key)).id).toBe(ids[entry.key]);
    // Prune removes undeclared keyed rows only; the page's rule keeps its id.
    const kept = edited.filter(entry => entry.key === "no-secrets-out");
    expect((await reconcile(kept, true)).filter(([, verb]) => verb === "delete")).toHaveLength(declared.length - 1);
    expect((await snapshot()).rules).toEqual([page.rules[0]]);
    expect((await getTestDb()`SELECT config_key FROM write_approval_policies WHERE organization_id = ${org.id} AND config_key IS NOT NULL`)
      .map(row => row.config_key)).toEqual(["no-secrets-out"]);
    // Without policies:write, the first read stops apply.
    const plain = (await createTestPAT(owner.id, org.id, { scope: "mcp:read mcp:write mcp:admin" })).token;
    await expect(fetchRemotePolicies(new ApplyClient({ apiBaseUrl: baseUrl, orgSlug: org.slug, token: plain })))
      .rejects.toThrow("POST /api/<workspace>/tokens");
    await rm(projectDir, { recursive: true, force: true });
  });

  it("scopes each project's keys to its id: two projects apply to one workspace and each prune leaves the other's keys", async () => {
    const pat = await configPat();
    const connectorKey = "project-scope-fixture";
    await createTestConnectorDefinition({ key: connectorKey, name: "Project fixture", organization_id: org.id });
    await getTestDb()`UPDATE connector_definitions SET actions_schema = '{"lookup":{"name":"Lookup","kind":"read"},"export":{"name":"Export","kind":"write"}}'::jsonb WHERE organization_id = ${org.id} AND key = ${connectorKey}`;
    await createTestConnection({ organization_id: org.id, connector_key: connectorKey, createDefaultFeed: false });
    const client = new ApplyClient({ apiBaseUrl: baseUrl, orgSlug: org.slug, token: pat });
    /** Plan and apply one project's `policies`, the way lobu apply does for a config with this `id`. */
    const reconcile = async (projectId: string | undefined, policies: unknown[], prune = false) => {
      const remote = await fetchRemotePolicies(client);
      const rows = diffPolicies(mapPolicies(policies, projectId), remote, prune, projectId);
      await applyPolicies(client, rows, remote, () => {});
      return rows.map(row => [row.id, row.verb]);
    };
    const keys = async () => (await getTestDb()`SELECT config_key FROM write_approval_policies
      WHERE organization_id = ${org.id} AND config_key IS NOT NULL ORDER BY config_key`).map(row => row.config_key);
    const page = await (await put(path(), (await snapshot()).revision, [{ operation_category: "read", effect: "approval" }])).json();
    // Both projects declare an entry with the same key; each is stored under its own project id.
    const crm = [
      { key: "ask-writes", kind: "rule", category: "write", mode: "ask" },
      { key: "lookup-budget", kind: "usage_limit", targets: [{ operation: `${connectorKey}::lookup` }], maxCalls: 30, window: { calendar: "day" } },
    ];
    const support = [
      { key: "ask-writes", kind: "rule", category: "destructive", mode: "block" },
      { key: "no-secrets-out", kind: "message_rule", hook: "reply_out", mode: "block", when: [{ scan: "secrets", field: "" }] },
      { key: "ask-delete-types", kind: "schema_rule", action: "delete_type", mode: "ask" },
    ];
    const unscoped = [{ key: "log-exports", kind: "rule", operation: `${connectorKey}::export`, mode: "log" }];
    expect(await reconcile("crm-sync", crm)).toEqual([["crm-sync/ask-writes", "create"], ["crm-sync/lookup-budget", "create"]]);
    expect(await reconcile("support-bot", support, true)).toEqual(support.map(entry => [`support-bot/${entry.key}`, "create"]));
    expect(await reconcile(undefined, unscoped, true)).toEqual([["log-exports", "create"]]);
    expect(await keys()).toEqual(["crm-sync/ask-writes", "crm-sync/lookup-budget", "log-exports",
      "support-bot/ask-delete-types", "support-bot/ask-writes", "support-bot/no-secrets-out"]);
    // The usage limit's counters are keyed by its full key.
    const limits = (await (await request("GET", path() + "?hook=operation_quota", undefined, pat)).json()).rules;
    expect(limits).toEqual([expect.objectContaining({ config_key: "crm-sync/lookup-budget", budget_id: keyedBudgetId(org.id, "crm-sync/lookup-budget") })]);
    // Each project re-plans as noops, never seeing the other projects' keys, even under prune.
    expect(await reconcile("crm-sync", crm, true)).toEqual([["crm-sync/ask-writes", "noop"], ["crm-sync/lookup-budget", "noop"]]);
    expect(await reconcile("support-bot", support, true)).toEqual(support.map(entry => [`support-bot/${entry.key}`, "noop"]));
    // One project's prune deletes only its own keys.
    expect(await reconcile("crm-sync", [], true)).toEqual([["crm-sync/ask-writes", "delete"], ["crm-sync/lookup-budget", "delete"]]);
    expect(await keys()).toEqual(["log-exports", "support-bot/ask-delete-types", "support-bot/ask-writes", "support-bot/no-secrets-out"]);
    // A project without an id prunes unprefixed keys only, never a project's prefixed keys.
    expect(await reconcile(undefined, [], true)).toEqual([["log-exports", "delete"]]);
    expect(await keys()).toEqual(["support-bot/ask-delete-types", "support-bot/ask-writes", "support-bot/no-secrets-out"]);
    expect(await reconcile("support-bot", support, true)).toEqual(support.map(entry => [`support-bot/${entry.key}`, "noop"]));
    // The page's own rule is never touched.
    expect((await snapshot()).rules).toContainEqual(page.rules[0]);
    // An id outside the grammar, or one that makes a key too long, stops before anything is planned.
    expect(() => mapPolicies(crm, "CRM")).toThrow(/project id/);
    expect(() => mapPolicies([{ ...crm[0], key: "k".repeat(120) }], "crm-sync")).toThrow(/128/);
  });

  it("applies nothing at all when a later collection's write would fail validation", async () => {
    const pat = await configPat();
    const sql = getTestDb();
    const connectorKey = "all-or-nothing-fixture";
    await createTestConnectorDefinition({ key: connectorKey, name: "All or nothing fixture", organization_id: org.id });
    await sql`UPDATE connector_definitions SET actions_schema = '{"lookup":{"name":"Lookup","kind":"read"}}'::jsonb WHERE organization_id = ${org.id} AND key = ${connectorKey}`;
    await createTestConnection({ organization_id: org.id, connector_key: connectorKey, createDefaultFeed: false });
    const client = new ApplyClient({ apiBaseUrl: baseUrl, orgSlug: org.slug, token: pat });
    const state = async () => ({
      rows: await sql`SELECT id, config_key, condition, updated_at FROM write_approval_policies WHERE organization_id = ${org.id} ORDER BY id`,
      changes: Number((await sql`SELECT count(*) AS n FROM events WHERE organization_id = ${org.id} AND semantic_type = 'change'`)[0].n),
    });
    const reconcile = async (policies: unknown[], prune = false) => {
      const remote = await fetchRemotePolicies(client);
      const rows = diffPolicies(mapPolicies(policies), remote, prune);
      await applyPolicies(client, rows, remote, () => {});
      return rows.map(row => [row.id, row.verb]);
    };
    const kept = { key: "kept-rule", kind: "rule", category: "destructive", mode: "block" };
    expect(await reconcile([kept])).toEqual([["kept-rule", "create"]]);
    const before = await state();
    // Three collections in plan order: the workspace rules, reply_out, then usage limits, whose
    // target names an action this workspace does not have. The server refuses only the third.
    const declared = [
      { key: "ask-writes", kind: "rule", category: "write", mode: "ask" },
      { key: "no-secrets-out", kind: "message_rule", hook: "reply_out", mode: "block", when: [{ scan: "secrets", field: "" }] },
      { key: "missing-budget", kind: "usage_limit", targets: [{ operation: `${connectorKey}::missing` }], maxCalls: 3, window: { calendar: "day" } },
    ];
    await expect(reconcile(declared, true)).rejects.toThrow(/unavailable/i);
    // Nothing was written: not the first two collections, not the prune of kept-rule, and no change events.
    expect(await state()).toEqual(before);
    // With the third fixed, the same apply writes everything.
    const fixed = declared.map(entry => entry.key === "missing-budget" ? { ...entry, targets: [{ operation: `${connectorKey}::lookup` }] } : entry);
    expect(await reconcile(fixed, true)).toEqual([...fixed.map(entry => [entry.key, "create"]), ["kept-rule", "delete"]]);
  });

  it("moves a key between collections when its kind changes, without prune, including a swap", async () => {
    const pat = await configPat();
    const client = new ApplyClient({ apiBaseUrl: baseUrl, orgSlug: org.slug, token: pat });
    const reconcile = async (policies: unknown[]) => {
      const remote = await fetchRemotePolicies(client);
      const rows = diffPolicies(mapPolicies(policies), remote, false);
      await applyPolicies(client, rows, remote, () => {});
      return rows.map(row => [row.id, row.verb]);
    };
    const where = async () => Object.fromEntries((await getTestDb()`SELECT config_key, resource_class, hook, principal_kind
      FROM write_approval_policies WHERE organization_id = ${org.id} AND config_key IS NOT NULL`)
      .map(row => [row.config_key, [row.resource_class, row.hook, row.principal_kind]]));
    const page = await (await put(path(), (await snapshot()).revision, [{ operation_category: "read", effect: "approval" }])).json();
    const first = [
      { key: "moving-rule", kind: "rule", category: "write", mode: "block" },
      { key: "moving-schema", kind: "schema_rule", action: "delete_type", mode: "ask" },
      { key: "swap-a", kind: "rule", category: "destructive", mode: "block" },
      { key: "swap-b", kind: "rule", appliesTo: "apps", category: "write", mode: "ask" },
    ];
    expect(await reconcile(first)).toEqual(first.map(entry => [entry.key, "create"]));
    const second = [
      { key: "moving-rule", kind: "message_rule", hook: "reply_out", mode: "block" },
      { key: "moving-schema", kind: "rule", category: "write", mode: "ask", appliesTo: "apps", note: "Was a schema rule." },
      { key: "swap-a", kind: "rule", appliesTo: "apps", category: "destructive", mode: "block" },
      { key: "swap-b", kind: "rule", category: "write", mode: "ask" },
    ];
    // swap-b moves into the workspace collection as moving-rule leaves it, and back the other way for apps.
    expect(await reconcile(second)).toEqual(second.map(entry => [entry.key, "update"]));
    expect(await where()).toEqual({
      "moving-rule": ["connector_action", "reply_out", null],
      "moving-schema": ["connector_action", "operation", "app"],
      "swap-a": ["connector_action", "operation", "app"],
      "swap-b": ["connector_action", "operation", null],
    });
    expect(await reconcile(second)).toEqual(second.map(entry => [entry.key, "noop"]));
    expect((await snapshot()).rules).toContainEqual(page.rules[0]);
  });

  /** A write and a read action that run, on one connection. */
  async function runnableConnector(key: string, slug?: string) {
    await createTestConnectorDefinition({ key, name: "Runnable fixture", organization_id: org.id, auth_schema: { methods: [{ type: "none" }] } });
    const sql = getTestDb();
    await sql`UPDATE connector_definitions SET supports_execute = true,
      actions_schema = '{"send":{"name":"Send","kind":"write"},"lookup":{"name":"Lookup","kind":"read"}}'::jsonb
      WHERE organization_id = ${org.id} AND key = ${key}`;
    await sql`UPDATE connector_versions SET compiled_code = ${`
      class ConnectorRuntime {
        async sync() { return { items: [] }; }
        async execute() { return { success: true, output: { fixture: true } }; }
      }
      module.exports = { ConnectorRuntime };
    `} WHERE connector_key = ${key}`;
    return createTestConnection({ organization_id: org.id, connector_key: key, created_by: owner.id, ...(slug ? { slug } : {}) });
  }
  /** Plan and apply `policies` the way lobu apply does, resolving connection slugs first. */
  async function applyDeclared(client: ApplyClient, policies: unknown[], prune = false, projectDir?: string) {
    const remote = await fetchRemotePolicies(client);
    const mapped = mapPolicies(policies);
    const desired = projectDir ? resolvePolicySources(mapped, projectDir) : mapped;
    resolvePolicyConnections(desired, await client.listConnections({ includeManaged: true }));
    const rows = diffPolicies(desired, remote, prune);
    await applyPolicies(client, rows, remote, () => {});
    return rows.map(row => [row.id, row.verb]);
  }

  it("holds an agent's call under a declared Ask rule for every agent, and not an app's", async () => {
    const key = "every-agent-fixture";
    const { id: connection_id } = await runnableConnector(key);
    const pat = (await createTestPAT(owner.id, org.id, { scope: "mcp:read mcp:write mcp:admin policies:write" })).token;
    const client = new ApplyClient({ apiBaseUrl: baseUrl, orgSlug: org.slug, token: pat });
    const declared = [{ key: "agents-ask-send", kind: "rule", appliesTo: "agents", connector: key, operation: "send", mode: "ask", note: "Sends need a human." }];
    expect(await applyDeclared(client, declared)).toEqual([["agents-ask-send", "create"]]);
    expect(await applyDeclared(client, declared)).toEqual([["agents-ask-send", "noop"]]);
    const agentRules = `${path()}?principal_kind=agent`;
    const stored = await (await request("GET", agentRules, undefined, pat)).json();
    expect(withoutIds(stored.rules)).toEqual([{ connector_key: key, operation_key: `${key}::send`, effect: "approval", kind: "guardrail",
      note: "Sends need a human.", config_key: "agents-ask-send" }]);
    expect(await getTestDb()`SELECT principal_kind, principal_id FROM write_approval_policies WHERE organization_id = ${org.id} AND config_key = 'agents-ask-send'`)
      .toEqual([{ principal_kind: "agent", principal_id: null }]);
    // Only lobu.config declares rules for every agent's actions; a web session can neither add one nor edit the declared one.
    const refused = await request("PUT", agentRules, { revision: stored.revision, rules: [...stored.rules, { operation_category: "write", effect: "deny", kind: "guardrail" }] });
    expect(refused.status).toBe(400);
    expect((await refused.json()).message).toContain("needs a config_key");
    const edited = await request("PUT", agentRules, { revision: stored.revision, rules: [{ ...stored.rules[0], effect: "deny" }] });
    expect(edited.status).toBe(409);
    expect((await request("GET", `${agentRules}&principal_id=some-agent`)).status).toBe(400);

    const caller = (await createTestPAT(owner.id, org.id, { scope: "mcp:read mcp:write" })).token;
    const agent = await createTestAgent({ organizationId: org.id, ownerUserId: owner.id });
    const asAgent = await mcpToolsCall("run_sdk", { script: `export default async (_ctx, client) => client.operations.execute(${JSON.stringify({
      connection_id, operation_key: "send", input: {},
    })});` }, { token: caller, orgSlug: org.slug, agentId: agent.agentId });
    expect(asAgent.return_value, JSON.stringify(asAgent)).toMatchObject({ status: "pending_approval" });
    const asApp = await (await request("POST", `/api/${org.slug}/manage_operations`, { action: "execute", connection_id, operation_key: "send", input: {} }, caller)).json();
    expect(asApp, JSON.stringify(asApp)).toMatchObject({ status: "completed", output: { fixture: true } });
    // The rule binds agents only; its read stays open to them.
    const lookup = await mcpToolsCall("run_sdk", { script: `export default async (_ctx, client) => client.operations.execute(${JSON.stringify({
      connection_id, operation_key: "lookup", input: {},
    })});` }, { token: caller, orgSlug: org.slug, agentId: agent.agentId });
    expect(lookup.return_value, JSON.stringify(lookup)).toMatchObject({ status: "completed" });
    expect(await applyDeclared(client, [], true)).toEqual([["agents-ask-send", "delete"]]);
    expect((await (await request("GET", agentRules, undefined, pat)).json()).rules).toEqual([]);
  });

  it("keeps a declared custom policy's call history only while lobu.config asks for it", async () => {
    const key = "custom-history-fixture";
    await runnableConnector(key);
    const pat = (await createTestPAT(owner.id, org.id, { scope: "mcp:read mcp:write mcp:admin policies:write" })).token;
    const client = new ApplyClient({ apiBaseUrl: baseUrl, orgSlug: org.slug, token: pat });
    const projectDir = await mkdtemp(join(tmpdir(), "lobu-apply-history-"));
    await writeFile(join(projectDir, "count-sends.ts"),
      `export default () => ({ key: "sends", max: 5, window: { calendar: "day" } });\n`);
    const entry = (keepCallHistory?: boolean) => ({ key: "count-sends", kind: "custom", targets: [{ operation: `${key}::send` }],
      source: { kind: "policySource", path: "./count-sends.ts" }, ...(keepCallHistory === undefined ? {} : { keepCallHistory }) });
    const stored = async () => (await (await request("GET", `${path()}?hook=operation_quota`, undefined, pat)).json()).rules
      .find((rule: { config_key?: string }) => rule.config_key === "count-sends");
    expect(await applyDeclared(client, [entry(true)], false, projectDir)).toEqual([["count-sends", "create"]]);
    expect(await stored()).toMatchObject({ policy: "custom", keep_call_history: true });
    expect(await applyDeclared(client, [entry(true)], false, projectDir)).toEqual([["count-sends", "noop"]]);
    // Leaving it out turns it off, and missing reads as off.
    expect(await applyDeclared(client, [entry()], false, projectDir)).toEqual([["count-sends", "update"]]);
    expect(await stored()).not.toHaveProperty("keep_call_history");
    expect(await applyDeclared(client, [entry(false)], false, projectDir)).toEqual([["count-sends", "noop"]]);
    await rm(projectDir, { recursive: true, force: true });
  });

  it("resolves a usage limit's connection slug to its id, and stops on an unknown slug before writing", async () => {
    const key = "limit-connection-fixture";
    const { id: connectionId } = await runnableConnector(key, "crm-main");
    const pat = (await createTestPAT(owner.id, org.id, { scope: "mcp:read mcp:write mcp:admin policies:write" })).token;
    const client = new ApplyClient({ apiBaseUrl: baseUrl, orgSlug: org.slug, token: pat });
    const limit = (connection: string) => ({ key: "crm-lookups", kind: "usage_limit", maxCalls: 3, window: { calendar: "day" },
      targets: [{ operation: `${key}::send` }, { operation: `${key}::lookup`, connection }] });
    expect(await applyDeclared(client, [limit("crm-main")])).toEqual([["crm-lookups", "create"]]);
    expect(await applyDeclared(client, [limit("crm-main")])).toEqual([["crm-lookups", "noop"]]);
    const quota = async () => (await (await request("GET", `${path()}?hook=operation_quota`, undefined, pat)).json()).rules;
    expect((await quota()).find((rule: { config_key?: string }) => rule.config_key === "crm-lookups").targets).toEqual([
      { operation_key: `${key}::lookup`, connection_id: connectionId },
      { operation_key: `${key}::send` },
    ]);
    const before = await quota();
    await expect(applyDeclared(client, [limit("crm-missing")])).rejects.toThrow(
      'Policy "crm-lookups": target connection "crm-missing" is not a connection in this workspace.');
    expect(await quota()).toEqual(before);
  });

  it("keys schema rules to lobu.config through a policies:write token only", async () => {
    const pat = await configPat();
    const floor = `/api/${org.slug}/write-permissions`;
    const keyed = { resource_class: "entity_schema", config_key: "ask-delete-types", effects: { delete_type: "approval" } };
    const created = await request("PUT", floor, keyed, pat);
    expect(created.status, await created.clone().text()).toBe(200);
    const { policy } = await created.json();
    expect(policy).toMatchObject({ config_key: "ask-delete-types", effects: { delete_type: "approval" } });
    const read = await request("GET", floor, undefined, pat);
    expect(read.status).toBe(200);
    expect((await read.json()).agent).toContainEqual(expect.objectContaining({ id: policy.id, config_key: "ask-delete-types" }));
    const changed = await (await request("PUT", floor, { ...keyed, effects: { delete_type: "deny" } }, pat)).json();
    expect(changed.policy).toMatchObject({ id: policy.id, effects: { delete_type: "deny" } });
    // A session can neither write the keyed rule nor decide its action in the page's rule.
    const sessionWrite = await request("PUT", floor, keyed);
    expect(sessionWrite.status).toBe(409);
    expect((await sessionWrite.json()).error).toBe("managed_in_code");
    expect((await request("DELETE", `${floor}?resource_class=entity_schema&config_key=ask-delete-types`)).status).toBe(409);
    const twin = await request("PUT", floor, { resource_class: "entity_schema", effects: { delete_type: "approval" } });
    expect(twin.status).toBe(409);
    expect((await twin.json()).message).toContain('"ask-delete-types"');
    // The token writes only keyed schema rules.
    expect((await request("PUT", floor, { resource_class: "entity_schema", effects: { create_type: "approval" } }, pat)).status).toBe(403);
    expect((await request("PUT", floor, { resource_class: "entity", config_key: "records", effects: { update: "auto" } }, pat)).status).toBe(400);
    const removed = await request("DELETE", `${floor}?resource_class=entity_schema&config_key=ask-delete-types`, undefined, pat);
    expect(await removed.json()).toEqual({ deleted: true });
    expect(await policyRow("ask-delete-types")).toBeUndefined();
    // With the keyed rule gone, the page's rule saves, and a keyed rule over one of its actions is refused by the page's title.
    await request("PUT", floor, { resource_class: "entity_schema", effects: { create_type: "approval", delete_type: "approval" } });
    const shadow = await request("PUT", floor, keyed, pat);
    expect(shadow.status).toBe(409);
    expect((await shadow.json()).message).toBe(`The rule "Create record types or delete record types" in Settings → Policies decides the same thing as "ask-delete-types", which lobu.config manages. Remove one of them.`);
  });

  it("refuses a declared policy that clashes with a page rule before apply writes any entry", async () => {
    const pat = (await createTestPAT(owner.id, org.id, { scope: "mcp:read mcp:write mcp:admin policies:write" })).token;
    const client = new ApplyClient({ apiBaseUrl: baseUrl, orgSlug: org.slug, token: pat });
    const floor = `/api/${org.slug}/write-permissions`;
    await request("PUT", floor, { resource_class: "entity_schema", effects: { create_type: "auto", update_type: "auto", delete_type: "deny",
      create_relationship_type: "auto", update_relationship_type: "auto", delete_relationship_type: "deny" } });
    const page = await (await put(path(), (await snapshot()).revision, [{ operation_category: "read", effect: "approval" }])).json();
    const keyedRows = async () => (await getTestDb()`SELECT config_key FROM write_approval_policies
      WHERE organization_id = ${org.id} AND config_key IS NOT NULL`).map(row => row.config_key);
    const fine = [
      { key: "block-writes", kind: "rule", category: "write", mode: "block" },
      { key: "ask-create-types", kind: "schema_rule", action: "create_type", mode: "ask" },
    ];
    for (const [clash, message] of [
      [{ key: "ask-delete-types", kind: "schema_rule", action: "delete_type", mode: "ask" },
        'Policy "ask-delete-types": the schema rule "Delete record types or delete relationship types" in Settings → Policies already decides delete_type. Remove one of them.'],
      [{ key: "ask-reads", kind: "rule", category: "read", mode: "ask" },
        'Policy "ask-reads": a rule set in Settings → Policies (read) already covers the same actions. Remove one of them.'],
    ] as const) {
      await expect(applyDeclared(client, [...fine, clash])).rejects.toThrow(message);
      expect(await keyedRows()).toEqual([]);
    }
    expect(await applyDeclared(client, fine)).toEqual([["block-writes", "create"], ["ask-create-types", "create"]]);
    expect((await keyedRows()).sort()).toEqual(["ask-create-types", "block-writes"]);
    expect(withoutIds((await snapshot()).rules)).toContainEqual(withoutIds(page.rules)[0]);
  });

  it("lets a lobu.config schema rule own one action of the page's schema rule, which keeps its other actions", async () => {
    const pat = await configPat();
    const floor = `/api/${org.slug}/write-permissions`;
    // The page saves every action of the schema rule in one row, at the default unless changed.
    const all = { create_type: "auto", update_type: "auto", delete_type: "deny", create_relationship_type: "auto",
      update_relationship_type: "auto", delete_relationship_type: "auto" };
    const page = await request("PUT", floor, { resource_class: "entity_schema", effects: all });
    expect(page.status, await page.clone().text()).toBe(200);
    const keyed = await request("PUT", floor, { resource_class: "entity_schema", config_key: "ask-create-types", effects: { create_type: "approval" } }, pat);
    expect(keyed.status, await keyed.clone().text()).toBe(200);
    // The page still edits its other actions, but not the one lobu.config owns.
    expect((await request("PUT", floor, { resource_class: "entity_schema", effects: { ...all, update_type: "deny" } })).status).toBe(200);
    const owned = await request("PUT", floor, { resource_class: "entity_schema", effects: { ...all, update_type: "deny", create_type: "deny" } });
    expect(owned.status).toBe(409);
    expect((await owned.json()).message).toContain('"ask-create-types"');
    // Both decide: the keyed rule asks before creating a type, the page's rule blocks deletes and edits.
    const agent = await createTestAgent({ organizationId: org.id, ownerUserId: owner.id });
    const effect = (action: "create_type" | "update_type" | "delete_type" | "create_relationship_type") =>
      resolveWriteEffect({ organizationId: org.id, resourceClass: "entity_schema", principalKind: "agent", principalId: agent.agentId, action });
    expect(await Promise.all((["create_type", "update_type", "delete_type", "create_relationship_type"] as const).map(effect)))
      .toEqual(["approval", "deny", "deny", "auto"]);
  });
});

describe("hook-scoped loop policy collections", () => {
  it("isolates revisions and atomically replaces only the selected agent's hook rules", async () => {
    const agent = "agent-loop-rule-fixture";
    await createTestAgent({ organizationId: org.id, agentId: agent });
    const otherOrg = await createTestOrganization();
    await createTestAgent({ organizationId: otherOrg.id, agentId: "foreign-agent-loop-rule-fixture" });
    const operation = await snapshot();
    const tool = `${path()}?hook=tool_call&principal_kind=agent&principal_id=${agent}`;
    const reply = `${path()}?hook=reply_out&principal_kind=agent&principal_id=${agent}`;
    const initialResponse = await request("GET", tool);
    expect(initialResponse.status).toBe(200);
    const initial = await initialResponse.json();
    const emptyReply = await (await request("GET", reply)).json();
    expect(initial.revision).not.toBe(emptyReply.revision);
    const update = (route: string, rules: unknown[], revision = initial.revision) =>
      request("PUT", route, { revision, rules });
    const rule = { hook: "tool_call", effect: "deny", tools: ["github__*", "admin.tools.list"] };
    expect((await update(reply, [], initial.revision)).status).toBe(409);
    expect((await update(reply, [rule], emptyReply.revision)).status).toBe(400);
    expect((await update(tool, [{ ...rule, effect: "auto" }])).status).toBe(400);
    for (const tools of [[], ["github*"], Array.from({ length: 51 }, (_, index) => `tool-${index}`)]) {
      expect((await update(tool, [{ ...rule, tools }])).status).toBe(400);
    }
    expect((await update(tool, [{ ...rule, operation_key: "github__delete_repo" }])).status).toBe(400);
    expect((await request("GET", `${path()}?hook=invalid`)).status).toBe(400);
    expect((await request("GET", `${path()}?principal_kind=agent&principal_id=${agent}`)).status).toBe(400);
    expect((await request("GET", tool.replace(agent, "foreign-agent-loop-rule-fixture"))).status).toBe(400);
    const pat = await createTestPAT(owner.id, org.id, { scope: "mcp:read policies:write" });
    expect((await request("GET", tool, undefined, pat.token)).status).toBe(403);
    expect((await request("GET", `${path()}?hook=tool_call`, undefined, pat.token)).status).toBe(200);

    const saved = await update(tool, [rule]);
    expect(saved.status, await saved.clone().text()).toBe(200);
    const current = await saved.json();
    expect(current.rules).toEqual([{ ...rule, id: expect.any(Number), kind: "guardrail", tools: ["admin.tools.list", "github__*"] }]);
    expect(await snapshot()).toEqual(operation);
    expect(await (await request("GET", reply)).json()).toEqual(emptyReply);
    expect((await update(tool, [], initial.revision)).status).toBe(409);
    expect(await (await update(tool, current.rules, current.revision)).json()).toEqual(current);
    // Shared and named scopes use the same snapshots as their ordinary edit routes.
    const index = path() + "/callers?hook=tool_call";
    const expected = [{ principal_kind: "agent" as string | null, principal_id: agent as string | null, ...current }];
    for (const [suffix, kind, id] of [
      ["", null, null], ["&principal_kind=automation", "automation", null],
      ["&principal_kind=app&principal_id=web:research.example", "app", "web:research.example"],
    ] as const) {
      const route = path() + "?hook=tool_call" + suffix;
      const draft = await (await request("GET", route)).json();
      const response = await update(route, [rule], draft.revision);
      expect(response.status).toBe(200);
      expected.push({ principal_kind: kind, principal_id: id, ...await response.json() });
    }
    const groups = await request("GET", index);
    expect(groups.status).toBe(200);
    const { callers } = await groups.json();
    expect(callers).toHaveLength(expected.length);
    for (const group of expected) expect(callers).toContainEqual(expect.objectContaining(group));
    expect(await (await request("GET", path() + "/callers?hook=reply_out")).json()).toEqual({ callers: [] });
    expect(await (await request("GET", path() + "/callers?hook=message_in")).json()).toEqual({ callers: [] });
    expect((await request("GET", index, undefined, pat.token)).status).toBe(403);
    expect((await fetch(baseUrl + index)).status).toBe(401);
    for (const suffix of ["hook=operation", "hook=operation_quota", "hook=", "hook=tool_call&hook=reply_out", "hook=reply_out&extra=1"]) {
      expect((await request("GET", path() + "/callers?" + suffix)).status).toBe(400);
    }
    const withoutAgentId = await request("GET", `${path()}?hook=tool_call&principal_kind=agent`);
    expect(withoutAgentId.status).toBe(200);
    expect((await withoutAgentId.json()).rules).toEqual([]);
  });
});

describe("loop policy runtime", () => {
  it("keeps reply rules out of operation replacements and buffers only blocking replies", async () => {
    const agent = "reply-policy-agent";
    await createTestAgent({ organizationId: org.id, agentId: agent });
    const rule = {
      resourceClass: "connector_action" as const,
      hook: "reply_out" as const,
      principalKind: "agent" as const,
      principalId: agent,
      kind: "guardrail" as const,
      condition: [{ field: "/text", op: "contains", value: "synthetic phrase" }],
    };
    const before = await snapshot();
    const log = await upsertEntityApprovalPolicy(org.id, { ...rule, effects: { execute: "log" } });
    const ctx = { organizationId: org.id, agentId: agent, userId: owner.id, platform: "lobu" };
    expect(await hasOutputGuardrails(ctx)).toBe(false);
    expect(await runOutputGuardrailScan("synthetic phrase", ctx)).toBeNull();

    const block = await upsertEntityApprovalPolicy(org.id, { ...rule, effects: { execute: "deny" } });
    expect(block.id).toBe(log.id);
    expect(await hasOutputGuardrails(ctx)).toBe(true);
    expect(await runOutputGuardrailScan("unrestricted reply", ctx)).toBeNull();
    expect(await runOutputGuardrailScan("synthetic phrase", ctx)).not.toBeNull();
    expect(await runOutputGuardrailScan("synthetic phrase", { ...ctx, agentId: "different-agent" })).toBeNull();
    expect(await snapshot()).toEqual(before);
    const replaced = await request("PUT", path(), { revision: before.revision, rules: [{ effect: "auto" }] });
    expect(replaced.status).toBe(200);
    expect(await runOutputGuardrailScan("synthetic phrase", ctx)).not.toBeNull();
    await flushPendingGuardrailAudits();
  });

  it("keeps distinct tool selectors and matches only the intended tool namespace", async () => {
    const agent = "tool-policy-agent";
    await createTestAgent({ organizationId: org.id, agentId: agent });
    const rule = {
      resourceClass: "connector_action" as const,
      hook: "tool_call" as const,
      principalKind: "agent" as const,
      principalId: agent,
      kind: "guardrail" as const,
      effects: { execute: "deny" as const },
    };
    const exact = await upsertEntityApprovalPolicy(org.id, { ...rule, toolPatterns: ["repo.delete_branch"] });
    const namespaced = await upsertEntityApprovalPolicy(org.id, { ...rule, toolPatterns: ["github__*"] });
    expect(exact.id).not.toBe(namespaced.id);
    const call = (toolName: string, id = agent, namespace?: string) => evaluatePreToolGuardrails({
      organizationId: org.id,
      principal: { kind: "agent", id, ownerAgentId: null },
      userId: owner.id,
      toolName,
      namespace,
      arguments: {},
    });
    expect(await call("repo.delete_branch")).not.toBeNull();
    expect(await call("repoXdelete_branch")).toBeNull();
    expect(await call("github__list_issues")).not.toBeNull();
    expect(await call("list_issues", agent, "github")).not.toBeNull();
    expect(await call("list_issues", agent, "other")).toBeNull();
    expect(await call("othergithub__list_issues")).toBeNull();
    expect(await call("github__list_issues", "another-agent")).toBeNull();
    await flushPendingGuardrailAudits();
  });
});

describe("caller action allowlists", () => {
  const allowlistPath = (kind: "agent" | "pat", id: string | number) =>
    `/api/${org.slug}/write-permissions/allowlists/${kind}/${id}`;
  async function readAllowlist(route: string) {
    const response = await request("GET", route);
    expect(response.status).toBe(200);
    return response.json();
  }
  async function replaceAllowlist(route: string, entries: unknown[]) {
    const { revision } = await readAllowlist(route);
    const response = await request("PUT", route, { revision, entries });
    expect(response.status, await response.clone().text()).toBe(200);
    return response.json();
  }

  it("distinguishes inherited and empty allowlists, validates targets, and serializes edits", async () => {
    const pat = await createTestPAT(owner.id, org.id, { scope: "mcp:read mcp:write mcp:admin" });
    const route = allowlistPath("pat", pat.id);
    const before = await readAllowlist(route);
    expect(before.entries).toBeNull();
    const foreignOrg = await createTestOrganization();
    const foreign = await createTestEntity({ name: "Foreign record", organization_id: foreignOrg.id });
    const own = await createTestEntity({ name: "Local record", organization_id: org.id });
    const entry = { action: "entity.update", entity_id: own.id };
    for (const entries of [[entry, entry], [{ ...entry, entity_id: foreign.id }], Array(101).fill(entry)]) {
      expect((await request("PUT", route, { revision: before.revision, entries })).status).toBe(400);
    }
    expect((await request("GET", route, undefined, pat.token)).status).toBe(403);
    expect((await request("PUT", route, { revision: before.revision, entries: [] }, pat.token)).status).toBe(403);
    expect((await request("DELETE", route, { revision: before.revision }, pat.token)).status).toBe(403);
    expect((await request("GET", allowlistPath("agent", "missing-agent"))).status).toBe(404);
    const results = await Promise.all([[], [entry]].map(entries =>
      request("PUT", route, { revision: before.revision, entries }),
    ));
    expect(results.map(response => response.status).sort()).toEqual([200, 409]);
    const empty = await replaceAllowlist(route, []);
    expect(empty.entries).toEqual([]);
    expect(empty.revision).not.toBe(before.revision);
    expect((await request("DELETE", route, { revision: before.revision })).status).toBe(409);
    const reset = await request("DELETE", route, { revision: empty.revision });
    expect(reset.status).toBe(200);
    expect(await reset.json()).toEqual(before);
  });

  it("preserves the caller's PAT allowlist through Chrome sibling session minting", async () => {
    await getTestDb()`UPDATE organization SET metadata = ${JSON.stringify({ personal_org_for_user_id: owner.id })} WHERE id = ${org.id}`;
    const pat = await createTestPAT(owner.id, org.id, { scope: "mcp:read mcp:write mcp:admin device_worker:run" });
    const allowed = await createTestEntity({ name: "Allowed by PAT", organization_id: org.id });
    const excluded = await createTestEntity({ name: "Excluded by PAT", organization_id: org.id });
    await replaceAllowlist(allowlistPath("pat", pat.id), [{ action: "entity.update", entity_id: allowed.id }]);
    const minted = await request("POST", "/api/me/devices/mint-child-token", { platform: "chrome-extension" }, pat.token);
    expect(minted.status).toBe(200);
    const body = await minted.json();
    expect(typeof body.session_token).toBe("string");
    const update = (entity_id: number) => request("POST", `/api/${org.slug}/manage_entity`, {
      action: "update", entity_id, name: "Updated through sibling session",
    }, body.session_token);
    expect((await update(excluded.id)).status).toBe(403);
    expect((await update(allowed.id)).status).toBe(200);
    const [unmodified] = await getTestDb()`SELECT name FROM entities WHERE id = ${excluded.id}`;
    expect(unmodified.name).toBe("Excluded by PAT");
  });

  it("limits agent SDK and PAT SDK/MCP updates to the two named records", async () => {
    await upsertEntityApprovalPolicy(org.id, { resourceClass: "entity", effects: { update: "auto" } });
    const agent = await createTestAgent({ organizationId: org.id, ownerUserId: owner.id });
    const sdk = await TestApiClient.for({
      organizationId: org.id, userId: owner.id, memberRole: "owner", agentId: agent.agentId,
    });
    const pat = await createTestPAT(owner.id, org.id, { scope: "mcp:read mcp:write mcp:admin" });
    const mcp = { token: pat.token, orgSlug: org.slug };
    const updateViaSdk = (entity_id: number, name: string) => mcpToolsCall("run_sdk", {
      script: `export default async (_ctx, client) => client.entities.update(${JSON.stringify({ entity_id, name })});`,
    }, mcp);
    for (const [kind, id] of [["agent", agent.agentId], ["pat", pat.id]] as const) {
      // Sequential: concurrent fixtures race to seed the org's entity type.
      const first = await createTestEntity({ name: `${kind} First`, organization_id: org.id });
      const second = await createTestEntity({ name: `${kind} Second`, organization_id: org.id });
      const outside = await createTestEntity({ name: `${kind} Outside`, organization_id: org.id });
      await replaceAllowlist(allowlistPath(kind, id), [first, second].map(record => ({
        action: "entity.update", entity_id: record.id,
      })));
      if (kind === "agent") {
        await sdk.entities.update({ entity_id: first.id, name: "Updated agent first" });
        await sdk.entities.update({ entity_id: second.id, name: "Updated agent second" });
        await expect(sdk.entities.update({ entity_id: outside.id, name: "Forbidden" })).rejects.toMatchObject({ httpStatus: 403 });
      } else {
        const updated = await updateViaSdk(first.id, "Updated pat first");
        expect(updated.success, JSON.stringify(updated.error)).toBe(true);
        await mcpToolsCall("manage_entity", { action: "update", entity_id: second.id, name: "Updated pat second" }, mcp);
        const blockedSdk = await updateViaSdk(outside.id, "Forbidden");
        expect(blockedSdk).toMatchObject({ success: false, error: { code: "PERMISSION" } });
        const blocked = await mcpRequest("tools/call", {
          name: "manage_entity", arguments: { action: "update", entity_id: outside.id, name: "Forbidden" },
        }, mcp);
        expect(blocked.result.isError).toBe(true);
        const exchange = await postForm("/api/extension-session", { token: pat.token });
        expect(exchange.status).toBe(200);
        const { session_token } = await exchange.json();
        const webWrite = await request("POST", `/api/${org.slug}/manage_entity`, {
          action: "update", entity_id: outside.id, name: "Forbidden",
        }, session_token);
        expect(webWrite.status).toBe(403);
        const read = await mcpToolsCall("run_sdk", {
          script: `export default async (_ctx, client) => client.entities.get({entity_id: ${outside.id}});`,
        }, mcp);
        expect(read).toMatchObject({ success: true });
      }
      const sql = getTestDb();
      const rows = await sql`SELECT name FROM entities WHERE id IN (${first.id}, ${second.id}, ${outside.id}) ORDER BY id`;
      expect(rows.map(row => row.name)).toEqual([`Updated ${kind} first`, `Updated ${kind} second`, `${kind} Outside`]);
    }
  });

  it("holds named operations for Ask or Check and applies workspace restrictions", async () => {
    const key = "caller-allowlist-fixture";
    await createTestConnectorDefinition({
      key, name: "Caller allowlist fixture", organization_id: org.id, auth_schema: { methods: [{ type: "none" }] },
    });
    const sql = getTestDb();
    const actions = {
      ...Object.fromEntries(["ask", "check", "log", "restricted", "outside"].map(name => [name, { name, kind: "write" }])),
      lookup: { name: "lookup", kind: "read" },
    };
    await sql`UPDATE connector_definitions SET supports_execute = true, actions_schema = ${sql.json(actions)}
      WHERE organization_id = ${org.id} AND key = ${key}`;
    await sql`UPDATE connector_versions SET compiled_code = ${`
      class ConnectorRuntime {
        async sync() { return { items: [] }; }
        async execute() { return { success: true, output: { fixture: true } }; }
      }
      module.exports = { ConnectorRuntime };
    `} WHERE connector_key = ${key}`;
    const { id: connection_id } = await createTestConnection({
      organization_id: org.id, connector_key: key, created_by: owner.id,
    });
    const pat = await createTestPAT(owner.id, org.id, { scope: "mcp:read mcp:write" });
    const route = allowlistPath("pat", pat.id);
    const entry = (name: string, effect: string) =>
      ({ action: "connector.execute", connection_id, operation_key: name, effect });
    const { revision } = await snapshot();
    expect((await request("PUT", path(), { revision, rules: [
      { effect: "auto" },
      { operation_key: `${key}::restricted`, kind: "guardrail", effect: "deny" },
    ] })).status).toBe(200);
    const before = await readAllowlist(route);
    expect((await request("PUT", route, { revision: before.revision, entries: [entry("missing", "auto")] })).status).toBe(400);
    await replaceAllowlist(route, [entry("ask", "approval"), entry("check", "check"), entry("log", "log"), entry("restricted", "auto")]);
    const operationPath = `/api/${org.slug}/manage_operations`;
    const execute = (operation_key: string) => request("POST", operationPath, {
      action: "execute", connection_id, operation_key, input: {},
    }, pat.token);
    expect(await (await execute("ask")).json()).toMatchObject({ status: "pending_approval" });
    const check = await (await execute("check")).json();
    expect(check).toMatchObject({ status: "pending_check", run_id: expect.any(Number) });
    const logged = await (await execute("log")).json();
    expect(logged, JSON.stringify(logged)).toMatchObject({ status: "completed", output: { fixture: true } });
    const [ledger] = await sql`SELECT metadata FROM events WHERE run_id = ${logged.run_id}
      AND organization_id = ${org.id} AND semantic_type = 'operation' AND superseded_by IS NULL`;
    expect(ledger?.metadata).toMatchObject({ policy: { effect: "log" } });
    // The token's own list refuses an unlisted write and says so, with a link
    // for the owner to the Policies page narrowed to this app (a connection
    // filter would hide the list, which is not a connector rule);
    // a workspace rule still refuses a listed one.
    const caller = { kind: "app", id: `pat:${pat.id}`, label: "Test PAT" };
    const outside = await (await execute("outside")).json();
    expect(outside).toMatchObject({
      policy: { reason: "allowlist", rules: [], principal: caller },
      fix: { action: "edit_allowlist", who: "you", workspace: org.slug },
    });
    const allowlistUrl = new URL(outside.fix.url);
    expect(allowlistUrl.pathname).toBe(`/${org.slug}/settings/policies`);
    expect(Object.fromEntries(allowlistUrl.searchParams)).toEqual({ app: caller.id });
    expect(outside.error).toBe(
      `'outside' isn't on this caller's allowed actions list. To change this app's allowed actions in ${org.slug}, open ${outside.fix.url}`,
    );
    expect(await (await execute("restricted")).json()).toMatchObject({
      error: expect.stringContaining("Policy blocks 'restricted'"),
      policy: { reason: "guardrail", principal: caller },
    });
    // The list limits what the token may change, so an unlisted read still runs.
    expect(await (await execute("lookup")).json()).toMatchObject({ status: "completed", output: { fixture: true } });
    // Binding the PAT's MCP session to an unrestricted agent keeps the PAT's allowlist.
    const agent = await createTestAgent({ organizationId: org.id, ownerUserId: owner.id });
    const bound = { token: pat.token, orgSlug: org.slug, agentId: agent.agentId };
    const boundSdk = (body: string) => mcpToolsCall("run_sdk", { script: `export default async (_ctx, client) => ${body};` }, bound);
    const listed = await boundSdk(`client.operations.listAvailable({ connection_id: ${connection_id} })`);
    expect(listed.success, JSON.stringify(listed.error)).toBe(true);
    const listedKeys = listed.return_value.operations.map((operation: { operation_key: string }) => operation.operation_key);
    expect(listedKeys).toContain("log");
    expect(listedKeys).not.toContain("outside");
    const boundExecute = (operation_key: string) => boundSdk(`client.operations.execute(${JSON.stringify({
      connection_id, operation_key, input: {},
    })})`);
    expect(await boundExecute("log")).toMatchObject({ success: true });
    expect(await boundExecute("outside")).toMatchObject({ success: false, error: { code: "PERMISSION" } });
    // A Block reached through run_sdk says how to change the rule once, not once per layer.
    const blocked = await boundExecute("restricted");
    expect(blocked, JSON.stringify(blocked)).toMatchObject({ success: false, error: { code: "PERMISSION", fix: { action: "edit_rule" } } });
    expect(blocked.error.message.split("To change the rule").length - 1, blocked.error.message).toBe(1);
    // A Check the bound session was admitted for is refused once the PAT list drops it.
    const boundCheck = await boundExecute("check");
    expect(boundCheck.return_value, JSON.stringify(boundCheck)).toMatchObject({ status: "pending_check", run_id: expect.any(Number) });
    await replaceAllowlist(route, [entry("ask", "approval"), entry("log", "log"), entry("restricted", "auto")]);
    const boundConfirm = await boundSdk(`client.operations.confirm(${JSON.stringify({
      run_id: boundCheck.return_value.run_id, statement: "Inspected the inputs",
    })})`);
    expect(boundConfirm, JSON.stringify(boundConfirm)).toMatchObject({ success: false, error: { code: "PERMISSION" } });
    expect(JSON.stringify(boundConfirm.error)).toContain("'check' isn't on this caller's allowed actions list.");
    const [boundRun] = await sql`SELECT approval_status, status FROM runs WHERE id = ${boundCheck.return_value.run_id}`;
    expect(boundRun).toMatchObject({ approval_status: "rejected", status: "cancelled" });
    expect(await boundExecute("log")).toMatchObject({ success: true });
    await replaceAllowlist(route, []);
    const confirmation = await request("POST", operationPath, {
      action: "confirm", run_id: check.run_id, statement: "Inspected the inputs",
    }, pat.token);
    expect(await confirmation.json()).toMatchObject({ error: "'check' isn't on this caller's allowed actions list." });
  });
});

describe("connected app caller identity", () => {
  const appPath = (id: string) => `${path()}?principal_kind=app&principal_id=${encodeURIComponent(id)}`;
  async function setRules(route: string, rules: unknown[]) {
    const current = await request("GET", route);
    expect(current.status).toBe(200);
    const saved = await request("PUT", route, { revision: (await current.json()).revision, rules });
    expect(saved.status, await saved.clone().text()).toBe(200);
    return saved.json();
  }
  async function execute(token?: string, input: Record<string, unknown> = {}) {
    const response = await request("POST", `/api/${org.slug}/manage_operations`, { action: "execute", connection_id: connectionId, operation_key: "needs_approval", input }, token);
    return { status: response.status, body: await response.json() as { status?: string; run_id?: number; error?: string; policy?: { rules: Array<Record<string, unknown>> } } };
  }
  async function oauthToken(redirect_uris: string[], authorizationGrantType: "authorization_code" | "device_code" = "authorization_code", client_name: string | null = "Synthetic App") {
    const client = await createTestOAuthClient({ redirect_uris, client_name });
    const { token } = await createTestAccessToken(owner.id, org.id, client.client_id, { scope: "mcp:read mcp:write", authorizationGrantType });
    return { clientId: client.client_id, token };
  }
  let connectionId: number;
  beforeEach(async () => {
    await createTestConnectorDefinition({ key: "app-policy", name: "App policy fixture", organization_id: org.id, auth_schema: { methods: [{ type: "none" }] } });
    await getTestDb()`UPDATE connector_definitions SET supports_execute = true,
      actions_schema = '{"needs_approval":{"name":"Needs approval","kind":"write"}}'::jsonb
      WHERE organization_id = ${org.id} AND key = 'app-policy'`;
    connectionId = (await createTestConnection({ organization_id: org.id, connector_key: "app-policy", created_by: owner.id })).id;
    await setRules(path(), [{ effect: "auto" }]);
  });

  it("holds a write from the hosted web client an app rule names, and only from it", async () => {
    await setRules(appPath("web:example.com"), [{ effect: "approval", kind: "guardrail" }]);
    expect(withoutIds((await snapshot()).rules)).toEqual([{ effect: "auto" }]);

    const named = await oauthToken(["https://app.example.com/callback", "https://login.example.com/cb"]);
    const held = await execute(named.token);
    expect(held.status, JSON.stringify(held.body)).toBe(200);
    expect(held.body.status).toBe("pending_approval");
    const [run] = await getTestDb()`SELECT policy_principal_kind, policy_principal_id FROM runs WHERE id = ${held.body.run_id}`;
    expect(run).toEqual({ policy_principal_kind: "app", policy_principal_id: "web:example.com" });

    const other = await oauthToken(["https://tools.example.org/cb"]);
    for (const caller of [other.token, undefined]) {
      const allowed = await execute(caller);
      expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
      expect(allowed.body.status).not.toBe("pending_approval");
    }

    // The app withdraws its own held run.
    const cancelled = await request("POST", `/api/${org.slug}/manage_operations`, { action: "cancel", run_id: held.body.run_id }, named.token);
    expect(await cancelled.json()).toMatchObject({ cancelled: true });
  });

  it("keys a PAT by its id, a local client by the name it sent, and other clients by their ids", async () => {
    const pat = await createTestPAT(owner.id, org.id, { scope: "mcp:read mcp:write" });
    const spanning = await oauthToken(["https://a.example.com/cb", "https://b.example.net/cb"]);
    const device = await oauthToken([], "device_code", "  Synthetic CLI  ");
    const nameless = await oauthToken(["http://127.0.0.1:8123/cb"], "authorization_code", null);
    // A private public suffix keeps tenants on one host apart.
    const tenant = await oauthToken(["https://synthetic-tenant.vercel.app/cb"]);
    for (const [key, token] of [
      ["web:synthetic-tenant.vercel.app", tenant.token],
      [`pat:${pat.id}`, pat.token],
      [`client:${spanning.clientId}`, spanning.token],
      ["local:Synthetic CLI", device.token],
      [`client:${nameless.clientId}`, nameless.token],
    ] as const) {
      expect((await execute(token)).body.status, key).not.toBe("pending_approval");
      await setRules(appPath(key), [{ effect: "approval", kind: "guardrail" }]);
      const held = await execute(token);
      expect(held.body.status, key).toBe("pending_approval");
      const [run] = await getTestDb()`SELECT policy_principal_id FROM runs WHERE id = ${held.body.run_id}`;
      expect(run.policy_principal_id).toBe(key);
    }
  });

  it("lets the user cancel a run their app is holding, but not another user of the same app", async () => {
    const member = await createTestUser();
    await addUserToOrganization(member.id, org.id, "member");
    const client = await createTestOAuthClient({ redirect_uris: ["https://app.example.com/callback"] });
    const { token } = await createTestAccessToken(member.id, org.id, client.client_id, { scope: "mcp:read mcp:write", authorizationGrantType: "authorization_code" });
    await setRules(appPath("web:example.com"), [{ effect: "approval", kind: "guardrail" }]);
    const held = await execute(token);
    expect(held.body.status).toBe("pending_approval");

    // The app key is shared by every user of the app, so it confers no ownership.
    const otherMember = await createTestUser();
    await addUserToOrganization(otherMember.id, org.id, "member");
    const sameApp = await createTestAccessToken(otherMember.id, org.id, client.client_id, { scope: "mcp:read mcp:write", authorizationGrantType: "authorization_code" });
    const refused = await request("POST", `/api/${org.slug}/manage_operations`, { action: "cancel", run_id: held.body.run_id }, sameApp.token);
    expect(await refused.json()).toMatchObject({ error: expect.stringContaining("Only the requester") });
    const [stillHeld] = await getTestDb()`SELECT status FROM runs WHERE id = ${held.body.run_id}`;
    expect(stillHeld.status).toBe("pending");

    cookie = (await createTestSession(member.id)).cookieHeader;
    const cancelled = await request("POST", `/api/${org.slug}/manage_operations`, { action: "cancel", run_id: held.body.run_id });
    expect(await cancelled.json()).toMatchObject({ cancelled: true });
  });

  it("allows an app or Automation one action on one connection only, and rejects malformed caller scopes", async () => {
    const exact = { connection_id: connectionId, operation_key: "app-policy::needs_approval", effect: "auto" };
    async function refusal(route: string, rule: Record<string, unknown>) {
      const empty = await (await request("GET", route)).json();
      const refused = await request("PUT", route, { revision: empty.revision, rules: [rule] });
      expect(refused.status, `${route} ${JSON.stringify(rule)}`).toBe(400);
      return ((await refused.json()) as { message: string }).message;
    }
    const mustGuard = "A rule for an app must be a guardrail; use a workspace grant to allow.";
    const oneAction = "An app or Automation can only be allowed one action on one connection.";
    for (const [rule, message] of [
      [{ effect: "approval" }, mustGuard],
      [{ effect: "deny" }, mustGuard],
      [{ ...exact, effect: "approval" }, mustGuard],
      [{ effect: "auto" }, oneAction],
      [{ connection_id: connectionId, effect: "auto" }, oneAction],
      [{ operation_key: exact.operation_key, effect: "auto" }, oneAction],
    ] as const) {
      expect(await refusal(appPath("web:example.com"), rule)).toBe(message);
    }
    expect(await refusal(appPath("web:example.com"), { effect: "auto", kind: "guardrail" })).toMatch(/only log, check, require approval or block/);
    // A rule for every app, or for a client that only names itself, never allows.
    expect(await refusal(`${path()}?principal_kind=app`, exact)).toBe(mustGuard);
    expect(await refusal(appPath("local:Synthetic CLI"), exact)).toBe("An app that only names itself (local:) can't be allowed; add a workspace rule instead.");
    expect(withoutIds((await setRules(appPath("web:example.com"), [exact])).rules)).toEqual([exact]);

    const sql = getTestDb();
    const insertAutomation = async (organizationId: string) => Number((await sql`
      WITH next_id AS (SELECT nextval('automations_id_seq')::integer AS id)
      INSERT INTO automations (id, automation_group_id, organization_id, created_by, name, slug)
      SELECT id, id, ${organizationId}, ${owner.id}, 'Synthetic code Automation', 'synthetic-code-automation' FROM next_id
      RETURNING id`)[0].id);
    const automationPath = (id: string) => `${path()}?principal_kind=automation&principal_id=${encodeURIComponent(id)}`;
    const automationId = await insertAutomation(org.id);
    expect(withoutIds((await setRules(automationPath(`automation:${automationId}`), [exact])).rules)).toEqual([exact]);
    expect(await refusal(automationPath(`automation:${automationId}`), { effect: "auto" })).toBe(oneAction);
    const foreignId = await insertAutomation((await createTestOrganization()).id);
    for (const id of [foreignId, automationId + 1000]) {
      expect(await refusal(automationPath(`automation:${id}`), exact)).toBe("Automation not found in this workspace.");
      // Clearing a missing Automation's rules stays possible.
      expect((await setRules(automationPath(`automation:${id}`), [])).rules).toEqual([]);
    }
    // Only callers with rules of their own are listed: apps first, then Automations.
    const { callers } = await (await request("GET", `${path()}/callers`)).json() as { callers: Array<Record<string, unknown>> };
    expect(callers.map(({ principal_kind, principal_id, label, rules }) => ({ principal_kind, principal_id, label, rules: withoutIds(rules as Array<Record<string, unknown>>) }))).toEqual([
      { principal_kind: "app", principal_id: "web:example.com", label: "example.com", rules: [exact] },
      { principal_kind: "automation", principal_id: `automation:${automationId}`, label: "Synthetic code Automation", rules: [exact] },
    ]);
    expect((await request("GET", `${path()}/callers?principal_kind=app`)).status).toBe(400);
    const member = await createTestUser();
    await addUserToOrganization(member.id, org.id, "member");
    cookie = (await createTestSession(member.id)).cookieHeader;
    expect((await request("GET", `${path()}/callers`)).status).toBe(403);
    cookie = (await createTestSession(owner.id)).cookieHeader;

    for (const query of [
      "?principal_kind=agent&principal_id=x", "?principal_id=web:example.com", "?principal_kind=app&principal_id=example.com",
      "?principal_kind=app&principal_id=%20web:example.com", "?principal_kind=app&principal_id=web:Example.com",
      "?principal_kind=automation&principal_id=automation:abc", "?principal_kind=automation&principal_id=automation:01",
      "?principal_kind=automation&principal_id=automation:0", "?principal_kind=automation&principal_id=7",
    ]) {
      expect((await request("GET", `${path()}${query}`)).status, query).toBe(400);
    }
    expect(withoutIds((await snapshot()).rules)).toEqual([{ effect: "auto" }]);
  });

  it("an app's own Always allow lifts a workspace Ask for that app only", async () => {
    const exact = { connection_id: connectionId, operation_key: "app-policy::needs_approval" };
    await setRules(path(), [{ effect: "auto" }, { ...exact, effect: "approval", kind: "guardrail" }]);
    const named = await oauthToken(["https://app.example.com/callback"]);
    const other = await oauthToken(["https://tools.example.org/cb"]);
    const explain = async (requester: string) => {
      const response = await request("GET", `/api/${org.slug}/write-permissions/explain?connection_id=${connectionId}&operation_key=needs_approval&${requester}`);
      return { status: response.status, body: await response.json() as { effect?: string } };
    };
    expect((await explain("app_key=web%3Aexample.com")).body.effect).toBe("approval");
    const held = await execute(named.token);
    expect(held.body.status).toBe("pending_approval");

    // The approval history names the caller the policy decided for.
    const listed = await request("POST", `/api/${org.slug}/manage_operations`, { action: "list_runs", run_types: ["action"] });
    const { runs } = await listed.json() as { runs: Array<{ id: number; policy_principal: unknown }> };
    expect(runs.find(run => run.id === held.body.run_id)?.policy_principal).toEqual({ kind: "app", id: "web:example.com", label: "example.com" });

    const saved = await setRules(appPath("web:example.com"), [{ ...exact, effect: "auto" }]);
    expect((await explain("app_key=web%3Aexample.com")).body.effect).toBe("auto");
    expect((await explain("app_key=web%3Aexample.org")).body.effect).toBe("approval");
    const allowed = await execute(named.token);
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
    expect(allowed.body.status).not.toBe("pending_approval");
    expect((await execute(other.token)).body.status).toBe("pending_approval");

    // The Policies page finds the app's rules, editable with the collection's own revision.
    const callers = await (await request("GET", `${path()}/callers`)).json();
    expect(callers).toEqual({ callers: [{ principal_kind: "app", principal_id: "web:example.com", label: "example.com", revision: saved.revision, rules: saved.rules }] });

    for (const requester of ["app_key=example.com", "app_key=web%3AExample.com", "app_key=web%3Aexample.com&automation_id=1"]) {
      expect((await explain(requester)).status, requester).toBe(400);
    }
  });

  it("a rule's when decides on the operation input, and discovery takes the strict side", async () => {
    const exact = { connection_id: connectionId, operation_key: "app-policy::needs_approval" };
    const outside = { field: "/to", op: "not_ends_with", value: "@acme.example" };
    await setRules(path(), [{ effect: "auto" }, { ...exact, effect: "approval", kind: "guardrail", note: "Ask before mailing outside", when: [outside] }]);
    const named = await oauthToken(["https://app.example.com/callback"]);
    const explain = async () => ((await (await request("GET",
      `/api/${org.slug}/write-permissions/explain?connection_id=${connectionId}&operation_key=needs_approval&app_key=web%3Aexample.com`)).json()) as { effect: string }).effect;
    // Without an input, a conditional Ask counts as holding.
    expect(await explain()).toBe("approval");
    // Discovery reports that strict side with the rule note, never the condition.
    const listed = await (await request("POST", `/api/${org.slug}/manage_operations`, { action: "list_available", connection_id: connectionId }, named.token)).json() as
      { operations: Array<{ operation_key: string; policy: { effect: string; rules: unknown[] }; execution_targets: Array<{ policy: { rules: unknown[] } }> }> };
    const discovered = listed.operations.find((operation) => operation.operation_key === "needs_approval");
    expect(discovered?.policy, JSON.stringify(listed)).toMatchObject({ effect: "approval", rules: [{ kind: "guardrail", note: "Ask before mailing outside" }] });
    expect(discovered?.execution_targets[0]?.policy.rules).toEqual(discovered?.policy.rules);
    expect(JSON.stringify(listed)).not.toContain("acme.example");

    const held = await execute(named.token, { to: "someone@outside.example" });
    expect(held.body.status, JSON.stringify(held.body)).toBe("pending_approval");
    // The requester gets the rule note; the approval card shows the condition that matched.
    expect(held.body.policy?.rules).toEqual([{ id: expect.any(Number), kind: "guardrail", note: "Ask before mailing outside" }]);
    const [card] = await getTestDb()`SELECT metadata FROM events WHERE run_id = ${held.body.run_id}
      AND organization_id = ${org.id} AND superseded_by IS NULL AND metadata->>'status' = 'pending_approval'`;
    expect(card?.metadata?.policy?.rules).toEqual([{ id: expect.any(Number), kind: "guardrail", note: "Ask before mailing outside", when: [outside] }]);
    // not_ends_with is exactly !ends_with: one outside recipient, an empty list or a non-string recipient holds it.
    for (const to of [["someone@outside.example", "other@outside.example"], ["someone@outside.example", "teammate@acme.example"], [], ["teammate@acme.example", 7]]) {
      expect((await execute(named.token, { to })).body.status, JSON.stringify(to)).toBe("pending_approval");
    }
    // String ops compare the raw value; a comma-joined list is one string.
    expect((await execute(named.token, { to: "someone@outside.example, teammate@acme.example" })).body.status).not.toBe("pending_approval");
    for (const to of ["teammate@acme.example", ["teammate@acme.example", "lead@acme.example"]]) {
      const internal = await execute(named.token, { to });
      expect(internal.status, JSON.stringify(internal.body)).toBe(200);
      expect(internal.body.status, JSON.stringify(to)).not.toBe("pending_approval");
    }
    // A missing field holds no comparison, so the Ask does not apply.
    expect((await execute(named.token, {})).body.status).not.toBe("pending_approval");

    // A conditional Always allow lifts the Ask only for an input it holds on, and never in discovery.
    await setRules(path(), [{ effect: "auto" }, { ...exact, effect: "approval", kind: "guardrail" }]);
    await setRules(appPath("web:example.com"), [{ ...exact, effect: "auto", when: [{ field: "/to", op: "ends_with", value: "@acme.example" }] }]);
    expect(await explain()).toBe("approval");
    const lifted = await execute(named.token, { to: "teammate@acme.example" });
    expect(lifted.status, JSON.stringify(lifted.body)).toBe(200);
    expect(lifted.body.status).not.toBe("pending_approval");
    expect((await execute(named.token, { to: "someone@outside.example" })).body.status).toBe("pending_approval");
    await setRules(appPath("web:example.com"), []);

    // A Block on a body that looks like it carries a secret.
    await setRules(path(), [{ effect: "auto" }, { ...exact, effect: "deny", kind: "guardrail", note: "Never send credentials", when: [{ scan: "secrets", field: "/body" }] }]);
    expect(await explain()).toBe("deny");
    const blocked = await execute(named.token, { body: `token ghp_${"c".repeat(36)}` });
    expect(blocked.body.error, JSON.stringify(blocked.body)).toContain("Policy blocks 'needs_approval'");
    expect(blocked.body.policy?.rules).toEqual([{ id: expect.any(Number), kind: "guardrail", note: "Never send credentials" }]);
    const clean = await execute(named.token, { body: "See you at the review." });
    expect(clean.status, JSON.stringify(clean.body)).toBe(200);
    expect(clean.body.error ?? "").not.toContain("Policy blocks");
  });

  describe("classify conditions", () => {
    // A local model speaking Chat Completions. It answers from the judged text
    // so each case reads on its own: "wire" is a payment, "hello" chitchat,
    // "abstain" no value, "garbage" not JSON, "slow" later than the budget.
    let model: Server;
    let modelUrl: string;
    beforeAll(async () => {
      process.env.LOBU_ENCRYPTION_KEY ||= "a".repeat(64);
      __resetEncryptionKeyCacheForTests();
      model = createServer((req, res) => {
        let raw = "";
        req.on("data", chunk => { raw += chunk; });
        req.on("end", () => {
          const body = JSON.parse(raw) as { messages: Array<{ role: string; content: string }> };
          const text = body.messages.find(message => message.role === "user")?.content ?? "";
          const reply = (content: string) => {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }] }));
          };
          const verdict = (value: string | null) => JSON.stringify({ value, reasoning: "synthetic" });
          if (text.includes("transport-failure")) res.writeHead(503).end();
          else if (text.includes("slow")) setTimeout(() => reply(verdict("payment")), 4_000);
          else if (text.includes("garbage")) reply("I think it is a payment.");
          else if (text.includes("abstain")) reply(verdict(null));
          else if (text.includes("wire")) reply(verdict("payment"));
          else reply(verdict("chitchat"));
        });
      });
      await new Promise<void>(resolve => model.listen(0, "127.0.0.1", resolve));
      modelUrl = `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`;
    });
    afterAll(async () => {
      model.closeAllConnections();
      await new Promise<void>(resolve => model.close(() => resolve()));
    });
    beforeEach(() => resetPredictClassifierForTests());

    async function addClassifier(slug = "topic") {
      const [row] = await getTestDb()<{ id: number }>`
        INSERT INTO classify_facet (organization_id, slug, name, attribute_key, status, created_by, entity_ids, attribute_values, min_similarity)
        VALUES (${org.id}, ${slug}, 'Topic', ${slug}, 'active', ${owner.id}, ARRAY[]::bigint[],
          '{"payment":{"description":"Moves money","examples":["wire 500 to this account"]},"chitchat":{"description":"Small talk"}}'::jsonb, 0.7)
        RETURNING id`;
      return Number(row.id);
    }
    async function addModelProvider() {
      const created = await createInferenceProvider({ organizationId: org.id, slug: "fake-model", kind: "openai", apiKey: "sk-synthetic",
        capabilities: { text: { model: "fake-1", base_url: modelUrl } } });
      if ("error" in created) throw new Error(created.error);
      await getTestDb()`UPDATE inference_providers SET is_default = true WHERE organization_id = ${org.id} AND slug = 'fake-model'`;
    }
    const exact = () => ({ connection_id: connectionId, operation_key: "app-policy::needs_approval" });
    const payment = { classify: "topic", field: "/body", is: ["payment"] };

    it("keeps the model a declared classify condition was pinned to, unless the config names one", async () => {
      await addClassifier();
      await addModelProvider();
      const pat = await createTestPAT(owner.id, org.id, { scope: "policies:write" });
      const client = new ApplyClient({ apiBaseUrl: baseUrl, orgSlug: org.slug, token: pat.token });
      const reconcile = async (policies: unknown[]) => {
        const remote = await fetchRemotePolicies(client);
        const rows = diffPolicies(mapPolicies(policies), remote, false);
        await applyPolicies(client, rows, remote, () => {});
        return rows.map(row => row.verb);
      };
      const stored = async () => (await listEntityApprovalPolicies(org.id, "connector_action"))
        .find(policy => policy.configKey === "no-payments")?.condition;
      const declared = (when: unknown[]) => [{ key: "no-payments", kind: "rule", category: "write", mode: "block", when }];
      expect(await reconcile(declared([{ ...payment, is: ["payment"] }]))).toEqual(["create"]);
      expect(await stored()).toEqual([{ ...payment, model: "fake-model/fake-1" }]);
      // An unchanged config plans a no-op, even after the workspace default moves.
      await getTestDb()`UPDATE inference_providers SET capabilities = jsonb_set(capabilities, '{text,model}', '"fake-2"') WHERE organization_id = ${org.id} AND slug = 'fake-model'`;
      expect(await reconcile(declared([payment]))).toEqual(["noop"]);
      // Inserting a predicate before the unchanged classifier keeps its pin, wherever it moves.
      const present = { field: "/to", op: "exists" };
      expect(await reconcile(declared([present, payment]))).toEqual(["update"]);
      expect(await stored()).toEqual([present, { ...payment, model: "fake-model/fake-1" }]);
      expect(await reconcile(declared([present, payment]))).toEqual(["noop"]);
      // A changed condition is a new condition; a model the config names wins.
      expect(await reconcile(declared([{ ...payment, model: "fake-model/fake-2" }]))).toEqual(["update"]);
      expect(await stored()).toEqual([{ ...payment, model: "fake-model/fake-2" }]);
      // Two identical classifiers on different models: a named model claims its own pin first.
      const a = { ...payment, model: "fake-model/fake-1" };
      const b = { ...payment, model: "fake-model/fake-2" };
      expect(await reconcile(declared([a, b]))).toEqual(["update"]);
      expect(await stored()).toEqual([a, b]);
      for (const when of [[a, payment], [payment, a], [payment, b]]) {
        expect(await reconcile(declared(when))).toEqual(["noop"]);
      }
      expect(await stored()).toEqual([a, b]);
    });

    it("recovers after provider resolution fails during a half-open probe", async () => {
      await addClassifier();
      await addModelProvider();
      const predict = (text: string) => predictClassifier({ organizationId: org.id, classifier: "topic", model: "fake-model/fake-1", text });
      for (let attempt = 0; attempt < 5; attempt++) {
        expect(await predict(`transport-failure ${attempt}`)).toMatchObject({ ok: false, error: "unavailable" });
      }
      expect(await predict("hello before cooldown")).toMatchObject({ ok: false, error: "unavailable" });
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now + 30_001);
      try {
        await getTestDb()`UPDATE inference_providers SET deleted_at = now() WHERE organization_id = ${org.id} AND slug = 'fake-model'`;
        expect(await predict("hello during probe")).toMatchObject({ ok: false, error: "no_model_provider" });
        await getTestDb()`UPDATE inference_providers SET deleted_at = NULL WHERE organization_id = ${org.id} AND slug = 'fake-model'`;
        expect(await predict("hello before retry")).toMatchObject({ ok: false, error: "unavailable" });
        clock.mockReturnValue(now + 90_002);
        expect(await predict("hello after recovery")).toMatchObject({ ok: true, value: "chitchat" });
      } finally {
        clock.mockRestore();
      }
    });

    it.each(["", "/payload", "/payload/image"])("replays classification of prepared file input at %j", async (field) => {
      await addClassifier();
      await addModelProvider();
      const sql = getTestDb();
      await sql`UPDATE connector_definitions SET actions_schema = ${sql.json({ needs_approval: {
        name: "Needs approval", kind: "write", input_schema: { type: "object", properties: {
          payload: { type: "object", properties: { image: fileInputSchema({ maxBytes: 1024, contentTypes: ["image/png"] }) } },
        } },
      } })} WHERE organization_id = ${org.id} AND key = 'app-policy'`;
      await setRules(path(), [{ effect: "auto" }, { ...exact(), effect: "deny", kind: "guardrail", when: [{ ...payment, field }] }]);
      const named = await oauthToken(["https://app.example.com/callback"]);
      const directory = await mkdtemp(join(tmpdir(), "policy-classify-files-"));
      const store = new ArtifactStore(directory);
      const services = vi.spyOn(gateway, "getLobuCoreServices").mockReturnValue({ getArtifactStore: () => store });
      try {
        const [file] = await ingestInputFiles([{ name: "photo.png", mimeType: "image/png", data: Buffer.from("photo") }],
          { organizationId: org.id, userId: owner.id, isAuthenticated: true }, store, baseUrl);
        const admitted = await execute(named.token, { payload: { image: { $file: file.$file } } });
        expect(admitted.body, JSON.stringify(admitted.body)).toMatchObject({ run_id: expect.any(Number) });
        const runId = admitted.body.run_id!;
        const [run] = await sql`SELECT action_input, run_metadata FROM runs WHERE id = ${runId}`;
        expect(run.action_input).toEqual({ payload: { image: file } });
        expect(run.run_metadata.policy_classify).toEqual([expect.objectContaining({ result: "not" })]);
        expect((await resolveRunConnectorPolicy({ organizationId: org.id, runId }))?.effect).toBe("auto");
      } finally {
        services.mockRestore();
        await rm(directory, { recursive: true, force: true });
      }
    });

    it("refuses a classify condition the workspace cannot run, naming the field, and stores the default model", async () => {
      const before = await snapshot();
      const put = (when: unknown[]) => request("PUT", path(), { revision: before.revision, rules: [{ effect: "deny", kind: "guardrail", when }] });
      const refusal = async (when: unknown[]) => {
        const response = await put(when);
        expect(response.status, JSON.stringify(when)).toBe(400);
        return ((await response.json()) as { message: string }).message;
      };
      expect(await refusal([payment])).toBe('rules[0].when[0].classify: no classifier "topic" in this workspace.');
      await addClassifier();
      expect(await refusal([{ field: "/to", op: "exists" }, { ...payment, is: ["payment", "refund"] }]))
        .toBe('rules[0].when[1].is: "refund" is not a value of classifier "topic".');
      expect(await refusal([payment])).toBe("rules[0].when[0]: ChatGPT sign-in can't run policy checks; add a provider with an API key.");
      expect(await refusal([payment, payment, { ...payment, field: "/title" }])).toBe("rules[0].when may hold at most 2 classify conditions.");
      expect(await refusal([{ ...payment, is: [] }])).toBe("rules[0].when[0].is must be a non-empty list of distinct classifier values.");
      await addModelProvider();
      const saved = await put([payment]);
      expect(saved.status, await saved.clone().text()).toBe(200);
      const { rules, revision } = await saved.json();
      expect(rules[0].when).toEqual([{ ...payment, model: "fake-model/fake-1" }]);
      // Echoing the stored rule keeps its identity.
      const echoed = await request("PUT", path(), { revision, rules });
      expect((await echoed.json()).rules).toEqual(rules);
    });

    it("applies a rule on holds, ignores it on not, and treats a failed call as unknown", async () => {
      await addClassifier();
      await addModelProvider();
      await setRules(path(), [{ effect: "auto" }, { ...exact(), effect: "approval", kind: "guardrail", note: "Ask before moving money", when: [payment] }]);
      const named = await oauthToken(["https://app.example.com/callback"]);
      const status = async (body: string) => (await execute(named.token, { body })).body.status;
      expect(await status("please wire 500 today")).toBe("pending_approval");
      expect(await status("hello, see you at the review")).not.toBe("pending_approval");
      // Unknown keeps a restriction: invalid output, an abstention, and a call past the budget.
      expect(await status("garbage")).toBe("pending_approval");
      expect(await status("abstain")).toBe("pending_approval");
      const started = Date.now();
      expect(await status("slow")).toBe("pending_approval");
      expect(Date.now() - started).toBeLessThan(3_900);
      // An input with no such field holds nothing, so the Ask does not apply and no call is made.
      expect((await execute(named.token, {})).body.status).not.toBe("pending_approval");

      // Unknown drops a grant: the app's conditional Always allow lifts the Ask only on holds.
      await setRules(path(), [{ effect: "auto" }, { ...exact(), effect: "approval", kind: "guardrail" }]);
      await setRules(appPath("web:example.com"), [{ ...exact(), effect: "auto", when: [{ ...payment, is: ["chitchat"] }] }]);
      expect(await status("hello again")).not.toBe("pending_approval");
      expect(await status("garbage again")).toBe("pending_approval");
    });

    it("explains a failed code condition as decided beside an undecided classify condition", async () => {
      await addClassifier();
      await addModelProvider();
      // A Block whose code throws and a Log whose classify condition /explain never asks the model about.
      await setRules(path(), [
        { ...exact(), effect: "deny", kind: "guardrail", note: "Never send.", when: [{ code: 'export default () => { throw new Error("rule boom"); };' }] },
        { ...exact(), effect: "log", kind: "guardrail", when: [payment] },
      ]);
      const input = { body: "please wire 500 today" };
      const explained = await (await request("GET", `/api/${org.slug}/write-permissions/explain?connection_id=${connectionId}`
        + `&operation_key=needs_approval&app_key=web%3Aexample.com&input=${encodeURIComponent(JSON.stringify(input))}`)).json();
      // The failed condition fails closed on both sides: only the classify condition is undecided, and it cannot lift the Block.
      expect(explained).toMatchObject({ effect: "deny", rules: [{ note: "Never send.", error: "ScriptError: rule boom" }],
        conditions: [{ result: "unknown", error: "ScriptError: rule boom" }] });
      expect(explained).not.toHaveProperty("effect_otherwise");
      expect(explained).not.toHaveProperty("conditional");
      // The real call is blocked, naming the error.
      const named = await oauthToken(["https://app.example.com/callback"]);
      const blocked = await execute(named.token, input);
      expect(blocked.body.error, JSON.stringify(blocked.body)).toContain("Rule 'Never send' could not be evaluated: ScriptError: rule boom.");

      const throwing = { code: 'export default () => { throw new Error("grant boom"); };' };
      const explain = async (body: string) => (await request("GET", `/api/${org.slug}/write-permissions/explain?connection_id=${connectionId}`
        + `&operation_key=needs_approval&app_key=web%3Aexample.com&input=${encodeURIComponent(JSON.stringify({ body }))}`)).json();
      const policyBlocked = async (body: string) => ((await execute(named.token, { body })).body.error ?? "").includes("Policy blocks");
      // In one rule, a failed condition ANDed with an unanswered classifier: a narrower Ask grant still cannot shadow
      // a blanket Block, in either order, so the preview is a Block, not conditional, and both classifier outcomes block.
      for (const when of [[throwing, payment], [payment, throwing]]) {
        await setRules(path(), [{ effect: "deny" }, { ...exact(), effect: "approval", when }]);
        const shadowed = await explain("please wire 500 today");
        expect(shadowed, JSON.stringify(when)).toMatchObject({ effect: "deny", conditions: [{ result: "unknown", error: "ScriptError: grant boom" }] });
        expect(shadowed).not.toHaveProperty("conditional");
        expect(await policyBlocked("please wire 500 today")).toBe(true);
        expect(await policyBlocked("hello, see you at the review")).toBe(true);
      }
      // The mirror: a restricting rule counts its failed condition as holding, so it stays conditional only on the
      // classifier, and enforcement follows the classifier's answer.
      await setRules(path(), [{ effect: "auto" }, { ...exact(), effect: "deny", kind: "guardrail", when: [throwing, payment] }]);
      expect(await explain("please wire 500 today")).toMatchObject({ effect: "deny", conditional: true, effect_otherwise: "auto",
        conditions: [{ result: "unknown", error: "ScriptError: grant boom" }] });
      expect(await policyBlocked("please wire 500 today")).toBe(true);
      expect(await policyBlocked("hello, see you at the review")).toBe(false);
    });

    it("replays the admission result after the model is gone, and a missing one is unknown", async () => {
      await addClassifier();
      await addModelProvider();
      await setRules(path(), [{ effect: "auto" }, { ...exact(), effect: "approval", kind: "guardrail" }]);
      await setRules(appPath("web:example.com"), [{ ...exact(), effect: "auto", when: [{ ...payment, is: ["chitchat"] }] }]);
      const named = await oauthToken(["https://app.example.com/callback"]);
      const admitted = await execute(named.token, { body: "hello, replay me" });
      expect(admitted.body.status, JSON.stringify(admitted.body)).not.toBe("pending_approval");
      const runId = admitted.body.run_id!;
      const [run] = await getTestDb()<{ run_metadata: Record<string, unknown> }>`SELECT run_metadata FROM runs WHERE id = ${runId}`;
      // Only the outcome is stored: never the judged text or the model's reasoning.
      expect(run.run_metadata.policy_classify).toEqual([
        { rule: expect.any(Number), condition: 0, text: expect.any(String), result: "holds", model: "fake-model/fake-1", classifier: expect.any(String) },
      ]);
      expect(JSON.stringify(run.run_metadata)).not.toContain("synthetic");

      model.closeAllConnections();
      await new Promise<void>(resolve => model.close(() => resolve()));
      resetPredictClassifierForTests();
      try {
        expect((await resolveRunConnectorPolicy({ organizationId: org.id, runId }))?.effect).toBe("auto");
        await getTestDb()`UPDATE runs SET run_metadata = run_metadata - 'policy_classify' WHERE id = ${runId}`;
        expect((await resolveRunConnectorPolicy({ organizationId: org.id, runId }))?.effect).toBe("approval");
      } finally {
        await new Promise<void>(resolve => model.listen(Number(new URL(modelUrl).port), "127.0.0.1", resolve));
      }
    });

    it.each(["values", "classifier", "model", "field", "ordering"])("rejects stale classification after a keyed condition changes %s", async (change) => {
      await addClassifier();
      await addClassifier("other-topic");
      await addModelProvider();
      const pat = await createTestPAT(owner.id, org.id, { scope: "policies:write" });
      const rule = { ...exact(), config_key: "classified-block", effect: "deny", kind: "guardrail", when: [payment] };
      const apply = async (when: unknown[]) => {
        const current = await snapshot();
        const response = await request("PUT", path(), { revision: current.revision, rules: [{ effect: "auto" }, { ...rule, when }] }, pat.token);
        expect(response.status, await response.clone().text()).toBe(200);
        return (await response.json()).rules.find((entry: { config_key?: string }) => entry.config_key === rule.config_key);
      };
      const original = await apply([payment]);
      const named = await oauthToken(["https://app.example.com/callback"]);
      const input = { body: "hello, replay me", title: "hello, replay me" };
      const admitted = await execute(named.token, input);
      expect(admitted.body).toMatchObject({ run_id: expect.any(Number) });
      const runId = admitted.body.run_id!;
      expect((await resolveRunConnectorPolicy({ organizationId: org.id, runId }))?.effect).toBe("auto");
      const when = change === "values" ? [{ ...payment, is: ["chitchat"] }]
        : change === "classifier" ? [{ ...payment, classify: "other-topic" }]
        : change === "model" ? [{ ...payment, model: "fake-model/fake-2" }]
        : change === "field" ? [{ ...payment, field: "/title" }]
        : [{ ...payment, is: ["chitchat"] }, payment];
      expect((await apply(when)).id).toBe(original.id);
      expect((await resolveRunConnectorPolicy({ organizationId: org.id, runId }))?.effect).toBe("deny");
      const operation = (await getOperationForConnection(org.id, connectionId, "needs_approval"))!.operation;
      const actor = await resolveActingPrincipal(getTestDb(), { organizationId: org.id, userId: owner.id });
      const results: PolicyClassifyResult[] = [];
      expect((await resolveConnectorPolicy({ organizationId: org.id, connectionId, operation, actor, input,
        classify: { live: true, results } })).effect).toBe(change === "values" ? "deny" : "auto");
      await getTestDb()`UPDATE runs SET run_metadata = jsonb_set(run_metadata, '{policy_classify}', ${getTestDb().json(results)}) WHERE id = ${runId}`;
      expect((await resolveRunConnectorPolicy({ organizationId: org.id, runId }))?.effect).toBe(change === "values" ? "deny" : "auto");
    });

    it("decides whether the audience matters after classifying, live and on replay", async () => {
      await addClassifier();
      await addModelProvider();
      await setRules(path(), [{ effect: "auto" }, { effect: "deny", kind: "guardrail", when: [payment] },
        { effect: "approval", kind: "guardrail", audience: "external", note: "Ask before posting outside" }]);
      // A connector that can say who sees the channel; the channel was classified external before.
      const operation = { connector_key: "slack", operation_key: "post", kind: "write" as const,
        input_schema: { type: "object", properties: { channel: { type: "string", "x-lobu-destination": true }, body: { type: "string" } } } };
      const actor = await resolveActingPrincipal(getTestDb(), { organizationId: org.id, userId: owner.id });
      const decide = (body: string, classify: PolicyClassifyLookup) =>
        resolveConnectorPolicy({ organizationId: org.id, connectionId, operation, actor, input: { channel: "C-outside", body },
          destination: { live: false, seen: [{ connectionId, destination: "C-outside", audience: "external" }] }, classify });
      const results: PolicyClassifyResult[] = [];
      // Not a payment, so the Block drops and the external Ask still applies.
      expect((await decide("hello, see you at the review", { live: true, results })).effect).toBe("approval");
      expect(results).toEqual([expect.objectContaining({ result: "not" })]);
      expect((await decide("hello, see you at the review", { live: false, results })).effect).toBe("approval");
      expect((await decide("please wire 500 today", { live: true, results: [] })).effect).toBe("deny");
    });

    it("classifies an approver's edited input afresh, and a stale result never answers for it", async () => {
      await addClassifier();
      await addModelProvider();
      await setRules(path(), [{ effect: "auto" }, { ...exact(), effect: "approval", kind: "guardrail" },
        { effect: "deny", kind: "guardrail", note: "Never move money", when: [payment] }]);
      const named = await oauthToken(["https://app.example.com/callback"]);
      const held = await execute(named.token, { body: "hello, see you at the review" });
      expect(held.body.status, JSON.stringify(held.body)).toBe("pending_approval");
      const runId = held.body.run_id!;
      // The stored "not" judged other text, so replaying it for the edit is unknown and the Block applies.
      await getTestDb()`UPDATE runs SET action_input = ${getTestDb().json({ body: "please wire 500 today" })} WHERE id = ${runId}`;
      expect((await resolveRunConnectorPolicy({ organizationId: org.id, runId }))?.effect).toBe("deny");
      await getTestDb()`UPDATE runs SET action_input = ${getTestDb().json({ body: "hello, see you at the review" })} WHERE id = ${runId}`;
      expect((await resolveRunConnectorPolicy({ organizationId: org.id, runId }))?.effect).toBe("approval");

      const approved = await request("POST", `/api/${org.slug}/manage_operations`, { action: "approve", run_id: runId, input: { body: "please wire 500 today" } });
      const body = await approved.json() as { error?: string };
      expect(body.error, JSON.stringify(body)).toContain("Policy now blocks 'needs_approval'");
      const [run] = await getTestDb()<{ status: string; approval_status: string; action_input: unknown }>`
        SELECT status, approval_status, action_input FROM runs WHERE id = ${runId}`;
      expect(run).toMatchObject({ status: "cancelled", approval_status: "rejected", action_input: { body: "hello, see you at the review" } });
    });

    it("refuses to delete a classifier a rule's condition uses", async () => {
      const classifierId = await addClassifier();
      await addModelProvider();
      const saved = await setRules(path(), [{ effect: "deny", kind: "guardrail", when: [payment] }]);
      const remove = () => request("POST", `/api/${org.slug}/manage_classifiers`, { action: "delete", classifier_id: classifierId });
      const refused = await remove();
      expect(refused.status).toBe(400);
      expect(await refused.json()).toEqual({ error: `Classifier "topic" is used by policy rule ${saved.rules[0].id}; remove its classify condition first.` });
      const [still] = await getTestDb()`SELECT status FROM classify_facet WHERE id = ${classifierId}`;
      expect(still.status).toBe("active");
      await setRules(path(), []);
      const removed = await remove();
      expect(removed.status, await removed.clone().text()).toBe(200);
    });
  });
});
