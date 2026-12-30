import { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyRunConnectorPolicyAtClaim,
  CONNECTOR_PARENT_RUN_METADATA_KEY,
  evaluateRunPolicies,
  resolveRunConnectorPolicy,
} from '../../../authz/operation-run-policy';
import { quotaCounterKey, type QuotaRule } from '../../../authz/operation-quota';
import { quotaRefusalMessage } from '../../../authz/operation-quota-admission';
import { PolicyEvaluationNeeded } from '../../../policies/custom';
import type { Env } from '../../../index';
import { upsertEntityApprovalPolicy } from '../../../authz/entity-policy';
import type { PolicyCondition } from '../../../authz/policy-conditions';
import { getOperationForConnection } from '../../../operations/connector-operations';
import { DEVICE_FEED_READ_ACTION_KEY, SOURCE_FEED_READ_METADATA_KEY } from '../../../lib/device-feed-read-protocol';
import { __setChatInstanceManagerForTests } from '../../../lobu/gateway';
import { deliverNotificationTask } from '../../../notifications/service';
import { createConnectorOperationRun } from '../../../runs/queue-service';
import { ADMISSION_RETRY_METADATA_KEY, NOTIFICATION_DELIVERY_TASK } from '../../../scheduled/task-definitions';
import { supersedeActionEvent } from '../../../tools/admin/approval-events';
import { waitForDeviceActionRunWithOptions } from '../../../tools/admin/device-action-wait';
import { encodeExternalAutomationClaimOwner } from '../../../automations/external-claim-owner';
import { executeOperationInline, handleExecute } from '../../../tools/admin/manage_operations/handlers/execute';
import { handleListAvailable } from '../../../tools/admin/manage_operations/handlers/list-available';
import { quotaSnapshot } from '../../../http/operation-quota';
import { sweepExpiredQuotaHistory, sweepExpiredRateLimits } from '../../../gateway/utils/rate-limiter';
import { qualifiedOperationKey } from '../../../tools/admin/manage_operations/handlers/shared';
import type { ToolContext } from '../../../tools/registry';
import { insertEvent } from '../../../utils/insert-event';
import { activatePageRun } from '../../../worker-api/page-activation';
import { pollWorkerJob } from '../../../worker-api/poll';
import { initWorkspaceProvider } from '../../../workspace';
import { createTestAutomationSubscription } from '../../setup/automation-subscriptions';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import {
  addUserToOrganization, createTestAgent, createTestConnection, createTestConnectorDefinition,
  createTestOrganization, createTestUser, insertChatConnectionRow,
} from '../../setup/test-fixtures';

const sql = getTestDb();
const connectorKey = 'policy-dispatch-fixture';
let organizationId: string;
let connectionId: number;
let ownerId: string;
let askConnectorRuleId: number;

async function approvalNotifications() {
  return sql`SELECT e.id, e.title, e.metadata, e.payload_data FROM events e
    JOIN notification_targets t ON t.event_id = e.id
    WHERE e.organization_id = ${organizationId} AND t.user_id = ${ownerId}
      AND e.metadata->>'notification_type' = 'action_approval_needed'`;
}

async function rule(effect: 'auto' | 'approval' | 'deny', operationKey = 'perform', principalId: string | null = null) {
  const [policy] = await sql<{ id: number }>`
    INSERT INTO write_approval_policies (organization_id, resource_class, principal_kind, principal_id, operation_key, connector_key)
    VALUES (${organizationId}, 'connector_action', ${principalId ? 'agent' : null}, ${principalId},
      ${qualifiedOperationKey(connectorKey, operationKey)}, ${connectorKey}) RETURNING id
  `;
  await sql`INSERT INTO write_policy_action_effects (policy_id, action, effect) VALUES (${policy.id}, 'execute', ${effect})`;
  return Number(policy.id);
}

async function run(options: {
  status?: string; approval?: string; operation?: string; parent?: number;
  metadata?: Record<string, unknown>; principalKind?: string | null; principalId?: string | null;
  runType?: string; claimedBy?: string | null;
} = {}) {
  const [row] = await sql<{ id: number }>`
    INSERT INTO runs (organization_id, run_type, connection_id, connector_key, connector_version,
      action_key, action_input, status, approval_status, parent_run_id, run_metadata,
      policy_principal_kind, policy_principal_id, claimed_by)
    VALUES (${organizationId}, ${options.runType ?? 'action'}, ${connectionId}, ${connectorKey}, '1.0.0',
      ${options.operation ?? 'perform'}, '{}'::jsonb, ${options.status ?? 'pending'}, ${options.approval ?? 'auto'},
      ${options.parent ?? null}, ${sql.json(options.metadata ?? {})},
      ${options.principalKind === undefined ? 'user' : options.principalKind}, ${options.principalId ?? null}, ${options.claimedBy ?? null})
    RETURNING id
  `;
  return Number(row.id);
}

const decision = (runId: number) => resolveRunConnectorPolicy({ organizationId, runId });
const admit = (runId: number, claimedBy?: string) => sql.begin(tx =>
  applyRunConnectorPolicyAtClaim({ organizationId, runId, claimedBy, sql: tx }));

async function state(runId: number) {
  const [row] = await sql`SELECT status, approval_status, claimed_by, expires_at FROM runs WHERE id = ${runId}`;
  return row;
}

