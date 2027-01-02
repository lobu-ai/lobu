import { serve } from '@hono/node-server';
import { once } from 'node:events';
import { app } from '../../index';
import { DEVICE_MANIFESTS_BY_PLATFORM } from "@lobu/connector-worker/daemon/device-manifests";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { encodeExternalAutomationClaimOwner } from "../../automations/external-claim-owner";
import { upsertEntityApprovalPolicy } from "../../authz/entity-policy";
import { POLICY_PAT_PRINCIPAL_METADATA_KEY } from "../../authz/operation-run-policy";
import { OPERATION_READER_KEY, type RunReader, storedReader } from "../../authz/private-reads";
import { AUTOMATION_RUN_SOURCE } from "../../gateway/automation-run-session";
import { buildAutomationRunConversationId } from "../../gateway/permissions/automation-run-intent";
import { executeConnectorOperation } from "../../worker-api/execute-operation";
import { cleanupTestDatabase, getTestDb } from "../setup/test-db";
import {
  createTestAgent,
  createTestConnection,
  createTestConnectorDefinition,
  createTestPAT,
  createTestUser,
  seedOwnerContext,
} from "../setup/test-fixtures";
import { handleExecute } from "../../tools/admin/manage_operations/handlers/execute";
import type { Env } from "../../index";
import { executeDaemonBuiltin } from "../../../../connector-worker/src/daemon/builtins";
import { post } from "../setup/test-helpers";
import { OPERATION_TARGET_NOT_FOUND_ERROR } from "../../tools/admin/helpers/connection-helpers";

const sql = getTestDb();
const parentKey = "fixture.delegating";
const shellManifest = DEVICE_MANIFESTS_BY_PLATFORM.headless.find(
  (entry) => entry.key === "os.shell"
);
if (!shellManifest) throw new Error("Shipped shell manifest missing");
/** The completion a device daemon posts for a built-in shell run. */
function completionBody(shell: Awaited<ReturnType<typeof executeDaemonBuiltin>>) {
  return shell.ok
    ? { status: "success", action_output: shell.output }
    : {
        status: "failed",
        error_message: shell.error,
        ...(shell.output ? { action_output: shell.output } : {}),
        ...(shell.errorCode ? { error_code: shell.errorCode } : {}),
      };
}
async function fixture(manifest = shellManifest) {
  const { org, user, ctx } = await seedOwnerContext();
  await sql`UPDATE organization SET metadata = ${sql.json({ personal_org_for_user_id: user.id })} WHERE id=${org.id}`;
  const agent = await createTestAgent({
    organizationId: org.id,
    ownerUserId: user.id,
  });
  const devices = [];
  for (const suffix of ["a", "b"]) {
    const worker = `fixture-shell-${suffix}`;
    const [device] =
      await sql`INSERT INTO device_workers(user_id,worker_id,platform,app_version,capabilities,organization_id,last_seen_at)
   VALUES(${user.id},${worker},'headless','9.9.0','["os.shell"]'::jsonb,${org.id},now()) RETURNING id`;
    const response = await post("/api/workers/poll", {
      body: {
        worker_id: worker,
        platform: "headless",
        app_version: "9.9.0",
        capabilities: { "os.shell": true },
        connector_manifests: [manifest],
        capacity_available: 0,
      },
    });
    expect(response.status).toBe(200);
    devices.push({ id: device.id, worker });
  }
  const [shell] =
    await sql`SELECT id FROM connections WHERE organization_id=${org.id} AND connector_key='os.shell' AND deleted_at IS NULL ORDER BY id LIMIT 1`;
  expect(shell).toBeDefined();
  await sql`UPDATE connections SET device_worker_id=${devices[0].id}::uuid WHERE id=${shell.id}`;
  await createTestConnectorDefinition({
    key: parentKey,
    name: "Delegating fixture",
    organization_id: org.id,
  });
  await sql`UPDATE connector_definitions SET actions_schema=${sql.json({ run: { name: "Run", kind: "write" } })} WHERE organization_id=${org.id} AND key=${parentKey}`;
  const connection = await createTestConnection({
    organization_id: org.id,
    connector_key: parentKey,
    created_by: user.id,
    createDefaultFeed: false,
  });
  await upsertEntityApprovalPolicy(org.id, {
    resourceClass: "connector_action",
    connectorKey: parentKey,
    effects: { execute: "auto" },
  });
  const [parent] =
    await sql`INSERT INTO runs(organization_id,connection_id,connector_key,connector_version,run_type,action_key,status,approval_status,
  claimed_by,claimed_at,last_heartbeat_at,created_by_user_id,policy_principal_kind,policy_principal_id)
  VALUES(${org.id},${connection.id},${parentKey},'1.0.0','action','run','running','auto','fixture-fleet',now(),now(),${user.id},'agent',${agent.agentId}) RETURNING id`;
  const request = {
    connection_id: Number(shell.id),
    operation_key: "run",
    input: { command: "printf delegation-proof", timeout_ms: 1000 },
    idempotency_key: "command",
    background: true,
  };
  const params = {
    parentRunId: Number(parent.id),
    claimedBy: "fixture-fleet",
    organizationId: org.id,
    request,
  };
  return { org, user, agent, devices, connection, params, ctx };
}

describe("connector delegation through the public operation lifecycle", () => {
  beforeEach(cleanupTestDatabase);
  it("preserves child Ask, requester, approval card and idempotent replay", async () => {
    const { params, org, agent } = await fixture();
    await upsertEntityApprovalPolicy(org.id, { resourceClass: "connector_action", connectorKey: "os.shell", effects: { execute: "approval" } });
    const result = await executeConnectorOperation(params);
    expect(result).toMatchObject({ status: "pending_approval" });
    if (!("run_id" in result)) throw new Error(JSON.stringify(result));
    expect(await executeConnectorOperation(params)).toMatchObject({
      run_id: result.run_id,
      status: "pending_approval",
    });
    const [run] =
      await sql`SELECT policy_principal_kind,policy_principal_id,parent_run_id,run_metadata FROM runs WHERE id=${result.run_id}`;
    expect(run).toMatchObject({
      policy_principal_kind: "agent",
      policy_principal_id: agent.agentId,
      parent_run_id: params.parentRunId,
    });
    expect(run.run_metadata.connector_parent_run_id).toBeUndefined();
    expect(
      await sql`SELECT id FROM events WHERE organization_id=${org.id} AND run_id=${result.run_id}`
    ).toHaveLength(1);
    await expect(
      executeConnectorOperation({
        ...params,
        request: { ...params.request, input: { command: "different" } },
      })
    ).rejects.toThrow(/idempotency/i);
  });
  it.each(["a script", "a hosted turn", "an app"] as const)("lists a private device account on the Automation run of %s behind the connector", async (caller) => {
    const readable = structuredClone(shellManifest);
    readable.actions_schema!.run.kind = "read";
    const { params, org, user } = await fixture(readable);
    await upsertEntityApprovalPolicy(org.id, { resourceClass: "connector_action", connectorKey: "os.shell", effects: { execute: "auto" } });
    await sql`UPDATE connections SET visibility='private' WHERE id=${params.request.connection_id}`;
    const [automation] = await sql`INSERT INTO automations(id,automation_group_id,organization_id,created_by,name,slug)
      VALUES(1,1,${org.id},${user.id},'Delegating','delegating') RETURNING id`;
    const app = { userId: user.id, agentId: null, clientId: "pat_7" };
    const lease = caller === "an app" ? encodeExternalAutomationClaimOwner(app) : null;
    const [run] = await sql`INSERT INTO runs(organization_id,run_type,automation_id,status,claimed_by,expires_at)
      VALUES(${org.id},'automation',${automation.id},'running',${lease},now()+interval '10 minutes') RETURNING id`;
    const readers: Record<typeof caller, Partial<RunReader>> = {
      "a script": { actingAutomationId: automation.id, actingRunId: run.id },
      "a hosted turn": { clientId: "lobu-worker", sourceContext: {
        source: AUTOMATION_RUN_SOURCE, conversationId: buildAutomationRunConversationId("agent", automation.id, run.id) } as never },
      "an app": app,
    };
    const reader = { organizationId: org.id, userId: user.id, agentId: null, sourceContext: null, ...readers[caller] };
    await sql`UPDATE runs SET run_metadata=${sql.json({ [OPERATION_READER_KEY]: storedReader(reader) } as never)} WHERE id=${params.parentRunId}`;
    expect(await executeConnectorOperation(params)).toMatchObject({ status: "in_progress" });
    const [listed] = await sql`SELECT run_metadata->'read_sources'->'connection_ids' AS ids FROM runs WHERE id=${run.id}`;
    expect(listed.ids).toEqual([params.request.connection_id]);
  });
  it("enqueues only on the saved device and keeps that routing on replay", async () => {
    const { params, org, devices } = await fixture();
    await upsertEntityApprovalPolicy(org.id, {
      resourceClass: "connector_action",
      connectorKey: "os.shell",
      effects: { execute: "auto" },
    });
    const result = await executeConnectorOperation(params);
    expect(result).toMatchObject({ status: "in_progress" });
    if (!("run_id" in result)) throw new Error(JSON.stringify(result));
    const [run] =
      await sql`SELECT target_device_worker_id,status FROM runs WHERE id=${result.run_id}`;
    expect(run).toMatchObject({
      target_device_worker_id: devices[0].id,
      status: "pending",
    });
    await sql`UPDATE connections SET device_worker_id=${devices[1].id}::uuid WHERE id=${params.request.connection_id}`;
    expect(await executeConnectorOperation(params)).toMatchObject({
      run_id: result.run_id,
    });
    const [replayed] =
      await sql`SELECT target_device_worker_id FROM runs WHERE id=${result.run_id}`;
    expect(replayed.target_device_worker_id).toBe(devices[0].id);
  });
  it("blocks denied children without creating a run", async () => {
    const { params, org } = await fixture();
    await upsertEntityApprovalPolicy(org.id, {
      resourceClass: "connector_action",
      connectorKey: "os.shell",
      effects: { execute: "deny" },
    });
    expect(await executeConnectorOperation(params)).toMatchObject({
      error: expect.stringContaining("Policy blocks"),
    });
    expect(
      await sql`SELECT id FROM runs WHERE parent_run_id=${params.parentRunId}`
    ).toHaveLength(0);
  });
  it("applies the admitting PAT's list to a delegated operation from its bound agent", async () => {
    const { params, org, user, connection } = await fixture();
    const pat = await createTestPAT(user.id, org.id, { scope: "mcp:read mcp:write" });
    const metadata = { [POLICY_PAT_PRINCIPAL_METADATA_KEY]: `pat:${pat.id}` };
    const parent = { action: "connector.execute", connection_id: connection.id, operation_key: "run", effect: "auto" };
    await sql`UPDATE runs SET run_metadata=${sql.json(metadata)} WHERE id=${params.parentRunId}`;
    await sql`INSERT INTO caller_action_allowlists (organization_id, subject_kind, subject_id, entries)
      VALUES (${org.id}, 'pat', ${String(pat.id)}, ${sql.json([parent])})`;
    await upsertEntityApprovalPolicy(org.id, {
      resourceClass: "connector_action", connectorKey: "os.shell", effects: { execute: "auto" },
    });
    expect(await executeConnectorOperation(params)).toMatchObject({
      error: `'${params.request.operation_key}' isn't on this caller's allowed actions list.`,
    });
    expect(await sql`SELECT id FROM runs WHERE parent_run_id=${params.parentRunId}`).toHaveLength(0);

    const child = {
      action: "connector.execute",
      connection_id: params.request.connection_id,
      operation_key: params.request.operation_key,
      effect: "approval",
    };
    await sql`UPDATE caller_action_allowlists SET entries=${sql.json([parent, child])}
      WHERE organization_id=${org.id} AND subject_kind='pat' AND subject_id=${String(pat.id)}`;
    expect(await executeConnectorOperation(params)).toMatchObject({ status: "pending_approval" });
  });
  it("denies foreign/private targets and cannot recurse into compiled connectors", async () => {
    const { params, org, connection } = await fixture();
    const stranger = await createTestUser();
    await sql`UPDATE connections SET visibility='private',created_by=${stranger.id} WHERE id=${params.request.connection_id}`;
    expect(await executeConnectorOperation(params)).toMatchObject({
      error: OPERATION_TARGET_NOT_FOUND_ERROR,
    });
    expect(
      await executeConnectorOperation({
        ...params,
        request: { ...params.request, connection_id: connection.id },
      })
    ).toMatchObject({ error: expect.stringContaining("pinned native device") });
    await expect(
      executeConnectorOperation({
        ...params,
        organizationId: org.id + "-other",
      })
    ).rejects.toThrow(/live claim/);
  });
  it("rejects wrong claim, cancelled/expired parent and already aborted call", async () => {
    const { params } = await fixture();
    await expect(
      executeConnectorOperation({ ...params, claimedBy: "other-worker" })
    ).rejects.toThrow(/live claim/);
    await expect(
      executeConnectorOperation({ ...params, abortSignal: AbortSignal.abort() })
    ).rejects.toThrow(/live claim/);
    await sql`UPDATE runs SET expires_at=now()-interval '1 minute' WHERE id=${params.parentRunId}`;
    await expect(executeConnectorOperation(params)).rejects.toThrow(
      /live claim/
    );
    await sql`UPDATE runs SET expires_at=NULL,status='cancelled' WHERE id=${params.parentRunId}`;
    await expect(executeConnectorOperation(params)).rejects.toThrow(
      /live claim/
    );
  });
  it("refuses the native bridge for a browser device", async () => {
    const { params, devices } = await fixture();
    await sql`UPDATE device_workers SET platform='chrome-extension' WHERE id=${devices[0].id}::uuid`;
    expect(await executeConnectorOperation(params)).toMatchObject({
      error: expect.stringContaining("ctx.browser"),
    });
  });
  it.each([
    { outcome: "completion", command: "printf delegation-proof" },
    { outcome: "its recorded failure code", command: "printf partial; exit 3" },
  ])("runs a real isolate parent through device claim, supervised shell and $outcome", async ({ command }) => {
    const { params, org, agent, connection, ctx, devices } = await fixture();
    await upsertEntityApprovalPolicy(org.id, {
      resourceClass: "connector_action",
      connectorKey: "os.shell",
      effects: { execute: "auto" },
    });
    await sql`UPDATE connector_versions SET compiled_code=${`class Fixture {
   async sync(){return {items:[]};}
   async execute(ctx){return {success:true,output:await ctx.operations.execute(ctx.input)};}
  } module.exports={Fixture};`} WHERE connector_key=${parentKey}`;
    const resultPromise = handleExecute(
      {
        action: "execute",
        connection_id: connection.id,
        operation_key: "run",
        input: { ...params.request, input: { ...params.request.input, command }, background: false },
      },
      { ...ctx, agentId: agent.agentId },
      {} as Env
    );
    let childId = 0;
    await vi.waitFor(async () => {
      const [child] =
        await sql`SELECT id FROM runs WHERE connection_id=${params.request.connection_id} AND status='pending'`;
      expect(child).toBeDefined();
      childId = Number(child.id);
    });
    const poll = async (worker: string) =>
      post("/api/workers/poll", {
        body: {
          worker_id: worker,
          platform: "headless",
          app_version: "9.9.0",
          capabilities: { "os.shell": true },
          connector_manifests: [shellManifest],
          capacity_available: 1,
        },
      });
    const wrong = await (await poll(devices[1].worker)).json();
    expect(wrong.run_id).not.toBe(childId);
    const claim = await (await poll(devices[0].worker)).json();
    expect(claim.run_id).toBe(childId);
    const shell = await executeDaemonBuiltin({
      connectorKey: "os.shell",
      actionKey: "run",
      input: claim.action_input,
    });
    const completed = await post("/api/workers/complete-action", {
      body: { run_id: childId, worker_id: devices[0].worker, ...completionBody(shell) },
    });
    expect(completed.status).toBe(200);
    const result = await resultPromise;
    if (shell.ok) {
      expect(shell.output.stdout).toBe("delegation-proof");
      expect(result).toMatchObject({
        status: "completed",
        output: {
          status: "completed",
          run_id: childId,
          output: { stdout: "delegation-proof", exit_code: 0 },
        },
      });
      expect((result as { output: object }).output).not.toHaveProperty("error_code");
    } else {
      expect(shell.errorCode).toBe("ACTION_FAILED");
      expect(result).toMatchObject({
        status: "completed",
        output: { status: "failed", run_id: childId, error_code: "ACTION_FAILED" },
      });
    }
  });
  it("hands a fleet replay of a failed child its recorded failure code", async () => {
    const { params, org, devices } = await fixture();
    await upsertEntityApprovalPolicy(org.id, {
      resourceClass: "connector_action",
      connectorKey: "os.shell",
      effects: { execute: "auto" },
    });
    const body = {
      parent_run_id: params.parentRunId,
      worker_id: params.claimedBy,
      request: { ...params.request, input: { command: "exit 3", timeout_ms: 1000 } },
    };
    const queued = await post("/api/workers/execute-operation", { body });
    expect(queued.status).toBe(200);
    const receipt = await queued.json();
    expect(receipt).toMatchObject({ status: "in_progress" });
    expect(receipt).not.toHaveProperty("error_code");
    const claim = await (await post("/api/workers/poll", {
      body: {
        worker_id: devices[0].worker,
        platform: "headless",
        app_version: "9.9.0",
        capabilities: { "os.shell": true },
        connector_manifests: [shellManifest],
        capacity_available: 1,
      },
    })).json();
    expect(claim.run_id).toBe(receipt.run_id);
    const shell = await executeDaemonBuiltin({
      connectorKey: "os.shell",
      actionKey: "run",
      input: claim.action_input,
    });
    expect(shell).toMatchObject({ ok: false, errorCode: "ACTION_FAILED" });
    expect((await post("/api/workers/complete-action", {
      body: { run_id: receipt.run_id, worker_id: devices[0].worker, ...completionBody(shell) },
    })).status).toBe(200);
    const replay = await post("/api/workers/execute-operation", { body });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({
      status: "failed",
      run_id: receipt.run_id,
      error_code: "ACTION_FAILED",
    });
  });
  it("cancels a foreground child wait through the existing terminalization path", async () => {
    const { params, org } = await fixture();
    await upsertEntityApprovalPolicy(org.id, {
      resourceClass: "connector_action",
      connectorKey: "os.shell",
      effects: { execute: "auto" },
    });
    const controller = new AbortController();
    const pending = executeConnectorOperation({
      ...params,
      request: { ...params.request, background: false },
      abortSignal: controller.signal,
    });
    let childId = 0;
    await vi.waitFor(async () => {
      const [child] =
        await sql`SELECT id FROM runs WHERE parent_run_id=${params.parentRunId}`;
      expect(child).toBeDefined();
      childId = Number(child.id);
    });
    controller.abort();
    expect(await pending).toMatchObject({ status: "timeout", run_id: childId });
    const [child] = await sql`SELECT status FROM runs WHERE id=${childId}`;
    expect(child.status).toBe("timeout");
  });
  it("validates the worker wire contract before spending authority", async () => {
    const { params } = await fixture();
    const result = await post("/api/workers/execute-operation", {
      body: {
        parent_run_id: params.parentRunId,
        worker_id: params.claimedBy,
        request: { ...params.request, organization_id: "forged" },
      },
    });
    expect(result.status).toBe(400);
  });
  it("answers a lost parent claim with its typed status, not a 500", async () => {
    const { params } = await fixture();
    const result = await post("/api/workers/execute-operation", {
      body: {
        parent_run_id: params.parentRunId,
        worker_id: "other-worker",
        request: params.request,
      },
    });
    expect(result.status).toBe(409);
    expect(await result.json()).toMatchObject({
      error: expect.stringContaining("live claim"),
    });
  });
  it('a fleet HTTP disconnect terminates the foreground child', async () => {
    const { params, org } = await fixture();
    await upsertEntityApprovalPolicy(org.id, { resourceClass: 'connector_action', connectorKey: 'os.shell', effects: { execute: 'auto' } });
    const server = serve({ port: 0, fetch: app.fetch });
    if (!server.listening) await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No test listener');
    const controller = new AbortController();
    const response = fetch(`http://127.0.0.1:${address.port}/api/workers/execute-operation`, {
      method: 'POST', headers: {'content-type':'application/json'}, signal: controller.signal,
      body: JSON.stringify({parent_run_id:params.parentRunId,worker_id:params.claimedBy,request:{...params.request,background:false}}),
    }).catch(error => error);
    try {
      await vi.waitFor(async () => {
        expect(await sql`SELECT id FROM runs WHERE parent_run_id=${params.parentRunId}`).toHaveLength(1);
      });
      controller.abort();
      expect(await response).toMatchObject({name:'AbortError'});
      await vi.waitFor(async () => {
        const [child] = await sql`SELECT status FROM runs WHERE parent_run_id=${params.parentRunId}`;
        expect(child.status).toBe('timeout');
      }, {timeout: 3000});
    } finally {
      controller.abort();
      await sql`UPDATE runs SET status='cancelled' WHERE parent_run_id=${params.parentRunId} AND status IN ('running','pending')`;
      server.closeAllConnections();
      server.close();
    }
  });
});