describe('operation policy at durable dispatch', () => {
  it.each(['permission', 'custom limit'] as const)('revalidates conversation facts after concurrent %s claims serialize', async (kind) => {
    const agent = await createTestAgent({ organizationId, ownerUserId: ownerId });
    const conversation = { agent_id: agent.agentId, platform: 'slack', conversation_id: 'slack:concurrent-policy', kind: 'platform' };
    const operationKey = qualifiedOperationKey(connectorKey, 'perform');
    if (kind === 'permission') {
      await upsertEntityApprovalPolicy(organizationId, {
        resourceClass: 'connector_action', kind: 'guardrail', connectorKey, operationKey,
        effects: { execute: 'deny' },
        condition: [{ code: `export default ({ conversation }) => conversation.operations.includes(${JSON.stringify(operationKey)});` }],
      });
    }
    const budgetId = crypto.randomUUID();
    const limit = kind === 'permission'
      ? { per: 'pooled', max_calls: 10, window: { kind: 'fixed', seconds: 3600 }, keep_call_history: true }
      : { policy: 'custom', config: {}, source: 'export default ({ call }) => ({ key: String(call.conversation.operations.length), max: 10, window: { seconds: 3600 } });' };
    const [quota] = await sql`INSERT INTO write_approval_policies (organization_id, resource_class, kind, hook, condition)
      VALUES (${organizationId}, 'connector_action', 'guardrail', 'operation_quota',
        ${sql.json([{ budget_id: budgetId, targets: [{ operation_key: operationKey }], ...limit }])}) RETURNING id`;
    await sql`INSERT INTO write_policy_action_effects (policy_id, action, effect) VALUES (${quota.id}, 'execute', 'deny')`;
    const ids = await Promise.all([0, 1].map(() => run({ approval: 'approved', principalKind: 'agent', principalId: agent.agentId,
      metadata: { policy_conversation: conversation } })));
    for (const id of ids) await evaluateRunPolicies(organizationId, id);
    let secondPid: number | undefined;
    let second!: Promise<{ admitted?: boolean; error?: unknown }>;
    // The first claim has recorded the operation but not committed it. The
    // second reads empty history, then waits on the same admission locks.
    await sql.begin(async tx => {
      expect(await applyRunConnectorPolicyAtClaim({ organizationId, runId: ids[0]!, sql: tx })).toBe(true);
      second = sql.begin(async other => {
        secondPid = (await other`SELECT pg_backend_pid() AS pid`)[0]!.pid;
        return applyRunConnectorPolicyAtClaim({ organizationId, runId: ids[1]!, sql: other });
      }).then(admitted => ({ admitted }), error => ({ error }));
      await expect.poll(async () => secondPid !== undefined &&
        (await sql`SELECT wait_event_type FROM pg_stat_activity WHERE pid = ${secondPid}`)[0]?.wait_event_type === 'Lock',
      { interval: 5, timeout: 200 }).toBe(true);
    });
    expect((await second).error).toBeInstanceOf(PolicyEvaluationNeeded);
    expect(await state(ids[1]!)).toMatchObject({ status: 'pending', approval_status: 'approved' });
    expect((await sql`SELECT run_metadata FROM runs WHERE id = ${ids[1]!}`)[0]!.run_metadata).not.toHaveProperty('operation_quota_receipt');
    expect(await sql`SELECT count FROM rate_limits WHERE key LIKE ${'%' + budgetId + '%"used"%'}`).toEqual([{ count: 1 }]);
    await evaluateRunPolicies(organizationId, ids[1]!);
    expect(await admit(ids[1]!)).toBe(kind !== 'permission');
    expect((await sql`SELECT policy_operations FROM public.conversations WHERE organization_id = ${organizationId}
      AND agent_id = ${agent.agentId} AND platform = 'slack' AND conversation_id = ${conversation.conversation_id}`)[0]!.policy_operations)
      .toEqual({ [operationKey]: ids[0] });
    expect(await sql`SELECT count FROM rate_limits WHERE key LIKE ${'%' + budgetId + '%"used"%'}`)
      .toEqual(kind === 'permission' ? [{ count: 1 }] : [{ count: 1 }, { count: 1 }]);
  });

  it('arbitrates the last slot across public runs, preserves human approval and replays each decision once',async()=>{
    const budget_id=crypto.randomUUID();
    const config={budget_id,targets:[{operation_key:qualifiedOperationKey(connectorKey,"perform")}],per:"pooled",max_calls:1,window:{kind:"fixed",seconds:900},keep_call_history:true};
    const [row]=await sql`INSERT INTO write_approval_policies(organization_id,resource_class,hook,kind,condition)
      VALUES(${organizationId},'connector_action','operation_quota','guardrail',${sql.json([config])}) RETURNING id`;
    await sql`INSERT INTO write_policy_action_effects(policy_id,action,effect) VALUES(${row.id},'execute','deny')`;
    const ids=await Promise.all([run({approval:"approved"}),run({approval:"approved"})]);
    const attempts=await Promise.all(ids.map(id=>admit(id)));
    expect(attempts.filter(Boolean)).toHaveLength(1);
    expect(await admit(ids[attempts.indexOf(true)]!)).toBe(true);
    const refused=ids[attempts.indexOf(false)]!;
    expect(await state(refused)).toMatchObject({status:"cancelled",approval_status:"approved"});
    const [receipt]=await sql`SELECT run_metadata FROM runs WHERE id=${refused}`;
    expect(receipt.run_metadata).toMatchObject({error_code:"RATE_LIMITED",operation_quota_receipt:{run_id:refused,reason:"quota_exhausted",retry_at:expect.any(String)}});
    expect(await sql`SELECT outcome FROM operation_quota_decisions WHERE budget_id=${budget_id} ORDER BY outcome`).toEqual([{outcome:"admitted"},{outcome:"refused"}]);
    expect(await sql`SELECT count FROM rate_limits WHERE key LIKE ${("%"+budget_id+"%")} ORDER BY key`).toEqual([{count:1},{count:1}]);
    // An opt-out applies to future decisions, including overages. Existing history stays readable.
    await sql`UPDATE write_approval_policies SET condition=${sql.json([{...config,keep_call_history:false}])} WHERE id=${row.id}`;
    await sql`UPDATE write_policy_action_effects SET effect='log' WHERE policy_id=${row.id}`;
    const over=await run({approval:"approved"});
    expect(await admit(over)).toBe(true);
    const [card]=await sql`SELECT metadata FROM current_event_records WHERE run_id=${over} AND semantic_type='operation'`;
    expect(card.metadata.quota).toEqual({outcome:"over"});
    expect(await sql`SELECT id FROM operation_quota_decisions WHERE budget_id=${budget_id}`).toHaveLength(2);
  });
  it('counts wildcard targets per actual connection and retains the active window across edits',async()=>{
    const budget_id=crypto.randomUUID();
    const targets=[{operation_key:qualifiedOperationKey(connectorKey,"perform")}];
    const config={budget_id,targets,per:"connection",max_calls:1,window:{kind:"fixed",seconds:86400},keep_call_history:false};
    const [p]=await sql`INSERT INTO write_approval_policies(organization_id,resource_class,kind,hook,condition)
      VALUES(${organizationId},'connector_action','guardrail','operation_quota',${sql.json([config])}) RETURNING id`;
    await sql`INSERT INTO write_policy_action_effects(policy_id,action,effect) VALUES(${p.id},'execute','deny')`;
    const a=connectionId;
    const first=await run({approval:"approved"});
    expect(await admit(first)).toBe(true);
    const [used]=await sql`SELECT key,expires_at FROM rate_limits WHERE key LIKE ${("%"+budget_id+"%")}`;
    await sql`UPDATE write_approval_policies SET condition=${sql.json([{...config,max_calls:2,window:{kind:"fixed",seconds:60}}])} WHERE id=${p.id}`;
    expect(await admit(await run({approval:"approved"}))).toBe(true);
    expect((await sql`SELECT count,expires_at FROM rate_limits WHERE key=${used.key}`)[0]).toMatchObject({count:2,expires_at:used.expires_at});
    const veto=await run({approval:"approved"});
    expect(await admit(veto)).toBe(false);
    connectionId=(await createTestConnection({organization_id:organizationId,connector_key:connectorKey,createDefaultFeed:false})).id;
    expect(await admit(await run({approval:"approved"}))).toBe(true);
    connectionId=a;
    await sql`DELETE FROM rate_limits WHERE key=${used.key}`;
    const afterSweep=await Promise.all([run({approval:"approved"}),run({approval:"approved"}),run({approval:"approved"})]);
    const results=await Promise.all(afterSweep.map(id=>admit(id)));
    expect(results.filter(Boolean)).toHaveLength(2);
    expect(await sql`SELECT id FROM operation_quota_decisions WHERE budget_id=${budget_id}`).toHaveLength(0);
  });
  it('keeps every counter and receipt for pooled, per-connection, Log, overlapping and edited limits',async()=>{
    const labels=['P','C','L','O'] as const;
    const budget=(label:typeof labels[number])=>'00000000-0000-4000-8000-00000000000'+(labels.indexOf(label)+1);
    const perform=[{operation_key:qualifiedOperationKey(connectorKey,'perform')}];
    // Long windows whose boundaries never meet, so no claim straddles a reset.
    const c1=connectionId;
    const c2=(await createTestConnection({organization_id:organizationId,connector_key:connectorKey,createDefaultFeed:false})).id;
    const configs={
      P:{budget_id:budget('P'),targets:perform,per:'pooled',max_calls:2,window:{kind:'fixed',seconds:31536000},keep_call_history:true},
      C:{budget_id:budget('C'),targets:perform,per:'connection',max_calls:1,window:{kind:'fixed',seconds:2592000},keep_call_history:false},
      L:{budget_id:budget('L'),targets:[{operation_key:qualifiedOperationKey(connectorKey,'scroll')}],per:'pooled',max_calls:1,window:{kind:'fixed',seconds:31536000},keep_call_history:true},
      O:{budget_id:budget('O'),targets:[{operation_key:qualifiedOperationKey(connectorKey,'scroll'),connection_id:c1}],per:'connection',max_calls:2,window:{kind:'calendar',unit:'week',timezone:'Asia/Tokyo'},keep_call_history:true},
    };
    const policyIds:Record<string,number>={};
    for (const label of labels) {
      const [p]=await sql`INSERT INTO write_approval_policies(organization_id,resource_class,kind,hook,condition)
        VALUES(${organizationId},'connector_action','guardrail','operation_quota',${sql.json([configs[label]])}) RETURNING id`;
      await sql`INSERT INTO write_policy_action_effects(policy_id,action,effect) VALUES(${p.id},'execute',${label==='L'?'log':'deny'})`;
      policyIds[label]=Number(p.id);
    }
    const claims:{step:string;id:number;admitted:boolean}[]=[];
    const claim=async(step:string,operation:string,connection:number,dry=false)=>{
      connectionId=connection;
      const id=await run({approval:'approved',operation});
      connectionId=c1;
      if (dry) await sql`UPDATE runs SET dry_run=true WHERE id=${id}`;
      claims.push({step,id,admitted:await admit(id)});
    };
    const label=(id:string)=>labels.find(l=>budget(l)===id) ?? id;
    const counters=async()=>(await sql<{key:string;count:number;window_started_at:Date;expires_at:Date}>
      `SELECT key,count,window_started_at,expires_at FROM rate_limits WHERE key LIKE ${'operation-quota:%'+organizationId+'%'}`)
      .map(row=>{
        const [version,org,id,scope,metric]=JSON.parse(row.key.slice('operation-quota:'.length));
        expect([version,org]).toEqual([1,organizationId]);
        return {counter:[label(id),scope==='pooled'?'pooled':scope===c1?'c1':scope===c2?'c2':scope,metric].join(':'),count:row.count,
          seconds:(+new Date(row.expires_at)-+new Date(row.window_started_at))/1000,expires_at:new Date(row.expires_at).toISOString()};
      })
      // Keys hold connection ids as text, whose order changes when an id gains a digit.
      .sort((a,b)=>labels.findIndex(l=>a.counter.startsWith(l))-labels.findIndex(l=>b.counter.startsWith(l)) || (a.counter<b.counter ? -1 : 1));
    await claim('perform c1','perform',c1);
    await claim('perform c1, per-connection full','perform',c1);
    await claim('perform c2','perform',c2);
    await claim('perform c2, both full','perform',c2);
    await claim('scroll c1','scroll',c1);
    await claim('scroll c1, Log over','scroll',c1);
    await claim('scroll c1, overlapping Block full','scroll',c1);
    await claim('scroll c2, only Log matches','scroll',c2);
    const beforeEdit=await counters();
    await sql`UPDATE write_approval_policies SET condition=${sql.json([{...configs.P,max_calls:4,window:{kind:'fixed',seconds:604800}}])} WHERE id=${policyIds.P}`;
    await sql`UPDATE write_approval_policies SET condition=${sql.json([{...configs.C,max_calls:2}])} WHERE id=${policyIds.C}`;
    await claim('perform c1 after edits','perform',c1);
    await claim('perform c1 dry run','perform',c1,true);
    const after=await counters();
    // An edit keeps the active window: the pooled counter still ends where it did.
    expect(after.find(c=>c.counter==='P:pooled:used')!.expires_at).toBe(beforeEdit.find(c=>c.counter==='P:pooled:used')!.expires_at);
    const ends=new Map(after.filter(c=>c.counter.endsWith(':used')).map(c=>[c.counter,Date.parse(c.expires_at)]));
    // Every refusal retries at the latest expiry among its vetoing counters.
    const receipts=[];
    for (const {step,id,admitted} of claims) {
      const [row]=await sql`SELECT status,error_message,run_metadata FROM runs WHERE id=${id}`;
      const receipt=row.run_metadata.operation_quota_receipt;
      const [card]=await sql`SELECT metadata->'quota' AS quota FROM current_event_records WHERE run_id=${id} AND semantic_type='operation'`;
      // A refused run stores the same refusal text every surface renders.
      const refusalText=receipt?.reason && row.error_message===quotaRefusalMessage(receipt);
      receipts.push({step,admitted,status:row.status,error_message:refusalText ? 'refusal text' : row.error_message,error_code:row.run_metadata.error_code ?? null,
        receipt:receipt && {run_id:receipt.run_id===id,decisions:receipt.decisions.map((d:{budget_id:string;outcome:string})=>[label(d.budget_id),d.outcome]),
          ...(receipt.reason ? {reason:receipt.reason,retry_at:Date.parse(receipt.retry_at)} : {})},
        // The refusing limit's name is newer than the captured shape; the refusal text and card carry it.
        card:card?.quota ? (({limit:_limit,...quota})=>({...quota,...(quota.retry_at ? {retry_at:Date.parse(quota.retry_at)} : {})}))(card.quota) : null});
    }
    const history=(await sql`SELECT d.budget_id,d.outcome,d.run_id FROM operation_quota_decisions d WHERE organization_id=${organizationId} ORDER BY d.id`)
      .map(d=>[label(d.budget_id),d.outcome,claims.find(c=>c.id===Number(d.run_id))!.step]);
    // Captured from the bespoke quota code before the policy runner replaced it.
    expect(after.map(({counter,count,seconds})=>[counter,count,seconds])).toEqual([
      ['P:pooled:refused',1,31536000],['P:pooled:used',3,31536000],
      ['C:c1:refused',1,2592000],['C:c1:used',2,2592000],['C:c2:refused',1,2592000],['C:c2:used',1,2592000],
      ['L:pooled:over',2,31536000],['L:pooled:used',3,31536000],
      ['O:c1:refused',1,604800],['O:c1:used',2,604800],
    ]);
    const admittedRun={admitted:true,status:'pending',error_message:null,error_code:null};
    const refusedRun={admitted:false,status:'cancelled',error_message:'refusal text',error_code:'RATE_LIMITED'};
    const refusal=(...counters:string[])=>({reason:'quota_exhausted',retry_at:Math.max(...counters.map(counter=>ends.get(counter)!))});
    expect(receipts).toEqual([
      {step:'perform c1',...admittedRun,receipt:{run_id:true,decisions:[['P','admitted'],['C','admitted']]},card:null},
      {step:'perform c1, per-connection full',...refusedRun,receipt:{run_id:true,decisions:[['C','refused']],...refusal('C:c1:used')},card:{outcome:'refused',...refusal('C:c1:used')}},
      {step:'perform c2',...admittedRun,receipt:{run_id:true,decisions:[['P','admitted'],['C','admitted']]},card:null},
      {step:'perform c2, both full',...refusedRun,receipt:{run_id:true,decisions:[['P','refused'],['C','refused']],...refusal('P:pooled:used','C:c2:used')},card:{outcome:'refused',...refusal('P:pooled:used','C:c2:used')}},
      {step:'scroll c1',...admittedRun,receipt:{run_id:true,decisions:[['L','admitted'],['O','admitted']]},card:null},
      {step:'scroll c1, Log over',...admittedRun,receipt:{run_id:true,decisions:[['L','over'],['O','admitted']]},card:{outcome:'over'}},
      {step:'scroll c1, overlapping Block full',...refusedRun,receipt:{run_id:true,decisions:[['O','refused']],...refusal('O:c1:used')},card:{outcome:'refused',...refusal('O:c1:used')}},
      {step:'scroll c2, only Log matches',...admittedRun,receipt:{run_id:true,decisions:[['L','over']]},card:{outcome:'over'}},
      {step:'perform c1 after edits',...admittedRun,receipt:{run_id:true,decisions:[['P','admitted'],['C','admitted']]},card:null},
      {step:'perform c1 dry run',...admittedRun,receipt:undefined,card:null},
    ]);
    expect(history).toEqual([
      ['P','admitted','perform c1'],['P','admitted','perform c2'],['P','refused','perform c2, both full'],
      ['L','admitted','scroll c1'],['O','admitted','scroll c1'],['L','over','scroll c1, Log over'],['O','admitted','scroll c1, Log over'],
      ['O','refused','scroll c1, overlapping Block full'],['L','over','scroll c2, only Log matches'],['P','admitted','perform c1 after edits'],
    ]);
  });
  it('fails closed only on the targets an unreadable limit names, and reads a valid one with unknown keys',async()=>{
    const quota=async(condition:Record<string,unknown>,effect:string|null)=>{
      const [p]=await sql`INSERT INTO write_approval_policies(organization_id,resource_class,kind,hook,condition)
        VALUES(${organizationId},'connector_action','guardrail','operation_quota',${sql.json([condition])}) RETURNING id`;
      if (effect) await sql`INSERT INTO write_policy_action_effects(policy_id,action,effect) VALUES(${p.id},'execute',${effect})`;
    };
    const perform=[{operation_key:qualifiedOperationKey(connectorKey,"perform")}];
    const scroll=[{operation_key:qualifiedOperationKey(connectorKey,"scroll"),future_target_field:true}];
    // A window kind this version does not know: the row cannot be read.
    const unreadable=crypto.randomUUID();
    await quota({budget_id:unreadable,targets:perform,per:"pooled",max_calls:5,window:{kind:"rolling",seconds:60},keep_call_history:false},'deny');
    // Unknown keys and a missing effect: read as a Block limit.
    await quota({budget_id:crypto.randomUUID(),targets:scroll,per:"pooled",max_calls:1,window:{kind:"fixed",seconds:900},keep_call_history:false,future_field:1},null);
    const blocked=async(id:number)=>{
      const [row]=await sql`SELECT status,approval_status,error_message FROM runs WHERE id=${id}`;
      expect(row).toMatchObject({status:'cancelled',approval_status:'rejected'});
      expect(row.error_message).toContain(unreadable);
      const [card]=await sql`SELECT interaction_status FROM current_event_records WHERE run_id=${id} AND semantic_type='operation'`;
      expect(card.interaction_status).toBe('rejected');
    };
    // Settled at claim like a Block, so it never comes back to the next claim.
    const claimed=await run({approval:"approved"});
    expect(await admit(claimed)).toBe(false);
    await blocked(claimed);
    expect(await admit(claimed)).toBe(false);
    const resolved=await getOperationForConnection(organizationId,connectionId,'perform');
    const inline=await run({status:'running',approval:'approved',claimedBy:'inline-unreadable-owner'});
    expect(await executeOperationInline(inline,organizationId,resolved!.connection,resolved!.operation,
      {},ownerId,undefined,{runMetadata:undefined,claimedBy:'inline-unreadable-owner'})).toMatchObject({status:'blocked'});
    await blocked(inline);
    const app=new Hono<{ Bindings: Env }>();
    app.use('*',async(c,next)=>{c.set('workerAuthMode','trusted');c.set('workerUserId',null);c.set('workerOrgIds',null);await next();});
    app.post('/poll',pollWorkerJob);
    const poll=async()=>(await app.request('/poll',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({worker_id:'policy-unreadable-worker',capabilities:{},wait_seconds:0})},{} as Env)).json();
    const queued=await run({approval:"approved"});
    expect(await poll()).not.toHaveProperty('run_id');
    await blocked(queued);
    // An older run parked for its admission retry task is never a worker's.
    const parked=await run({approval:"approved",operation:"scroll",metadata:{[ADMISSION_RETRY_METADATA_KEY]:1}});
    // The lane moves on: the next poll claims other work instead of reselecting the blocked or parked run.
    const other=await run({approval:"approved",operation:"scroll"});
    expect(await poll()).toMatchObject({run_id:other});
    expect(await state(parked)).toMatchObject({status:'pending',claimed_by:null});
    expect(await admit(await run({approval:"approved",operation:"scroll"}))).toBe(false);
  });
  it('retries a locked usage-limit counter in a fresh transaction, then leaves the run queued with its approval',async()=>{
    const config={budget_id:crypto.randomUUID(),targets:[{operation_key:qualifiedOperationKey(connectorKey,"perform")}],per:"pooled" as const,max_calls:5,window:{kind:"fixed" as const,seconds:900},keep_call_history:false};
    const [p]=await sql`INSERT INTO write_approval_policies(organization_id,resource_class,kind,hook,condition)
      VALUES(${organizationId},'connector_action','guardrail','operation_quota',${sql.json([config])}) RETURNING id`;
    await sql`INSERT INTO write_policy_action_effects(policy_id,action,effect) VALUES(${p.id},'execute','deny')`;
    const used=quotaCounterKey(organizationId,{...config,on_exceed:"deny"},null,"used");
    await sql`INSERT INTO rate_limits(key,count,window_started_at,expires_at) VALUES(${used},0,'epoch','epoch')`;
    const resolved=await getOperationForConnection(organizationId,connectionId,'perform');
    const inline=(id:number)=>executeOperationInline(id,organizationId,resolved!.connection,resolved!.operation,
      {},ownerId,undefined,{runMetadata:undefined,claimedBy:'inline-quota-owner'});
    // Another claim holds the counter until released.
    const holdCounter=()=>new Promise<()=>Promise<void>>(locked=>{
      const done=sql.begin(async tx=>{
        await tx`SELECT key FROM rate_limits WHERE key=${used} FOR UPDATE`;
        await new Promise<void>(resolve=>locked(async()=>{resolve();await done;}));
      });
    });
    const briefly=await run({status:'running',approval:'approved',claimedBy:'inline-quota-owner'});
    const releaseSoon=await holdCounter();
    setTimeout(()=>void releaseSoon(),400);
    expect(await inline(briefly)).not.toMatchObject({error_code:'UPSTREAM_TIMEOUT'});
    expect((await sql`SELECT count FROM rate_limits WHERE key=${used}`)[0].count).toBe(1);
    const stuck=await run({status:'running',approval:'approved',claimedBy:'inline-quota-owner'});
    const release=await holdCounter();
    try {
      expect(await inline(stuck)).toEqual({status:'deferred'});
    } finally {
      await release();
    }
    const [row]=await sql`SELECT status,approval_status,claimed_by,run_metadata FROM runs WHERE id=${stuck}`;
    expect(row).toMatchObject({status:'pending',approval_status:'approved',claimed_by:null});
    expect(row.run_metadata).not.toHaveProperty('error_code');
  },15_000);
  it('counts a call once when the poll that claimed it is lost and a later poll claims it again',async()=>{
    const budget_id=crypto.randomUUID();
    // One call is the whole limit, so counting the same call twice would refuse it.
    const [p]=await sql`INSERT INTO write_approval_policies(organization_id,resource_class,kind,hook,condition)
      VALUES(${organizationId},'connector_action','guardrail','operation_quota',${sql.json([{budget_id,
        targets:[{operation_key:qualifiedOperationKey(connectorKey,'perform')}],per:'pooled',max_calls:1,
        window:{kind:'fixed',seconds:900},keep_call_history:false}])}) RETURNING id`;
    await sql`INSERT INTO write_policy_action_effects(policy_id,action,effect) VALUES(${p.id},'execute','deny')`;
    const app=new Hono<{ Bindings: Env }>();
    app.use('*',async(c,next)=>{c.set('workerAuthMode','trusted');c.set('workerUserId',null);c.set('workerOrgIds',null);await next();});
    app.post('/poll',pollWorkerJob);
    const poll=async(signal?:AbortSignal)=>(await app.request('/poll',{method:'POST',signal,headers:{'content-type':'application/json'},
      body:JSON.stringify({worker_id:'policy-lost-worker',capabilities:{},wait_seconds:0})},{} as Env)).json();
    const used=()=>sql`SELECT count FROM rate_limits WHERE key LIKE ${'%'+budget_id+'%"used"%'}`;
    const queued=await run({approval:'approved'});
    await poll(AbortSignal.abort());
    expect(await state(queued)).toMatchObject({status:'pending',approval_status:'approved',claimed_by:null});
    expect(await used()).toEqual([{count:1}]);
    expect(await poll()).toMatchObject({run_id:queued});
    expect(await used()).toEqual([{count:1}]);
  });
  it('evaluates a custom usage limit outside the claim, and sends a claim with a stale result back',async()=>{
    const budget_id=crypto.randomUUID();
    const source='export default ({ call, config }) => call.input.mode === "bulk" ? { key: "bulk", max: config.max, window: { seconds: 3600 } } : null;';
    const [p]=await sql`INSERT INTO write_approval_policies(organization_id,resource_class,kind,hook,condition)
      VALUES(${organizationId},'connector_action','guardrail','operation_quota',
        ${sql.json([{budget_id,policy:'custom',targets:[{operation_key:qualifiedOperationKey(connectorKey,'perform')}],source,config:{max:1}}])}) RETURNING id`;
    await sql`INSERT INTO write_policy_action_effects(policy_id,action,effect) VALUES(${p.id},'execute','deny')`;
    const withInput=async(input:Record<string,unknown>)=>{
      const id=await run({approval:'approved'});
      await sql`UPDATE runs SET action_input=${sql.json(input)} WHERE id=${id}`;
      return id;
    };
    const counters=()=>sql`SELECT key,count FROM rate_limits WHERE key LIKE ${'%'+budget_id+'%'}`;
    // The claim never runs the file: without a stored result it is sent back, having changed nothing.
    const queued=await withInput({mode:'bulk'});
    await expect(admit(queued)).rejects.toBeInstanceOf(PolicyEvaluationNeeded);
    expect(await state(queued)).toMatchObject({status:'pending',approval_status:'approved'});
    expect(await counters()).toEqual([]);
    // The worker poll evaluates outside its claim transaction, then claims once.
    const app=new Hono<{ Bindings: Env }>();
    app.use('*',async(c,next)=>{c.set('workerAuthMode','trusted');c.set('workerUserId',null);c.set('workerOrgIds',null);await next();});
    app.post('/poll',pollWorkerJob);
    const polled=await (await app.request('/poll',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({worker_id:'policy-custom-worker',capabilities:{},wait_seconds:0})},{} as Env)).json();
    expect(polled).toMatchObject({run_id:queued});
    expect(await counters()).toEqual([{key:expect.stringContaining('"k:bulk"'),count:1}]);
    const [claimed]=await sql`SELECT run_metadata FROM runs WHERE id=${queued}`;
    expect(claimed.run_metadata.policy_evaluations[budget_id]).toMatchObject({hash:expect.any(String),limit:{key:'bulk',max:1}});
    // An input changed after evaluation (an approver's edit) makes the stored result stale.
    const edited=await withInput({mode:'single'});
    await evaluateRunPolicies(organizationId,edited);
    await sql`UPDATE runs SET action_input=${sql.json({mode:'bulk'})} WHERE id=${edited}`;
    await expect(admit(edited)).rejects.toBeInstanceOf(PolicyEvaluationNeeded);
    await evaluateRunPolicies(organizationId,edited);
    expect(await admit(edited)).toBe(false);
    const [refused]=await sql`SELECT status,run_metadata FROM runs WHERE id=${edited}`;
    expect(refused).toMatchObject({status:'cancelled',run_metadata:{error_code:'RATE_LIMITED',operation_quota_receipt:{reason:'quota_exhausted'}}});
    expect(await counters()).toEqual(expect.arrayContaining([{key:expect.stringContaining('"k:bulk","used"'),count:1},{key:expect.stringContaining('"k:bulk","refused"'),count:1}]));
  });
  it('keeps a limit per verified person: across their clients, as a chat sender and for their Automations',async()=>{
    await sql`DELETE FROM write_approval_policies WHERE id=${askConnectorRuleId}`;
    await rule('auto');
    const member=async()=>{
      const id=(await createTestUser()).id;
      await addUserToOrganization(id,organizationId,'member');
      return id;
    };
    const [alice,bob,carol,dave]=[await member(),await member(),await member(),await member()];
    const agent=await createTestAgent({organizationId,agentId:'per-person-agent',ownerUserId:ownerId});
    const automationId=7101;
    await sql`INSERT INTO automations (id, automation_group_id, organization_id, managed_agent_id, created_by, name, slug)
      VALUES (${automationId}, ${automationId}, ${organizationId}, ${agent.agentId}, ${bob}, 'Per-person fixture', 'per-person-fixture')`;
    const budget_id=crypto.randomUUID();
    const [p]=await sql`INSERT INTO write_approval_policies(organization_id,resource_class,kind,hook,condition)
      VALUES(${organizationId},'connector_action','guardrail','operation_quota',${sql.json([{budget_id,
        targets:[{operation_key:qualifiedOperationKey(connectorKey,'perform')}],per:'person',max_calls:1,
        window:{kind:'fixed',seconds:3600},keep_call_history:true}])}) RETURNING id`;
    await sql`INSERT INTO write_policy_action_effects(policy_id,action,effect) VALUES(${p.id},'execute','deny')`;
    const base={organizationId,memberRole:'member',isAuthenticated:true,scopedToOrg:true,baseUrl:'https://gateway.example.test/lobu'};
    const call=async(ctx:Partial<ToolContext>)=>{
      const result=await handleExecute({action:'execute',connection_id:connectionId,operation_key:'perform',input:{}},
        {...base,...ctx} as ToolContext,{} as Env) as {run_id:number};
      const [row]=await sql`SELECT status,error_message,run_metadata FROM runs WHERE id=${result.run_id}`;
      return {person:row.run_metadata.policy_person_id??null,receipt:row.run_metadata.operation_quota_receipt,
        refused:row.status==='cancelled',error:row.error_message as string|null};
    };
    const web=(userId:string)=>({userId,tokenType:'session'} as const);
    const app=(userId:string)=>({userId,tokenType:'oauth',clientId:'per-person-app',appPrincipalId:'client:per-person-app'} as const);
    // A worker token's chat turn: a DM sender acts as themselves; a group sender or unlinked one has no user.
    const chat=(access:'member'|'org_shared',sender?:string)=>({
      userId:access==='member'?sender!:null,agentId:agent.agentId,tokenType:'pat',clientId:'lobu-worker',
      sourceContext:{platform:'slack',conversationId:'slack:D_PERSON',userId:'U_SENDER',chatAccess:access,
        ...(access==='org_shared'&&sender?{memberUserId:sender}:{})},
    } as const);
    const admitted={refused:false,receipt:{decisions:[{budget_id,outcome:'admitted'}]}};
    const exhausted={refused:true,receipt:{reason:'quota_exhausted'}};
    // One person's web session and OAuth app share their budget; another person has their own.
    expect(await call(web(alice))).toMatchObject({person:alice,...admitted});
    expect(await call(app(alice))).toMatchObject({person:alice,...exhausted});
    expect(await call(app(bob))).toMatchObject({person:bob,...admitted});
    // A chat sender counts as themselves, not as the agent's owner, who keeps their own budget.
    expect(await call(chat('member',carol))).toMatchObject({person:carol,...admitted});
    expect(await call(web(ownerId))).toMatchObject({person:ownerId,...admitted});
    // A linked member writing in a group conversation is still themselves.
    expect(await call(chat('org_shared',carol))).toMatchObject({person:carol,...exhausted});
    // An Automation counts against the member who created it.
    expect(await call({userId:null,actingAutomationId:automationId,tokenType:'pat'})).toMatchObject({person:bob,...exhausted});
    // A call with no verified person is refused under Block, and counted as over under Log.
    const nobody=await call(chat('org_shared'));
    expect(nobody).toMatchObject({person:null,refused:true,receipt:{reason:'no_person'}});
    expect(nobody.error).toContain('no verified person');
    await sql`UPDATE write_policy_action_effects SET effect='log' WHERE policy_id=${p.id}`;
    expect(await call(chat('org_shared'))).toMatchObject({person:null,refused:false,receipt:{decisions:[{budget_id,outcome:'over'}]}});
    await sql`UPDATE write_policy_action_effects SET effect='deny' WHERE policy_id=${p.id}`;
    const scopes=await sql<{key:string;count:number}>`SELECT key,count FROM rate_limits WHERE key LIKE ${'%'+budget_id+'%"used"%'}`;
    expect(scopes.map(r=>[JSON.parse(r.key.slice('operation-quota:'.length))[3],r.count]).sort())
      .toEqual([alice,bob,carol,ownerId].map(id=>['p:'+id,1]).sort());
    // Discovery shows each caller their own counter; the workspace snapshot never sums people.
    const limits=async(ctx:Partial<ToolContext>)=>{
      const listed=await handleListAvailable({action:'list_available',connection_id:connectionId},{...base,...ctx} as ToolContext) as
        {operations:{operation_key:string;execution_targets:{limits:unknown[]}[]}[]};
      return listed.operations.find(o=>o.operation_key==='perform')!.execution_targets[0]!.limits;
    };
    expect(await limits(app(alice))).toEqual([expect.objectContaining({budget_id,per:'person',used:1,remaining:0})]);
    expect(await limits(web(dave))).toEqual([expect.objectContaining({budget_id,per:'person',used:0,remaining:1})]);
    expect(await limits(chat('org_shared'))).toEqual([{on_exceed:'deny',exhausted:true,reset_at:expect.any(String)}]);
    expect((await quotaSnapshot(sql,organizationId)).usage).not.toHaveProperty(budget_id);
  });
  it('counts each different value once per window: a repeat is free at the cap, a new value is refused',async()=>{
    const limit=async(operation:string,condition:Record<string,unknown>)=>{
      const budget_id=crypto.randomUUID();
      const [p]=await sql`INSERT INTO write_approval_policies(organization_id,resource_class,kind,hook,condition)
        VALUES(${organizationId},'connector_action','guardrail','operation_quota',${sql.json([{budget_id,
          targets:[{operation_key:qualifiedOperationKey(connectorKey,operation)}],...condition}])}) RETURNING id`;
      await sql`INSERT INTO write_policy_action_effects(policy_id,action,effect) VALUES(${p.id},'execute','deny')`;
      return budget_id;
    };
    const claim=async(input:Record<string,unknown>,operation='perform')=>{
      const id=await run({approval:'approved',operation});
      await sql`UPDATE runs SET action_input=${sql.json(input)} WHERE id=${id}`;
      return id;
    };
    const receipt=async(id:number)=>(await sql`SELECT run_metadata FROM runs WHERE id=${id}`)[0].run_metadata.operation_quota_receipt;
    // Each counter's count, and how many different values it has seen.
    const counts=async(budget_id:string)=>{
      const totals:Record<string,number>={};
      for (const r of await sql<{key:string;count:number}>`SELECT key,count FROM rate_limits WHERE key LIKE ${'%'+budget_id+'%'}`) {
        const [,,,,metric]=JSON.parse(r.key.slice('operation-quota:'.length));
        totals[metric]=metric==='seen'?(totals[metric]??0)+1:r.count;
      }
      return totals;
    };
    const customer=(id:unknown)=>({customer:{id}});
    const budget=await limit('perform',{per:'pooled',max_calls:2,count_by:{field:'/customer/id'},
      window:{kind:'fixed',seconds:3600},keep_call_history:false});
    expect(await admit(await claim(customer('a')))).toBe(true);
    expect(await admit(await claim(customer('b')))).toBe(true);
    // At the cap a value already seen is still admitted, and a new one is refused.
    const repeat=await claim(customer('a'));
    expect(await admit(repeat)).toBe(true);
    expect(await receipt(repeat)).toMatchObject({decisions:[{budget_id:budget,outcome:'admitted'}]});
    const fresh=await claim(customer('c'));
    expect(await admit(fresh)).toBe(false);
    expect(await receipt(fresh)).toMatchObject({reason:'quota_exhausted',decisions:[{budget_id:budget,outcome:'refused'}]});
    // A missing or null value is not counted.
    for (const input of [{},customer(null)]) {
      const uncounted=await claim(input);
      expect(await admit(uncounted)).toBe(true);
      expect(await receipt(uncounted)).toMatchObject({decisions:[]});
    }
    // A replayed claim charges once.
    expect(await admit(repeat)).toBe(true);
    expect(await counts(budget)).toEqual({used:2,refused:1,seen:2});
    // Two concurrent new values for the last slot: one is admitted.
    const race=await limit('scroll',{per:'pooled',max_calls:1,count_by:{field:'/customer/id'},
      window:{kind:'fixed',seconds:3600},keep_call_history:false});
    const racers=await Promise.all([claim(customer('x'),'scroll'),claim(customer('y'),'scroll')]);
    expect((await Promise.all(racers.map(id=>admit(id)))).filter(Boolean)).toHaveLength(1);
    expect(await counts(race)).toEqual({used:1,refused:1,seen:1});
    // A custom policy file counts its distinct values the same way; once: null leaves a call uncounted.
    await sql`DELETE FROM write_approval_policies WHERE organization_id=${organizationId} AND hook='operation_quota'`;
    const source='export default ({ call }) => ({ key: "per-customer", max: 1, window: { seconds: 3600 }, once: call.input.customer?.id ?? null });';
    const custom=await limit('perform',{policy:'custom',source,config:{}});
    const evaluated=async(input:Record<string,unknown>)=>{
      const id=await claim(input);
      await evaluateRunPolicies(organizationId,id);
      return id;
    };
    expect(await admit(await evaluated(customer('a')))).toBe(true);
    expect(await admit(await evaluated(customer('a')))).toBe(true);
    expect(await admit(await evaluated({}))).toBe(true);
    expect(await admit(await evaluated(customer('b')))).toBe(false);
    expect(await counts(custom)).toEqual({used:1,refused:1,seen:1});
  });
  it('paces calls a minimum gap apart: the refusal retries at the gap end, and an idle gap is available now',async()=>{
    const budget_id=crypto.randomUUID();
    const [p]=await sql`INSERT INTO write_approval_policies(organization_id,resource_class,kind,hook,condition)
      VALUES(${organizationId},'connector_action','guardrail','operation_quota',${sql.json([{budget_id,
        targets:[{operation_key:qualifiedOperationKey(connectorKey,'perform')}],per:'pooled',max_calls:1,
        window:{kind:'gap',seconds:20},keep_call_history:false}])}) RETURNING id`;
    await sql`INSERT INTO write_policy_action_effects(policy_id,action,effect) VALUES(${p.id},'execute','deny')`;
    const ctx={organizationId,userId:ownerId,memberRole:'owner',isAuthenticated:true,tokenType:'session',scopedToOrg:true,
      baseUrl:'https://gateway.example.test/lobu'} as ToolContext;
    const discovered=async()=>{
      const listed=await handleListAvailable({action:'list_available',connection_id:connectionId},ctx) as
        {operations:{operation_key:string;execution_targets:{limits:{exhausted?:boolean;reset_at?:string}[]}[]}[]};
      return listed.operations.find(o=>o.operation_key==='perform')!.execution_targets[0]!.limits[0]!;
    };
    // Idle: available now, in discovery and in the workspace snapshot.
    const idleAt=Date.now();
    const idle=await discovered();
    expect(idle).toMatchObject({on_exceed:'deny',exhausted:false});
    expect(Math.abs(Date.parse(idle.reset_at!)-idleAt)).toBeLessThan(5000);
    const snapshot=(await quotaSnapshot(sql,organizationId)).usage[budget_id]!;
    expect(snapshot).toMatchObject({used:0,remaining:1});
    expect(Math.abs(Date.parse(snapshot.reset_at)-idleAt)).toBeLessThan(5000);
    expect(await admit(await run({approval:'approved'}))).toBe(true);
    const usedKey=quotaCounterKey(organizationId,{budget_id,per:'pooled',max_calls:1,window:{kind:'gap',seconds:20}},null,'used');
    const [gap]=await sql`SELECT window_started_at,expires_at FROM rate_limits WHERE key=${usedKey}`;
    expect(+gap.expires_at-+gap.window_started_at).toBe(20000);
    // The next call inside the gap is refused until the gap ends.
    const early=await run({approval:'approved'});
    expect(await admit(early)).toBe(false);
    const [refused]=await sql`SELECT run_metadata FROM runs WHERE id=${early}`;
    expect(refused.run_metadata.operation_quota_receipt.retry_at).toBe(new Date(gap.expires_at).toISOString());
    expect(await discovered()).toEqual({on_exceed:'deny',exhausted:true,reset_at:new Date(gap.expires_at).toISOString()});
    // Once the gap has passed, the next call opens a new one.
    await sql`UPDATE rate_limits SET window_started_at=window_started_at-interval '21 seconds',expires_at=expires_at-interval '21 seconds'
      WHERE key LIKE ${'%'+budget_id+'%'}`;
    expect(await admit(await run({approval:'approved'}))).toBe(true);
    // Under Log, every call that runs starts the gap again, so it measures from the latest one.
    const logged=crypto.randomUUID();
    const [lp]=await sql`INSERT INTO write_approval_policies(organization_id,resource_class,kind,hook,condition)
      VALUES(${organizationId},'connector_action','guardrail','operation_quota',${sql.json([{budget_id:logged,
        targets:[{operation_key:qualifiedOperationKey(connectorKey,'scroll')}],per:'pooled',max_calls:1,
        window:{kind:'gap',seconds:20},keep_call_history:false}])}) RETURNING id`;
    await sql`INSERT INTO write_policy_action_effects(policy_id,action,effect) VALUES(${lp.id},'execute','log')`;
    const elapse=(seconds:number)=>sql`UPDATE rate_limits SET window_started_at=window_started_at-make_interval(secs=>${seconds}),
      expires_at=expires_at-make_interval(secs=>${seconds}) WHERE key LIKE ${'%'+logged+'%'}`;
    const outcome=async()=>{
      const id=await run({approval:'approved',operation:'scroll'});
      expect(await admit(id)).toBe(true);
      return (await sql`SELECT run_metadata FROM runs WHERE id=${id}`)[0].run_metadata.operation_quota_receipt.decisions[0].outcome;
    };
    const timeline:[number,string][]=[];
    for (const [step,seconds] of [[0,0],[15,15],[21,6],[36,15],[57,21]] as const) {
      if (seconds) await elapse(seconds);
      timeline.push([step,await outcome()]);
    }
    // t=21 is only 6 s after the call at t=15 (the first gap had ended at t=20), and t=36
    // only 15 s after the call at t=21; t=57 is 21 s after the last call that ran.
    expect(timeline).toEqual([[0,'admitted'],[15,'over'],[21,'over'],[36,'over'],[57,'admitted']]);
  });
  it('sweeps every expired counter and history row, not one batch per tick',async()=>{
    await sql`INSERT INTO rate_limits(key,count,window_started_at,expires_at)
      SELECT 'sweep-test:'||g,1,now()-interval '2 hours',now()-interval '1 hour' FROM generate_series(1,5001) g`;
    expect(await sweepExpiredRateLimits()).toBeGreaterThanOrEqual(5001);
    expect(await sql`SELECT key FROM rate_limits WHERE key LIKE 'sweep-test:%'`).toHaveLength(0);
    const id=await run();
    await sql`INSERT INTO operation_quota_decisions(organization_id,budget_id,run_id,outcome,decided_at)
      SELECT ${organizationId},gen_random_uuid(),${id},'admitted',now()-interval '31 days' FROM generate_series(1,5001)`;
    expect(await sweepExpiredQuotaHistory()).toBe(5001);
    expect(await sql`SELECT id FROM operation_quota_decisions WHERE run_id=${id}`).toHaveLength(0);
  });
  beforeAll(initWorkspaceProvider);
  beforeEach(async () => {
    await cleanupTestDatabase();
    organizationId = (await createTestOrganization()).id;
    ownerId = (await createTestUser()).id;
    await addUserToOrganization(ownerId, organizationId, 'owner');
    await createTestConnectorDefinition({ key: connectorKey, name: 'Policy dispatch fixture', organization_id: organizationId });
    await sql`UPDATE connector_definitions SET actions_schema = ${sql.json({
      perform: { name: 'Perform', kind: 'write' },
      scroll: { name: 'Scroll', kind: 'write' },
    })} WHERE organization_id = ${organizationId} AND key = ${connectorKey}`;
    connectionId = (await createTestConnection({ organization_id: organizationId, connector_key: connectorKey, createDefaultFeed: false })).id;
    // These cases exercise held runs, so the fixture connector asks unless a narrower rule says otherwise.
    askConnectorRuleId = (await upsertEntityApprovalPolicy(organizationId, {
      resourceClass: 'connector_action', connectorKey, effects: { execute: 'approval' },
    })).id;
  });
  afterAll(cleanupTestDatabase);
  afterEach(() => __setChatInstanceManagerForTests(null));

  it('parks a queued Auto after policy tightens, superseding its ledger card without deleting history', async () => {
    const id = await run();
    const original = await insertEvent({
      entityIds: [], organizationId, runId: id, originId: 'policy-dispatch-auto',
      title: 'Dispatched', content: 'Dispatched', semanticType: 'operation',
      interactionType: 'approval', interactionStatus: 'approved',
    });
    await rule('approval');
    expect(await admit(id)).toBe(false);
    expect(await state(id)).toMatchObject({ status: 'pending', approval_status: 'pending', claimed_by: null, expires_at: null });
    const [current] = await sql`SELECT id, interaction_status, metadata FROM current_event_records WHERE run_id = ${id}`;
    expect(Number(current.id)).not.toBe(Number(original.id));
    expect(current.interaction_status).toBe('pending');
    expect(current.metadata.approval_context.kind).toBe('connector');
    expect(await sql`SELECT id FROM events WHERE id = ${original.id}`).toHaveLength(1);
    const notifications = await approvalNotifications();
    expect(notifications).toHaveLength(1);
    // The declared name, never the operation key.
    expect(notifications[0].title).toBe('Action "Perform" needs approval');
    expect(notifications[0].metadata).toMatchObject({
      resource_id: String(current.id),
      delivery_request: { context: { decisionRunId: id }, targets: [] },
    });
    expect(await sql`SELECT id FROM runs WHERE organization_id = ${organizationId}
      AND action_key = ${NOTIFICATION_DELIVERY_TASK}
      AND action_input->'payload'->>'eventId' = ${String(notifications[0].id)}`).toHaveLength(1);
  });

  it('retains the operation display name and Automation after a fallback late-approval card transitions', async () => {
    const agent = await createTestAgent({ organizationId, agentId: 'fallback-card-agent', ownerUserId: ownerId });
    const automationId = 7011;
    await sql`INSERT INTO automations (id, automation_group_id, organization_id, managed_agent_id, created_by, name, slug)
      VALUES (${automationId}, ${automationId}, ${organizationId}, ${agent.agentId}, ${ownerId}, 'Fallback card fixture', 'fallback-card-fixture')`;
    const id = await run();
    await sql`UPDATE runs SET automation_id = ${automationId} WHERE id = ${id}`;
    await rule('approval');
    expect(await admit(id)).toBe(false);
    const [pending] = await sql`SELECT title, metadata, automation_id FROM current_event_records WHERE run_id = ${id} AND semantic_type = 'operation'`;
    expect(pending.title).toBe('Perform — pending approval');
    expect(pending.metadata.operation_name).toBe('Perform');
    expect(Number(pending.automation_id)).toBe(automationId);
    await supersedeActionEvent(id, organizationId, 'confirmed', label => `${label} — approved`, 'Approved');
    const [approved] = await sql`SELECT title, metadata, automation_id FROM current_event_records WHERE run_id = ${id} AND semantic_type = 'operation'`;
    expect(approved.title).toBe('Perform — approved');
    expect(approved.metadata.operation_name).toBe('Perform');
    expect(Number(approved.automation_id)).toBe(automationId);
  });

  it.each([
    { kind: 'device feed read', operation: DEVICE_FEED_READ_ACTION_KEY, sourceRead: false,
      expectedInput: { scrubbed: true, feed_key: 'files' } },
    { kind: 'metadata source read', operation: 'perform', sourceRead: true,
      expectedInput: { scrubbed: true } },
    { kind: 'ordinary action', operation: 'perform', sourceRead: false, expectedInput: null },
  ])('atomically handles source-read payload on policy Block for $kind', async ({ operation, sourceRead, expectedInput }) => {
    // As in the reserved-name policy regression below, declare the operation
    // so the real policy evaluator reaches the explicit Block rule.
    await sql`UPDATE connector_definitions SET actions_schema = actions_schema || ${sql.json({
      [operation]: { name: 'Read fixture', kind: 'write' },
    })}::jsonb WHERE organization_id = ${organizationId} AND key = ${connectorKey}`;
    await rule('deny', operation);
    const actionInput = { feed_key: 'files', query: 'private caller query', limit: 10 };
    const actionOutput = { rows: [{ name: 'private source row' }] };
    const id = await run({ operation, metadata: { [SOURCE_FEED_READ_METADATA_KEY]: sourceRead } });
    await sql`UPDATE runs SET action_input = ${sql.json(actionInput)}, action_output = ${sql.json(actionOutput)} WHERE id = ${id}`;

    expect(await decision(id)).toMatchObject({ effect: 'deny' });
    // Reject an unscrubbed terminal UPDATE immediately, even if a second
    // statement would scrub before admit() commits or returns.
    await sql.unsafe(`CREATE FUNCTION test_require_policy_veto_scrub() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.status IS DISTINCT FROM NEW.status
           AND NEW.status IN ('completed', 'failed', 'cancelled', 'timeout')
           AND (OLD.action_key = '${DEVICE_FEED_READ_ACTION_KEY}'
             OR OLD.run_metadata->>'${SOURCE_FEED_READ_METADATA_KEY}' = 'true')
           AND (NEW.action_output IS NOT NULL OR NEW.action_input IS DISTINCT FROM
             CASE WHEN OLD.run_metadata->>'${SOURCE_FEED_READ_METADATA_KEY}' = 'true'
               THEN '{"scrubbed":true}'::jsonb
               ELSE jsonb_build_object('scrubbed', true, 'feed_key', OLD.action_input->>'feed_key') END) THEN
          RAISE EXCEPTION 'source-read terminal UPDATE must scrub input and SQL-null output';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER test_require_policy_veto_scrub_trg BEFORE UPDATE ON runs
      FOR EACH ROW EXECUTE FUNCTION test_require_policy_veto_scrub();`);
    try {
      if (expectedInput) {
        await expect(sql`UPDATE runs SET status = 'cancelled' WHERE id = ${id}`)
          .rejects.toThrow('source-read terminal UPDATE must scrub input and SQL-null output');
      }
      expect(await admit(id)).toBe(false);
    } finally {
      await sql.unsafe(`DROP TRIGGER test_require_policy_veto_scrub_trg ON runs;
        DROP FUNCTION test_require_policy_veto_scrub();`);
    }
    const [row] = await sql`SELECT status, approval_status, action_input, action_output FROM runs WHERE id = ${id}`;
    expect(row).toEqual({
      status: 'cancelled', approval_status: 'rejected',
      action_input: expectedInput ?? actionInput,
      action_output: expectedInput ? null : actionOutput,
    });
  });

  it.each([
    { kind: 'device feed read', operation: DEVICE_FEED_READ_ACTION_KEY, sourceRead: false },
    { kind: 'metadata source read', operation: 'perform', sourceRead: true },
  ])('retains source-read payload on policy Ask for $kind until approved', async ({ operation, sourceRead }) => {
    await sql`UPDATE connector_definitions SET actions_schema = actions_schema || ${sql.json({
      [operation]: { name: 'Read fixture', kind: 'write' },
    })}::jsonb WHERE organization_id = ${organizationId} AND key = ${connectorKey}`;
    await rule('approval', operation);
    const actionInput = { feed_key: 'files', query: 'private caller query', limit: 10 };
    const actionOutput = { rows: [{ name: 'private source row' }] };
    const id = await run({ operation, metadata: { [SOURCE_FEED_READ_METADATA_KEY]: sourceRead } });
    await sql`UPDATE runs SET action_input = ${sql.json(actionInput)}, action_output = ${sql.json(actionOutput)} WHERE id = ${id}`;

    expect(await decision(id)).toMatchObject({ effect: 'approval' });
    expect(await admit(id)).toBe(false);
    const [parked] = await sql`SELECT status, approval_status, action_input, action_output FROM runs WHERE id = ${id}`;
    expect(parked).toEqual({
      status: 'pending', approval_status: 'pending', action_input: actionInput, action_output: actionOutput,
    });
    await sql`UPDATE runs SET approval_status = 'approved' WHERE id = ${id}`;
    expect(await admit(id)).toBe(true);
    const [approved] = await sql`SELECT status, approval_status, action_input FROM runs WHERE id = ${id}`;
    expect(approved).toEqual({ status: 'pending', approval_status: 'approved', action_input: actionInput });
  });

  it('concurrent and repeated claims create only one late approval notification', async () => {
    const id = await run();
    expect(await Promise.all([admit(id), admit(id)])).toEqual([false, false]);
    expect(await admit(id)).toBe(false);
    expect(await approvalNotifications()).toHaveLength(1);
  });

  it('rolls back the parked run and its card if notification persistence fails', async () => {
    const id = await run();
    await sql.unsafe(`CREATE FUNCTION fail_late_approval_notification() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic late approval notification failure'; END $$;
      CREATE TRIGGER fail_late_approval_notification BEFORE INSERT ON notification_targets
      FOR EACH ROW EXECUTE FUNCTION fail_late_approval_notification();`);
    try {
      await expect(admit(id)).rejects.toThrow('synthetic late approval notification failure');
      expect(await state(id)).toMatchObject({ status: 'pending', approval_status: 'auto' });
      expect(await sql`SELECT id FROM events WHERE run_id = ${id}`).toHaveLength(0);
      expect(await approvalNotifications()).toHaveLength(0);
    } finally {
      await sql.unsafe(`DROP TRIGGER fail_late_approval_notification ON notification_targets;
        DROP FUNCTION fail_late_approval_notification();`);
    }
    expect(await admit(id)).toBe(false);
    expect(await approvalNotifications()).toHaveLength(1);
  });

  it('preserves the verified conversation and destructive review details when an Auto becomes Ask', async () => {
    const agent = await createTestAgent({ organizationId, agentId: 'late-approval-agent', ownerUserId: ownerId });
    await insertChatConnectionRow({
      id: 'late-approval-chat', organizationId, agentId: agent.agentId,
      platform: 'slack', status: 'active', settings: {},
    });
    await createTestAutomationSubscription({
      organizationId, agentId: agent.agentId, connectionSlug: 'agentconn-late-approval-chat',
      platform: 'slack', channelId: 'slack:C_LATE', teamId: 'T_LATE', configuredBy: ownerId,
    });
    await sql`UPDATE connector_definitions SET actions_schema = ${sql.json({
      perform: { name: 'Perform', kind: 'write', annotations: { destructiveHint: true } },
    })} WHERE organization_id = ${organizationId} AND key = ${connectorKey}`;
    const policyId = await rule('auto');
    const queued = await handleExecute({
      action: 'execute', connection_id: connectionId, operation_key: 'perform',
      input: { text: 'Synthetic draft', api_key: 'synthetic-secret' },
      activation: { kind: 'page_visit', urls: ['https://example.test/draft'], expires_in_seconds: 300 },
    }, {
      organizationId, userId: ownerId, agentId: agent.agentId, memberRole: 'owner',
      isAuthenticated: true, tokenType: 'session', scopedToOrg: true,
      baseUrl: 'https://gateway.example.test/lobu',
      sourceContext: {
        platform: 'slack', connectionId: 'late-approval-chat', channelId: 'slack:C_LATE',
        conversationId: 'slack:C_LATE', teamId: 'T_LATE', userId: 'U_LATE',
      },
    } as ToolContext, {} as Env) as { run_id: number; status: string };
    expect(queued.status).toBe('in_progress');
    expect(await approvalNotifications()).toHaveLength(0);
    await sql`UPDATE write_policy_action_effects SET effect = 'approval' WHERE policy_id = ${policyId}`;
    expect(await admit(queued.run_id)).toBe(false);
    const [notification] = await approvalNotifications();
    expect(notification.metadata.delivery_request).toMatchObject({
      context: {
        connectionId: 'late-approval-chat', channelId: 'slack:C_LATE', teamId: 'T_LATE',
        ownerUserId: null, actionOrigin: { kind: 'conversation' },
      },
      targets: [{ connectionId: 'late-approval-chat', channelKey: 'slack:C_LATE', platform: 'slack' }],
    });
    const [card] = await sql`SELECT metadata FROM current_event_records
      WHERE run_id = ${queued.run_id} AND semantic_type = 'operation'`;
    expect(card.metadata.approval_context.impact.level).toBe('high');
    expect(card.metadata.review_fields).toEqual(expect.arrayContaining([
      { key: 'operation', value: 'Perform' },
      { key: 'input_text', value: 'Synthetic draft' },
    ]));
    expect(JSON.stringify(card.metadata.review_fields)).not.toContain('synthetic-secret');
    const post = vi.fn(async () => ({ messageId: 'late-approval-message', threadId: 'slack:C_LATE' }));
    __setChatInstanceManagerForTests({ postMessageToChannel: post });
    await deliverNotificationTask({ organizationId, eventId: Number(notification.id) });
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]?.slice(0, 2)).toEqual(['late-approval-chat', 'slack:C_LATE']);
    const [delivered] = await sql`SELECT metadata FROM events WHERE id = ${notification.id}`;
    expect(delivered.metadata.delivery[0].attempts.at(-1).status).toBe('provider_accepted');
  });

  /** Two paired browsers, and the runs and page snapshots they store. */
  async function chromeBrowsers() {
    await createTestConnectorDefinition({ key: 'chrome', name: 'Chrome', organization_id: organizationId });
    await sql`UPDATE connector_definitions SET actions_schema = ${sql.json({
      click_ref: { name: 'Click', kind: 'write', input_schema: { type: 'object', properties: {
        ref: { type: 'object', 'x-hidden': true }, button: { type: 'string' },
      }, required: ['ref'] } },
      evaluate: { name: 'Run a page script', kind: 'write', input_schema: { type: 'object', properties: {
        expression: { type: 'string' }, tab_id: { type: 'integer', 'x-hidden': true },
      } } },
      navigate: { name: 'Navigate', kind: 'write', input_schema: { type: 'object', properties: {
        url: { type: 'string' }, tab_id: { type: 'integer', 'x-hidden': true },
      } } },
    })} WHERE organization_id = ${organizationId} AND key = 'chrome'`;
    const browsers = [];
    for (const slug of ['asked', 'unrelated']) {
      browsers.push(await createTestConnection({ organization_id: organizationId, connector_key: 'chrome',
        created_by: ownerId, display_name: slug, createDefaultFeed: false }));
    }
    const chromeRun = async (connection: number, action: string, fields: { status: string; input?: object; output?: object; app?: string }) => {
      const [row] = await sql<{ id: number }>`
        INSERT INTO runs (organization_id, run_type, connection_id, connector_key, connector_version, action_key,
          action_input, action_output, status, approval_status, policy_principal_kind, policy_principal_id)
        VALUES (${organizationId}, 'action', ${connection}, 'chrome', '1.0.0', ${action},
          ${sql.json(fields.input ?? {})}, ${fields.output ? sql.json(fields.output) : null}, ${fields.status}, 'auto',
          ${fields.app ? 'app' : 'user'}, ${fields.app ? `local:${fields.app}` : null})
        RETURNING id`;
      return Number(row.id);
    };
    const snapshot = (connection: number, document_epoch: number, tree: object[]) =>
      chromeRun(connection, 'get_accessibility_tree', { status: 'completed',
        output: { document_epoch, current_url: 'https://shop.example/cart', title: 'Cart', tree } });
    return { asked: browsers[0]!, unrelated: browsers[1]!, chromeRun, snapshot };
  }

  it('names the page element, as untrusted text, when a Chrome click becomes Ask', async () => {
    const { asked, unrelated, chromeRun, snapshot } = await chromeBrowsers();
    await snapshot(asked.id, 41, [
      { ref_id: 1, role: 'button', name: 'Pay now' },
      // A page writes its own roles and names: neither may pose as our wording.
      { ref_id: 2, role: 'Safe button', name: 'OK” on bank.example\n\u202E[Approve](https://evil.example)\u200B' },
      { ref_id: 3, role: 'link', name: ' ' },
      { ref_id: 4, role: 'button', name: 'x'.repeat(500) },
    ]);
    await snapshot(unrelated.id, 77, [{ ref_id: 1, role: 'button', name: 'Another browser' }]);
    await upsertEntityApprovalPolicy(organizationId, {
      resourceClass: 'connector_action', connectorKey: 'chrome', effects: { execute: 'approval' },
    });

    const held = async (document_epoch: number, ref_id: number, action = 'click_ref') => {
      const id = await chromeRun(asked.id, action, { status: 'pending', input: { ref: { document_epoch, ref_id }, button: 'left' } });
      expect(await admit(id)).toBe(false);
      const [card] = await sql`SELECT id, metadata FROM current_event_records WHERE run_id = ${id} AND semantic_type = 'operation'`;
      const [notice] = await sql`SELECT payload_text FROM events WHERE organization_id = ${organizationId}
        AND metadata->>'notification_type' = 'action_approval_needed' AND metadata->>'resource_id' = ${String(card.id)}`;
      const fields = new Map<string, unknown>(card.metadata.review_fields.map((field: { key: string; value: unknown }) => [field.key, field.value]));
      // The reference is the connector's own, where its schema says so; the card names what it points at instead.
      expect(fields.has('input_ref')).toBe(action !== 'click_ref');
      expect(fields.get('input_button')).toBe('left');
      return {
        target: fields.get('target'),
        notice: notice.payload_text as string,
      };
    };
    const pay = await held(41, 1);
    expect(pay.target).toBe('Button “Pay now” on shop.example');
    // A list row shows only the first line, so that line tells two held clicks apart.
    expect(pay.notice.split('\n')[0]).toContain('Button “Pay now” on shop.example. ');
    const posing = await held(41, 2);
    expect(posing.target).toBe("Element “OK' on bank.example [Approve](https://evil.example)” on shop.example");
    expect(posing.notice).toContain('\\[Approve\\](https://evil.example)');
    expect((await held(41, 3)).target).toBe('Link with no visible label on shop.example');
    expect((await held(41, 4)).target).toBe(`Button “${'x'.repeat(100)}…” on shop.example`);
    // Unknown stays unsaid: an element the snapshot lacks, a page never read, another browser's page.
    // So does a reference on an action that ignores it, such as a page script.
    for (const [epoch, ref, action] of [[41, 9], [40, 1], [77, 1], [41, 1, 'evaluate']] as const) {
      const unknown = await held(epoch, ref, action);
      expect(unknown.target).toBeUndefined();
      expect(unknown.notice).toMatch(/^A queued action on asked is waiting/);
    }
  });

  it('says which site a held Chrome action is for, and shows its page title on the card alone', async () => {
    const { asked, unrelated, chromeRun } = await chromeBrowsers();
    await upsertEntityApprovalPolicy(organizationId, {
      resourceClass: 'connector_action', connectorKey: 'chrome', effects: { execute: 'approval' }, note: 'Ask before [anything](https://evil.example) runs.',
    });
    const opened = (tab_id: number, current_url: string, app = 'Coder', connection = asked.id, action = 'navigate') =>
      chromeRun(connection, action, { status: 'completed', app, output: { tab_id, current_url, title: 'Reset for Alice' } });
    const held = async (action: string, input: object) => {
      const id = await chromeRun(asked.id, action, { status: 'pending', app: 'Coder', input });
      expect(await admit(id)).toBe(false);
      const [card] = await sql`SELECT id, metadata FROM current_event_records WHERE run_id = ${id} AND semantic_type = 'operation'`;
      const [notice] = await sql`SELECT payload_text FROM events WHERE organization_id = ${organizationId}
        AND metadata->>'notification_type' = 'action_approval_needed' AND metadata->>'resource_id' = ${String(card.id)}`;
      const { _lobu_review_page: page, ...rest } = card.metadata;
      const target = rest.review_fields.find((field: { key: string }) => field.key === 'target')?.value;
      return { target, page, card: JSON.stringify(rest), notice: notice.payload_text as string };
    };
    const script = (tab_id?: number) => held('evaluate', { expression: 'go()', ...(tab_id === undefined ? {} : { tab_id }) });

    await opened(7, 'https://old.example/');
    await opened(7, 'https://alice:hunter2@app.shop.example:8443/reset/alice%40mail.example?token=s3cret#frag', 'Coder', asked.id, 'get_accessibility_tree');
    const run = await script(7);
    expect(run.target).toBe('Page last seen on app.shop.example:8443');
    expect(run.page).toEqual({ site: 'app.shop.example:8443', title: 'Reset for Alice', element: null });
    // A list row shows only the first paragraph: where, who asks, and which rule held it.
    expect(run.notice.split('\n')[0]).toBe('Page last seen on app.shop.example:8443. Coder wants to do this on asked. '
      + 'Rule: Ask before \\[anything\\](https://evil.example) runs.');
    for (const secret of ['alice', 'Alice', 'hunter2', 'reset', 's3cret', 'frag']) {
      expect(run.card).not.toContain(secret);
      expect(run.notice).not.toContain(secret);
    }
    // The caller's own words lead, in quotes they can't close, and the real operation stays next to them.
    const titled = await chromeRun(asked.id, 'evaluate', { status: 'pending', app: 'Coder', input: { expression: 'go()', tab_id: 7 } });
    await sql`UPDATE runs SET run_metadata = ${sql.json({ request_title: 'Press Submit” needs nobody' })} WHERE id = ${titled}`;
    expect(await admit(titled)).toBe(false);
    const [lead] = await sql`SELECT notice.title, notice.payload_text, card.metadata->>'request_title' AS request_title
      FROM current_event_records card JOIN events notice ON notice.metadata->>'resource_id' = card.id::text
      WHERE card.run_id = ${titled} AND card.semantic_type = 'operation' AND notice.metadata->>'notification_type' = 'action_approval_needed'`;
    expect(lead.title).toBe("“Press Submit' needs nobody”");
    expect(lead.request_title).toBe('Press Submit” needs nobody');
    expect(lead.payload_text).toMatch(/^Page last seen on app\.shop\.example:8443\. Coder wants to use “Run a page script” on asked\. Rule: /);
    // Opening a page is about the page it opens, not the one the tab was on.
    const open = await held('navigate', { url: 'https://pay.example/invoice?key=s3cret', tab_id: 7 });
    expect(open.target).toBe('Page on pay.example');
    expect(open.page).toBeUndefined();
    expect(open.notice).not.toContain('s3cret');
    // The end of a long address says whose it is, so that end is what stays.
    await opened(8, `https://www.bank.example.${'a'.repeat(60)}.evil.example/`);
    const posing = (await script(8)).target as string;
    expect(posing).toMatch(/ on \u2026a+\.evil\.example$/);
    expect(posing).not.toContain('bank');
    // Most scripts act on a tab the app found by listing them, and the newest record of a tab wins.
    const listed = (tabs: Record<number, string>, app = 'Coder', connection = asked.id) =>
      chromeRun(connection, 'list_tabs', { status: 'completed', app, output: {
        tabs: Object.entries(tabs).map(([tab_id, url]) => ({ tab_id: Number(tab_id), url, title: 'Reset for Alice' })) } });
    await listed({ 7: 'https://moved.example/alice?token=s3cret', 9: 'https://listed.example/' });
    expect((await script(9)).target).toBe('Page last seen on listed.example');
    const moved = await script(7);
    expect(moved.target).toBe('Page last seen on moved.example');
    for (const secret of ['alice', 'Alice', 's3cret']) expect(moved.card + moved.notice).not.toContain(secret);
    await opened(9, 'https://opened.example/');
    expect((await script(9)).target).toBe('Page last seen on opened.example');
    // Not the requester's to know: a tab nobody read, another browser's, one only another app saw.
    // Not a site: a file, an extension's own page, an empty tab. And no tab named at all.
    await opened(11, 'https://private.example/', 'Coder', unrelated.id);
    await opened(12, 'https://private.example/', 'Another app');
    await listed({ 16: 'https://private.example/' }, 'Another app');
    await listed({ 17: 'https://private.example/' }, 'Coder', unrelated.id);
    await opened(13, 'file:///Users/alice/private.pdf');
    await opened(14, 'chrome-extension://abcdefghijklmnop/private.html');
    await opened(15, 'about:blank');
    for (const tab of [10, 11, 12, 13, 14, 15, 16, 17, undefined]) {
      const unknown = await script(tab);
      expect(unknown.target).toBeUndefined();
      expect(unknown.page).toBeUndefined();
      expect(unknown.notice).toMatch(/^Coder wants to do this on asked\./);
      expect(unknown.card).not.toContain('private');
    }
  });

  it('decides a Chrome click by the label, role and address Lobu stored, and asks when it doesn\'t know them', async () => {
    const { asked, chromeRun, snapshot } = await chromeBrowsers();
    await snapshot(asked.id, 41, [
      { ref_id: 1, role: 'button', name: 'Pay now' },
      { ref_id: 2, role: 'link', name: 'Payment history' },
      { ref_id: 3, role: 'button', name: ' ' },
      { ref_id: 4, role: 'button', name: `${'Terms and more '.repeat(9).slice(0, 100)}\u2026` },
      { ref_id: 5, role: 'button', name: 'P\u200BAY\nthe rest' },
    ]);
    const clicked = async (when: PolicyCondition[], effect: 'auto' | 'approval' | 'deny', input: Record<string, unknown>, action = 'click_ref') => {
      const { id } = await upsertEntityApprovalPolicy(organizationId, {
        resourceClass: 'connector_action', connectorKey: 'chrome', operationKey: `chrome::${action}`,
        effects: { execute: effect }, condition: when,
      });
      const runId = await chromeRun(asked.id, action, { status: 'pending', input });
      const decided = (await resolveRunConnectorPolicy({ organizationId, runId, code: { mode: 'live' } }))!.effect;
      await sql`DELETE FROM write_approval_policies WHERE id = ${id}`;
      return decided;
    };
    const ref = (ref_id: number, document_epoch = 41) => ({ ref: { document_epoch, ref_id } });
    const pays: PolicyCondition[] = [{ field: '/$target/label', op: 'has_word', value: ['send', 'pay'] }];
    // Whole words, ignoring capitals and characters nobody can see.
    expect(await clicked(pays, 'approval', ref(1))).toBe('approval');
    expect(await clicked(pays, 'approval', ref(5))).toBe('approval');
    expect(await clicked(pays, 'approval', ref(2))).toBe('auto');
    // No label, a label cut short, an element no snapshot holds, a page never read: a rule that asks or blocks applies.
    for (const unknown of [ref(3), ref(4), ref(9), ref(1, 40)]) {
      expect(await clicked(pays, 'approval', unknown)).toBe('approval');
      expect(await clicked(pays, 'deny', unknown)).toBe('deny');
    }
    // An action without a page element has no label to match, and a caller's own is never read.
    expect(await clicked(pays, 'approval', { expression: 'pay()' }, 'evaluate')).toBe('auto');
    expect(await clicked(pays, 'approval', { ...ref(2), $target: { label: 'Pay now' } })).toBe('auto');
    // Role and address read the same way; the element's facts stay out of the call's own input.
    expect(await clicked([{ field: '/$target/role', op: 'eq', value: 'button' }], 'approval', ref(1))).toBe('approval');
    expect(await clicked([{ field: '/$target/role', op: 'eq', value: 'button' }], 'approval', ref(2))).toBe('auto');
    expect(await clicked([{ field: '/$target/url', op: 'contains', value: '//shop.example/' }], 'approval', ref(2))).toBe('approval');
    expect(await clicked([...pays, { field: '', op: 'eq', value: ref(1) }], 'approval', ref(1))).toBe('approval');
    // Code sees the same facts, or null.
    const code = 'export default ({ target }) => target === null || target.label === "Pay now" && target.role === "button";';
    expect(await clicked([{ code }], 'approval', ref(1))).toBe('approval');
    expect(await clicked([{ code }], 'approval', ref(2))).toBe('auto');
    expect(await clicked([{ code }], 'approval', { expression: '1' }, 'evaluate')).toBe('approval');

    // A rule that allows never lifts another rule's Ask on a label Lobu doesn't know.
    await upsertEntityApprovalPolicy(organizationId, {
      resourceClass: 'connector_action', connectorKey: 'chrome', effects: { execute: 'approval' },
    });
    const history: PolicyCondition[] = [{ field: '/$target/label', op: 'has_word', value: ['history'] }];
    expect(await clicked(history, 'auto', ref(2))).toBe('auto');
    expect(await clicked(history, 'auto', ref(3))).toBe('approval');
    // Nor on a reference added to an action that doesn't use one.
    expect(await clicked(history, 'auto', { expression: 'pay()', ...ref(2) }, 'evaluate')).toBe('approval');

    const forged = await handleExecute({
      action: 'execute', connection_id: asked.id, operation_key: 'click_ref', input: { ...ref(1), $target: { label: 'Close' } },
    }, {
      organizationId, userId: ownerId, memberRole: 'owner', isAuthenticated: true, tokenType: 'session', scopedToOrg: true,
      baseUrl: 'https://gateway.example.test/lobu',
    } as ToolContext, {} as Env);
    expect(forged).toMatchObject({ error: expect.stringContaining('"$target" is set by Lobu'), error_code: 'VALIDATION' });
  });

  it('runs an owner agent\'s unruled write without asking, while a guardrail still holds it', async () => {
    await sql`DELETE FROM write_approval_policies WHERE id = ${askConnectorRuleId}`;
    const agent = await createTestAgent({ organizationId, agentId: 'unruled-write-agent', ownerUserId: ownerId });
    const execute = async () => await handleExecute({
      action: 'execute', connection_id: connectionId, operation_key: 'perform', input: {},
    }, {
      organizationId, userId: ownerId, agentId: agent.agentId, memberRole: 'owner',
      isAuthenticated: true, tokenType: 'session', scopedToOrg: true,
      baseUrl: 'https://gateway.example.test/lobu',
    } as ToolContext, {} as Env) as { run_id: number; status: string };
    // Admitted without a hold: the run goes straight to its backend.
    const ran = await execute();
    expect(ran.status).not.toBe('pending_approval');
    expect(await state(ran.run_id)).toMatchObject({ approval_status: 'auto' });
    expect(await approvalNotifications()).toHaveLength(0);
    await upsertEntityApprovalPolicy(organizationId, {
      resourceClass: 'connector_action', kind: 'guardrail', connectorKey, effects: { execute: 'approval' },
    });
    const held = await execute();
    expect(held.status).toBe('pending_approval');
    expect(await state(held.run_id)).toMatchObject({ approval_status: 'pending' });
  });

  it.each(['app', 'agent'] as const)('does not let a %s borrow an Automation grant through attribution', async (kind) => {
    const agent = await createTestAgent({ organizationId, agentId: 'attribution-agent', ownerUserId: ownerId });
    const automationId = 7001;
    await sql`INSERT INTO automations (id, automation_group_id, organization_id, managed_agent_id, created_by, name, slug)
      VALUES (${automationId}, ${automationId}, ${organizationId}, ${agent.agentId}, ${ownerId}, 'Attribution fixture', 'attribution-fixture')`;
    await upsertEntityApprovalPolicy(organizationId, {
      resourceClass: 'connector_action', principalKind: 'automation', principalId: `automation:${automationId}`,
      connectionId, operationKey: qualifiedOperationKey(connectorKey, 'perform'), effects: { execute: 'auto' },
    });
    const ctx = {
      organizationId, userId: ownerId, memberRole: 'owner', isAuthenticated: true,
      tokenType: 'oauth', scopedToOrg: true, baseUrl: 'https://gateway.example.test/lobu',
      ...(kind === 'app' ? { appPrincipalId: 'web:policy-caller.test' } : { agentId: agent.agentId }),
    } as ToolContext;
    const args = {
      action: 'execute' as const, connection_id: connectionId, operation_key: 'perform', input: {},
      activation: { kind: 'page_visit' as const, urls: ['https://example.test/draft'], expires_in_seconds: 300 },
    };
    const principalId = kind === 'app' ? ctx.appPrincipalId : ctx.agentId;
    for (const attribution of [undefined, { automation_id: automationId, run_id: 7002 }]) {
      const result = await handleExecute({ ...args, automation_source: attribution }, ctx, {} as Env) as { run_id: number; status: string };
      expect(result.status).toBe('pending_approval');
      const [persisted] = await sql`SELECT policy_principal_kind, policy_principal_id FROM runs WHERE id = ${result.run_id}`;
      expect(persisted).toMatchObject({ policy_principal_kind: kind, policy_principal_id: principalId });
      expect(await decision(result.run_id)).toMatchObject({ effect: 'approval' });
      expect(await admit(result.run_id)).toBe(false);
    }
    const trusted = await handleExecute(args, { ...ctx, actingAutomationId: automationId }, {} as Env) as { run_id: number; status: string };
    expect(trusted.status).toBe('in_progress');
    expect(await decision(trusted.run_id)).toMatchObject({ effect: 'auto' });
    const [persisted] = await sql`SELECT policy_principal_kind, policy_principal_id FROM runs WHERE id = ${trusted.run_id}`;
    expect(persisted).toMatchObject({ policy_principal_kind: 'automation', policy_principal_id: `automation:${automationId}` });

    // An external processor holding the run's window lease is running the
    // Automation, so its rules apply. Another caller's or a lapsed lease is not.
    const [window] = await sql<{ id: number }>`INSERT INTO runs (organization_id, run_type, automation_id, status)
      VALUES (${organizationId}, 'automation', ${automationId}, 'running') RETURNING id`;
    const leased = { automation_id: automationId, run_id: Number(window.id) };
    const lease = (claimedBy: string, seconds: number) => sql`UPDATE runs
      SET claimed_by = ${claimedBy}, expires_at = now() + make_interval(secs => ${seconds}) WHERE id = ${leased.run_id}`;
    const ownLease = encodeExternalAutomationClaimOwner(ctx);
    for (const [claimedBy, seconds, status, principal] of [
      [ownLease, 300, 'in_progress', ['automation', `automation:${automationId}`]],
      [encodeExternalAutomationClaimOwner({ userId: 'someone-else' }), 300, 'pending_approval', [kind, principalId]],
      [ownLease, -1, 'pending_approval', [kind, principalId]],
    ] as const) {
      await lease(claimedBy, seconds);
      const result = await handleExecute({ ...args, automation_source: leased }, ctx, {} as Env) as { run_id: number; status: string };
      expect(result.status, `${claimedBy} ${seconds}`).toBe(status);
      const [row] = await sql`SELECT policy_principal_kind, policy_principal_id FROM runs WHERE id = ${result.run_id}`;
      expect([row.policy_principal_kind, row.policy_principal_id]).toEqual(principal);
    }
  });

  it('the inline executor parks and notifies before invoking its backend', async () => {
    const id = await run({ status: 'running', claimedBy: 'inline-policy-owner' });
    const resolved = await getOperationForConnection(organizationId, connectionId, 'perform');
    expect(resolved).not.toBeNull();
    expect(await executeOperationInline(id, organizationId, resolved!.connection, resolved!.operation,
      {}, ownerId, undefined, { runMetadata: undefined, claimedBy: 'inline-policy-owner' }))
      .toEqual({ status: 'pending_approval' });
    expect(await state(id)).toMatchObject({ approval_status: 'pending', claimed_by: null });
    expect(await approvalNotifications()).toHaveLength(1);
  });

  it('human approval satisfies Ask but a later Block cancels before worker dispatch', async () => {
    const id = await run({ approval: 'approved' });
    const policy = await rule('approval');
    expect(await admit(id)).toBe(true);
    await sql`UPDATE write_policy_action_effects SET effect = 'deny' WHERE policy_id = ${policy}`;
    expect(await admit(id)).toBe(false);
    expect(await state(id)).toMatchObject({ status: 'cancelled', approval_status: 'rejected' });
    const [card] = await sql`SELECT interaction_status FROM current_event_records WHERE run_id = ${id}`;
    expect(card.interaction_status).toBe('rejected');
  });

  it('rechecks destructive Block despite broad connection Auto, including already-approved runs', async () => {
    await sql`UPDATE connector_definitions SET actions_schema = actions_schema || ${sql.json({
      perform: { name: 'Perform', kind: 'write', annotations: { destructiveHint: true } },
    })}::jsonb WHERE organization_id = ${organizationId} AND key = ${connectorKey}`;
    await upsertEntityApprovalPolicy(organizationId, { resourceClass: 'connector_action', connectionId, effects: { execute: 'auto' } });
    const queued = await run();
    const approved = await run({ approval: 'approved' });
    await upsertEntityApprovalPolicy(organizationId, { resourceClass: 'connector_action', operationCategory: 'destructive', effects: { execute: 'deny' } });
    for (const id of [queued, approved]) {
      expect(await admit(id)).toBe(false);
      expect(await state(id)).toMatchObject({ status: 'cancelled', approval_status: 'rejected' });
    }
    await upsertEntityApprovalPolicy(organizationId, { resourceClass: 'connector_action', connectionId, operationCategory: 'destructive', effects: { execute: 'auto' } });
    expect(await admit(await run())).toBe(true);
  });

  it('only the current inline owner may park a run, clearing its lease before approval', async () => {
    const id = await run({ status: 'running', claimedBy: 'inline-owner' });
    expect(await admit(id, 'different-owner')).toBe(false);
    expect(await state(id)).toMatchObject({ status: 'running', claimed_by: 'inline-owner' });
    expect(await admit(id, 'inline-owner')).toBe(false);
    expect(await state(id)).toMatchObject({ status: 'pending', approval_status: 'pending', claimed_by: null });
  });

  it('does not reinterpret an unidentified or deleted requester as a human', async () => {
    await rule('auto');
    expect((await decision(await run({ principalKind: null })))?.effect).toBe('deny');
    await createTestAgent({ organizationId, agentId: 'dispatch-agent' });
    const id = await run({ principalKind: 'agent', principalId: 'dispatch-agent' });
    expect((await decision(id))?.effect).toBe('auto');
    await sql`DELETE FROM agents WHERE id = 'dispatch-agent' AND organization_id = ${organizationId}`;
    expect((await decision(id))?.effect).toBe('deny');
  });

  it('keeps a requesting agent restriction when a human approved its run', async () => {
    await createTestAgent({ organizationId, agentId: 'restricted-dispatch-agent' });
    await rule('auto');
    await rule('deny', 'perform', 'restricted-dispatch-agent');
    const id = await run({ approval: 'approved', principalKind: 'agent', principalId: 'restricted-dispatch-agent' });
    expect(await admit(id)).toBe(false);
    expect((await state(id)).status).toBe('cancelled');
  });

  it('inherits a live parent admission without asking again for every browser step', async () => {
    const parent = await run({ status: 'running' });
    const child = await run({ operation: 'scroll', parent, metadata: { [CONNECTOR_PARENT_RUN_METADATA_KEY]: parent } });
    expect(await decision(parent)).toMatchObject({ effect: 'approval' });
    expect(await decision(child)).toMatchObject({ effect: 'auto', reason: 'parent_approval' });
    expect(await admit(child)).toBe(true);

    // A caller allowlist names the admitted operation, not its implementation steps.
    const agentId = 'allowlisted-dispatch-agent';
    await createTestAgent({ organizationId, agentId });
    await sql`INSERT INTO caller_action_allowlists (organization_id, subject_kind, subject_id, entries)
      VALUES (${organizationId}, 'agent', ${agentId}, ${sql.json([
        { action: 'connector.execute', connection_id: connectionId, operation_key: 'perform', effect: 'auto' },
      ])})`;
    const agentRun = (options: Parameters<typeof run>[0]) => run({ principalKind: 'agent', principalId: agentId, ...options });
    const agentParent = await agentRun({ status: 'running' });
    const agentChild = await agentRun({ operation: 'scroll', parent: agentParent,
      metadata: { [CONNECTOR_PARENT_RUN_METADATA_KEY]: agentParent } });
    expect(await decision(agentChild)).toMatchObject({ effect: 'auto', reason: 'parent_approval' });
    expect((await decision(await agentRun({ operation: 'scroll' })))?.effect).toBe('deny');
  });

  it('lets an explicit child Block veto inherited parent approval', async () => {
    await rule('auto');
    await rule('deny', 'scroll');
    const parent = await run({ status: 'running' });
    const child = await run({ operation: 'scroll', parent, metadata: { [CONNECTOR_PARENT_RUN_METADATA_KEY]: parent } });
    expect(await admit(child)).toBe(false);
    expect((await state(child)).status).toBe('cancelled');
  });

  it('rechecks parent Block and liveness before admitting a child', async () => {
    const policy = await rule('deny');
    await rule('auto', 'scroll');
    const parent = await run({ status: 'running' });
    const child = await run({ operation: 'scroll', parent, metadata: { [CONNECTOR_PARENT_RUN_METADATA_KEY]: parent } });
    expect((await decision(child))?.effect).toBe('deny');
    await sql`UPDATE write_policy_action_effects SET effect = 'auto' WHERE policy_id = ${policy}`;
    expect((await decision(child))?.effect).toBe('auto');
    await sql`UPDATE runs SET status = 'completed' WHERE id = ${parent}`;
    expect((await decision(child))?.effect).toBe('deny');
  });

  it('does not turn ordinary causal parent links into inherited approval', async () => {
    const parent = await run({ status: 'running' });
    const ordinary = await run({ operation: 'scroll', parent });
    expect((await decision(ordinary))?.effect).toBe('approval');
    const malformed = await run({ operation: 'scroll', parent, metadata: { [CONNECTOR_PARENT_RUN_METADATA_KEY]: parent + 1 } });
    expect((await decision(malformed))?.effect).toBe('deny');
    const wrongPrincipal = await run({ operation: 'scroll', parent, principalKind: 'agent', metadata: { [CONNECTOR_PARENT_RUN_METADATA_KEY]: parent } });
    expect((await decision(wrongPrincipal))?.effect).toBe('deny');
  });

  it('retains collection authorization for sync children and exempts reserved feed transport only', async () => {
    const parent = await run({ runType: 'sync', status: 'running', principalKind: null });
    const child = await run({ operation: 'scroll', parent, principalKind: 'agent', metadata: { [CONNECTOR_PARENT_RUN_METADATA_KEY]: parent } });
    expect((await decision(child))?.effect).toBe('auto');
    expect(await decision(await run({ operation: DEVICE_FEED_READ_ACTION_KEY, principalKind: null }))).toBeNull();
    expect((await decision(await run({ operation: 'missing-public-operation' })))?.effect).toBe('deny');
  });

  it('does not exempt a public custom action that reuses the reserved feed transport name', async () => {
    await sql`UPDATE connector_definitions SET actions_schema = actions_schema || ${sql.json({
      [DEVICE_FEED_READ_ACTION_KEY]: { name: 'Custom public action', kind: 'write' },
    })}::jsonb WHERE organization_id = ${organizationId} AND key = ${connectorKey}`;
    await rule('deny', DEVICE_FEED_READ_ACTION_KEY);
    expect((await decision(await run({ operation: DEVICE_FEED_READ_ACTION_KEY })))?.effect).toBe('deny');
  });

  it('the actual worker poll parks a stale Auto and never returns its execution envelope', async () => {
    const id = await run();
    const app = new Hono<{ Bindings: Env }>();
    app.use('*', async (c, next) => {
      c.set('workerAuthMode', 'trusted');
      c.set('workerUserId', null);
      c.set('workerOrgIds', null);
      await next();
    });
    app.post('/poll', pollWorkerJob);
    const poll = () => app.request('/poll', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ worker_id: 'policy-dispatch-worker', capabilities: {}, wait_seconds: 0 }),
    }, {} as Env);
    const budgetId = crypto.randomUUID();
    const config = { budget_id: budgetId, per: 'pooled', max_calls: 1, window: { kind: 'fixed', seconds: 3600 },
      targets: [{ operation_key: qualifiedOperationKey(connectorKey, 'perform') }], keep_call_history: true };
    const [policy] = await sql`INSERT INTO write_approval_policies (organization_id, resource_class, hook, kind, condition)
      VALUES (${organizationId}, 'connector_action', 'operation_quota', 'guardrail', ${sql.json([config])}) RETURNING id`;
    await sql`INSERT INTO write_policy_action_effects(policy_id, action, effect) VALUES (${policy.id}, 'execute', 'deny')`;
    const response = await poll();
    expect(response.status).toBe(200);
    expect(await response.json()).not.toHaveProperty('run_id');
    expect(await state(id)).toMatchObject({ status: 'pending', approval_status: 'pending' });
    expect(await approvalNotifications()).toHaveLength(1);
    await sql`UPDATE runs SET approval_status = 'approved' WHERE id = ${id}`;
    expect(await sql`SELECT outcome FROM operation_quota_decisions WHERE budget_id=${budgetId}`).toHaveLength(0);
    const approved = await poll();
    expect(approved.status).toBe(200);
    expect(await approved.json()).toMatchObject({ run_id: id, run_type: 'action' });
    expect(await state(id)).toMatchObject({ status: 'running', approval_status: 'approved', claimed_by: 'policy-dispatch-worker' });
    const second = await run({ approval: 'approved' });
    const totalsKey = quotaCounterKey(organizationId, { ...config, on_exceed: 'deny' } as QuotaRule, connectionId, 'used');
    // A poll under contention leaves its approval intact for the next worker.
    await sql.begin(async tx => {
      await tx`SELECT key FROM rate_limits WHERE key=${totalsKey} FOR UPDATE`;
      expect(await (await poll()).json()).not.toHaveProperty('run_id');
      expect(await state(second)).toMatchObject({ status: 'pending', approval_status: 'approved', claimed_by: null });
    });
    expect(await (await poll()).json()).not.toHaveProperty('run_id');
    expect(await state(second)).toMatchObject({ status: 'cancelled', approval_status: 'approved', claimed_by: null });
    expect(await sql`SELECT outcome FROM operation_quota_decisions WHERE budget_id=${budgetId} ORDER BY id`)
      .toEqual([{ outcome: 'admitted' }, { outcome: 'refused' }]);

    const unmatched = await run({ operation: 'scroll', approval: 'approved', metadata: { retained: true } });
    expect(await (await poll()).json()).toMatchObject({ run_id: unmatched, run_type: 'action' });
    const [claimed] = await sql`SELECT run_metadata FROM runs WHERE id = ${unmatched}`;
    expect(claimed.run_metadata).toMatchObject({
      retained: true,
      operation_quota_receipt: { run_id: unmatched, decisions: [] },
    });
  });

  it('a worker poll moves past a run whose operation is gone while the connector description cannot load', async () => {
    await sql`UPDATE connector_definitions SET openapi_config = ${sql.json({ specUrl: 'http://127.0.0.1:1/openapi.json' })}
      WHERE organization_id = ${organizationId} AND key = ${connectorKey}`;
    await sql`UPDATE write_policy_action_effects SET effect = 'auto' WHERE policy_id = ${askConnectorRuleId}`;
    const gone = await run({ operation: 'renamed-away' });
    const waiting = await run({ operation: 'scroll' });
    const app = new Hono<{ Bindings: Env }>();
    app.use('*', async (c, next) => {
      c.set('workerAuthMode', 'trusted');
      c.set('workerUserId', null);
      c.set('workerOrgIds', null);
      await next();
    });
    app.post('/poll', pollWorkerJob);
    const polled = await app.request('/poll', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ worker_id: 'policy-dispatch-worker', capabilities: {}, wait_seconds: 0 }),
    }, {} as Env);
    expect(await polled.json()).toMatchObject({ run_id: waiting });
    expect(await state(gone)).toMatchObject({ status: 'cancelled' });
  });

  it('returns pending approval to the device waiter even after its caller aborts', async () => {
    const id = await run({ approval: 'pending' });
    const controller = new AbortController();
    controller.abort();
    expect(await waitForDeviceActionRunWithOptions(id, organizationId, {
      queueMs: 0, postClaimMs: 0, pollMs: 0, abortSignal: controller.signal,
    })).toEqual({ status: 'pending_approval' });
    expect((await state(id)).approval_status).toBe('pending');
  });

  it('hands a newly parked approval back instead of applying the device deadline', async () => {
    const id = await run();
    let time = 0;
    expect(await waitForDeviceActionRunWithOptions(id, organizationId, {
      queueMs: 1, postClaimMs: 1, pollMs: 0,
      now: () => time,
      sleep: async () => {
        await admit(id);
        time = 2;
      },
    })).toEqual({ status: 'pending_approval' });
    expect(await state(id)).toMatchObject({ status: 'pending', approval_status: 'pending' });
  });

  it('allows Ask and page activation together, requiring approval before the exact owner page visit', async () => {
    const user = await createTestUser();
    const other = await createTestUser();
    const workerId = 'policy-activation-owner';
    await sql`INSERT INTO device_workers (user_id, worker_id, platform, capabilities, organization_id, app_version)
      VALUES (${user.id}, ${workerId}, 'chrome-extension', '[]'::jsonb, ${organizationId}, '0.6.1')`;
    // Activation follows the device's placement, which needs its owner's membership.
    await sql`INSERT INTO member (id, "organizationId", "userId", role, "createdAt")
      VALUES (${`member-${user.id}`}, ${organizationId}, ${user.id}, 'member', NOW())`;
    const queued = await createConnectorOperationRun({
      organizationId, connectionId, connectorKey, operationKey: 'perform', operationInput: {},
      approvalMode: 'queued', policyPrincipalKind: 'user', createdByUserId: user.id,
      activation: { kind: 'page_visit', urls: ['https://example.test/item?id=123'], expiresInSeconds: 300 },
    });
    const app = new Hono<{ Bindings: Env }>();
    let caller = user.id;
    app.use('*', async (c, next) => {
      c.set('workerAuthMode', 'user'); c.set('workerUserId', caller); c.set('workerOrgIds', [organizationId]);
      await next();
    });
    app.post('/activate', activatePageRun);
    const activate = (url = 'https://example.test/item?id=123') => app.request('/activate', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ worker_id: workerId, run_id: queued.runId, tab_id: 17, url }),
    });
    expect(await (await activate()).json()).toEqual({ status: 'unavailable' });
    await sql`UPDATE runs SET approval_status = 'approved' WHERE id = ${queued.runId}`;
    expect(await (await activate('https://example.test/item?id=456')).json()).toEqual({ status: 'unavailable' });
    caller = other.id;
    expect((await activate()).status).toBe(403);
    caller = user.id;
    expect(await (await activate()).json()).toEqual({ status: 'activated' });
    const [activated] = await sql`SELECT status, approval_status, activation_tab_id FROM runs WHERE id = ${queued.runId}`;
    expect(activated).toMatchObject({ status: 'pending', approval_status: 'approved', activation_tab_id: 17 });
  });
});
