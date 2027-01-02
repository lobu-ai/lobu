import { fileURLToPath } from 'node:url';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../../index';
import { buildClientSDK } from '../../../sandbox/client-sdk';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import { addUserToOrganization, createTestAgent, createTestPAT, createTestUser, seedOwnerContext } from '../../setup/test-fixtures';
import { mcpListTools, mcpToolsCall } from '../../setup/test-helpers';
import { ensureMemberEntityType } from '../../../utils/member-entity-type';
import { activateWorkspaceEventTask } from '../../../automations/workspace-event';
import { deleteNotification } from '../../../notifications/service';
import { MAX_WORKSPACE_EVENT_DEPTH, MAX_WORKSPACE_EVENT_CAUSAL_AUTOMATIONS } from '../../../automations/workspace-event-contract';
import { dispatchPendingAutomationRuns } from '../../../automations/automation';
import { runAutomationScriptTask } from '../../../automations/script-task';
import * as reactionTasks from '../../../automations/reaction-task';
import * as queue from '../../../runs/queue-service';
import { initWorkspaceProvider } from '../../../workspace';
import { AUTOMATION_RUN_SOURCE } from '../../../gateway/automation-run-session';
import { buildAutomationRunConversationId } from '../../../gateway/permissions/automation-run-intent';
import triageIssueReport, { input as triageInput } from '../../../../../../examples/lobu-team/issue-triage.reaction';
import { TASK_REVIEW_STAMPS } from '../../../../../../examples/lobu-team/task-review.schema';
import { mergeSourceImports } from '../../../../../cli/src/commands/_lib/source-bundler';
import teamConfig, { issueTriage } from '../../../../../../examples/lobu-team/lobu.config';
import type { ReactionClient, ReactionContext } from '@lobu/connector-sdk';
import type { AutomationClaimNextWindowResult } from '@lobu/core/contracts/tools/manage-automations';

const ISSUE_DATA = {
  kind: 'bug',
  expected: 'The authorized source sync completes.',
  actual: 'The sync fails right after authorization.',
  evidence: { run_ids: [101] },
  diagnosis: { cause: 'Unknown', checked: ['The connection is active'], ruled_out: ['Expired credentials'] },
  alternatives_considered: ['Reconnecting the source'],
  suggested_fix: 'Keep the authorization result when the first sync starts.',
  references: ['https://example.com/reproduction'],
};
const TEST_ENV = { ENVIRONMENT: 'test', JWT_SECRET: 'synthetic-issue-window-signing-secret' } as Env;
let reactionSource: string;
beforeAll(async () => {
  await initWorkspaceProvider();
  // `lobu apply` ships the reaction and the files it imports as one source.
  const project = fileURLToPath(new URL('../../../../../../examples/lobu-team/', import.meta.url));
  reactionSource = (await mergeSourceImports(`${project}issue-triage.reaction.ts`, project))!;
});
beforeEach(cleanupTestDatabase);

/**
 * Apply the example's `$member` declaration the way `lobu apply` does: merge
 * its owned kinds over the platform defaults. A whole-registry replace would
 * delete `observation` and the other built-ins, which the reaction writes.
 */
async function mergeTeamMemberKinds(
  sdk: ReturnType<typeof buildClientSDK>,
  organizationId: string
): Promise<void> {
  const sql = getTestDb();
  const [row] = await sql`SELECT event_kinds FROM entity_types
    WHERE organization_id = ${organizationId} AND slug = '$member'`;
  const declaration = teamConfig.entities!.find((type) => type.key === '$member')!;
  await sdk.entitySchema.updateType({
    slug: '$member',
    event_kinds: {
      ...((row?.event_kinds ?? {}) as Record<string, unknown>),
      ...declaration.eventKinds,
    },
  });
}

async function fixture() {
  const sender = await seedOwnerContext({ orgName: 'Synthetic sending workspace' });
  const receiver = await seedOwnerContext({ orgName: 'Synthetic receiving workspace' });
  const sql = getTestDb();
  const sdk = buildClientSDK(sender.ctx, TEST_ENV);
  const receiverSdk = buildClientSDK(receiver.ctx, TEST_ENV);
  await ensureMemberEntityType(receiver.org.id);
  await mergeTeamMemberKinds(receiverSdk, receiver.org.id);
  for (const key of ['task', 'issue']) {
    const entity = teamConfig.entities!.find((type) => type.key === key)!;
    await receiverSdk.entitySchema.createType({ slug: key, name: key, metadata_schema: { type: 'object', properties: entity.properties,
      ...(key === 'task' ? { 'x-lobu-stamps': TASK_REVIEW_STAMPS } : {}) } });
  }
  // Inbox activation reaches agent-run subscribers; triage itself is external.
  const agent = await createTestAgent({ organizationId: receiver.org.id, ownerUserId: receiver.user.id });
  const subscriber = await receiverSdk.automations.create({ slug: 'synthetic-issue-subscriber', managed_agent_id: agent.agentId,
    prompt: 'Read the delivered report.', triggers: [{ kind: 'event', source: 'workspace', event_types: ['product.issue'],
      execution: 'window', active_run: 'queue' }] });
  const automationId = Number(subscriber.automation_id);
  const triage = issueTriage;
  expect(triage.agent).toBeUndefined();
  const created = await receiverSdk.automations.create({ slug: 'synthetic-issue-triage',
    prompt: triage.prompt, triggers: triage.triggers,
    sources: Object.entries(triage.sources!).map(([name, source]) => ({ name, ...(typeof source === 'string' ? { query: source } : source) })),
    reaction_script: reactionSource,
  });
  const triageId = Number(created.automation_id);
  const message = { organization: receiver.org.slug, inbox: 'product.issue', title: 'Source sync fails',
    body: 'Expected a successful sync; received a failure after authorization.', data: ISSUE_DATA };
  return { sender, receiver, sdk, receiverSdk, automationId, triageId, agentId: agent.agentId, sql, message };
}

async function activate(f: Awaited<ReturnType<typeof fixture>>, eventId: number, organizationId = f.receiver.org.id) {
  const [queued] = await f.sql`SELECT id, action_input FROM runs WHERE organization_id = ${organizationId}
    AND action_key = 'activate-workspace-event' AND action_input->'payload'->>'eventId' = ${String(eventId)}`;
  expect(queued).toBeDefined();
  await activateWorkspaceEventTask(queued.action_input.payload);
  await activateWorkspaceEventTask(queued.action_input.payload);
}

/** Claim the due triage window the way an external MCP client does. */
async function claimTriage(f: Awaited<ReturnType<typeof fixture>>, arrival: 'spaced' | 'one-instant' = 'spaced') {
  // Reports land after the window mark and behind the claim horizon: one
  // submission after another, or all stored in the same instant.
  const spacing = arrival === 'spaced' ? 1 : 0;
  await f.sql`UPDATE events e SET created_at = now() - interval '5 seconds' + arrival.position * ${spacing} * interval '1 millisecond'
    FROM (SELECT id, row_number() OVER (ORDER BY id) AS position FROM events
      WHERE organization_id = ${f.receiver.org.id} AND semantic_type = 'product.issue') arrival
    WHERE e.id = arrival.id`;
  await f.sql`UPDATE automations SET next_window_start = now() - interval '1 hour',
    next_run_at = now() - interval '1 minute' WHERE id = ${f.triageId}`;
  const claim = () => f.receiverSdk.automations.claimNextWindow({
    automation_id: String(f.triageId) }) as Promise<AutomationClaimNextWindowResult>;
  let claimed = await claim();
  // The empty range ahead of a shared arrival instant is booked as a no-op;
  // the reports themselves are due at the next schedule slot.
  if (claimed.status === 'completed' && arrival === 'one-instant') {
    await f.sql`UPDATE automations SET next_run_at = now() - interval '1 minute' WHERE id = ${f.triageId}`;
    claimed = await claim();
  }
  if (claimed.status !== 'claimed') throw new Error('Expected a claimed triage window');
  const [run] = await f.sql`SELECT claimed_by FROM runs WHERE id = ${claimed.run_id}`;
  expect(String(run.claimed_by)).toMatch(/^external:/);
  return claimed;
}

function triageContext(f: Awaited<ReturnType<typeof fixture>>, claimed: Extract<AutomationClaimNextWindowResult,
  { status: 'claimed' }>, reports: unknown[]) {
  return { extracted_data: { reports }, window: { automation_id: f.triageId, run_id: claimed.run_id,
    window_start: claimed.context.window_start, window_end: claimed.context.window_end } } as ReactionContext;
}

function automationSdk(f: Awaited<ReturnType<typeof fixture>>, automationId: number, runId: number, ctx = f.receiver.ctx) {
  return buildClientSDK({ ...ctx, userId: null, memberRole: null, tokenType: 'session',
    actingAutomationId: automationId, actingRunId: runId }, TEST_ENV);
}

describe('published notification inbox end to end', () => {
  it('preserves ancestry across A -> B -> A workspace inbox submissions', async () => {
    const f = await fixture();
    await ensureMemberEntityType(f.sender.org.id);
    await mergeTeamMemberKinds(f.sdk, f.sender.org.id);
    const agent = await createTestAgent({ organizationId: f.sender.org.id, ownerUserId: f.sender.user.id });
    const created = await f.sdk.automations.create({ slug: 'synthetic-sending-subscriber', managed_agent_id: agent.agentId,
      prompt: 'Submit a synthetic report.', triggers: [{ kind: 'event', source: 'workspace', event_types: ['product.issue'],
        execution: 'window', active_run: 'queue' }] });
    const senderId = Number(created.automation_id);
    const toSender = { ...f.message, organization: f.sender.org.slug };
    const root = await f.receiverSdk.notifications.submit({ ...toSender, idempotency_key: 'cross-root' });
    await activate(f, Number(root.receipt), f.sender.org.id);
    const [senderRun] = await f.sql`SELECT id FROM runs WHERE automation_id = ${senderId} AND run_type = 'automation'`;
    const report = await automationSdk(f, senderId, Number(senderRun.id), f.sender.ctx).notifications.submit({ ...f.message,
      idempotency_key: `cross-report:${senderRun.id}` });
    const [activation] = await f.sql`SELECT action_input FROM runs WHERE action_key = 'activate-workspace-event'
      AND action_input->'payload'->>'eventId' = ${report.receipt}`;
    expect(activation.action_input.payload).toMatchObject({ rootEventIds: [Number(root.receipt)],
      causalAutomationIds: [senderId], depth: 2 });
    await activate(f, Number(report.receipt));
    const [receiverRun] = await f.sql`SELECT id, approved_input FROM runs
      WHERE automation_id = ${f.automationId} AND run_type = 'automation'`;
    expect(receiverRun.approved_input.trigger_signal).toMatchObject({ event_id: Number(report.receipt),
      root_event_ids: [Number(root.receipt)], causal_automation_ids: [senderId], depth: 2 });
    // Foreign roots correlate deliveries, but grant no source-event visibility.
    expect(await f.receiverSdk.query(`SELECT id FROM events WHERE id = ${Number(root.receipt)}`)).toHaveLength(0);
    const reply = await automationSdk(f, f.automationId, Number(receiverRun.id)).notifications.submit({ ...toSender,
      idempotency_key: `cross-reply:${receiverRun.id}` });
    const [replyActivation] = await f.sql`SELECT action_input FROM runs WHERE action_key = 'activate-workspace-event'
      AND action_input->'payload'->>'eventId' = ${reply.receipt}`;
    expect(replyActivation.action_input.payload).toMatchObject({ rootEventIds: [Number(root.receipt)],
      causalAutomationIds: [senderId, f.automationId], depth: 3 });
    await activate(f, Number(reply.receipt), f.sender.org.id);
    for (const eventId of [report.receipt, reply.receipt]) {
      const [event] = await f.sql`SELECT automation_id, run_id FROM events WHERE id = ${Number(eventId)}`;
      expect(event).toEqual({ automation_id: null, run_id: null });
    }
    expect(await f.sql`SELECT id FROM runs WHERE automation_id = ${senderId} AND run_type = 'automation'`).toHaveLength(1);
    expect(await f.sql`SELECT id FROM runs WHERE automation_id = ${f.automationId} AND run_type = 'automation'`).toHaveLength(1);
  });

  it.each(['depth', 'breadth', 'breadth-overflow'] as const)('retains cross-workspace reports and admin targets at the %s cap', async (cap) => {
    const f = await fixture();
    const admin = await createTestUser();
    const member = await createTestUser();
    await addUserToOrganization(admin.id, f.sender.org.id, 'admin');
    await addUserToOrganization(member.id, f.sender.org.id, 'member');
    await ensureMemberEntityType(f.sender.org.id);
    await mergeTeamMemberKinds(f.sdk, f.sender.org.id);
    const root = await f.sdk.notifications.submit({ ...f.message, idempotency_key: 'cross-cap-root' });
    await activate(f, Number(root.receipt));
    const [run] = await f.sql`SELECT id, approved_input FROM runs WHERE automation_id = ${f.automationId} AND run_type = 'automation'`;
    const signal = run.approved_input.trigger_signals[0];
    if (cap === 'depth') signal.depth = MAX_WORKSPACE_EVENT_DEPTH - 1;
    else signal.causal_automation_ids = Array.from({ length: MAX_WORKSPACE_EVENT_CAUSAL_AUTOMATIONS - (cap === 'breadth' ? 1 : 0) },
      (_, i) => f.automationId + i + 1);
    await f.sql`UPDATE runs SET approved_input = ${f.sql.json({ ...run.approved_input,
      trigger_signal: signal, trigger_signals: [signal] })} WHERE id = ${run.id}`;
    const message = { ...f.message, organization: f.sender.org.slug, idempotency_key: `cross-cap:${run.id}` };
    const sdk = automationSdk(f, f.automationId, Number(run.id));
    const receipt = await sdk.notifications.submit(message);
    expect(await sdk.notifications.submit(message)).toEqual(receipt);
    const eventId = Number(receipt.receipt);
    const [event] = await f.sql`SELECT automation_id, run_id, payload_data FROM events WHERE id = ${eventId}`;
    expect(event).toEqual({ automation_id: null, run_id: null, payload_data: message.data });
    const targets = await f.sql`SELECT user_id FROM notification_targets WHERE event_id = ${eventId}`;
    expect(targets.map((target) => target.user_id).sort()).toEqual([f.sender.user.id, admin.id].sort());
    expect(await f.sql`SELECT id FROM runs WHERE action_key = 'deliver-notification'
      AND action_input->'payload'->>'eventId' = ${receipt.receipt}`).toHaveLength(1);
    const activations = await f.sql`SELECT action_input FROM runs WHERE action_key = 'activate-workspace-event'
      AND action_input->'payload'->>'eventId' = ${receipt.receipt}`;
    if (cap === 'breadth-overflow') expect(activations).toHaveLength(0);
    else {
      expect(activations).toHaveLength(1);
      expect(activations[0].action_input.payload.rootEventIds).toEqual([Number(root.receipt)]);
      expect(await activateWorkspaceEventTask(activations[0].action_input.payload)).toMatchObject({ queued: 0,
        invalidCausalPath: false, depthLimited: cap === 'depth', causalBreadthLimited: cap === 'breadth' });
    }
  });

  it.each(['knowledge', 'successor', 'notification', 'submission'] as const)('rejects forged causal provenance from %s input', async (entrypoint) => {
    const f = await fixture();
    await f.receiverSdk.entitySchema.updateType({ slug: '$member', event_kinds: { 'product.issue': {
      inbox: { accept_from: 'authenticated_workspaces', recipients: 'admins' }, metadataSchema: { type: 'object' },
    } } });
    const original = await f.sdk.notifications.submit({ ...f.message, idempotency_key: 'original-for-provenance-copy' });
    const [broker] = await f.sql`SELECT metadata FROM events WHERE id = ${Number(original.receipt)}`;
    const forged = { ...broker.metadata, inbox_submission: { ...broker.metadata.inbox_submission,
      automation_id: f.automationId, run_id: 1 } };
    let eventId: number;
    if (entrypoint === 'notification') {
      const sent = await f.receiverSdk.notifications.send({ title: f.message.title, body: f.message.body,
        semantic_type: f.message.inbox, data: forged, idempotency_key: `inbox:${'f'.repeat(64)}` });
      eventId = Number(sent.event_id);
    } else if (entrypoint === 'submission') {
      const sent = await f.sdk.notifications.submit({ ...f.message, data: forged, idempotency_key: 'forged-payload' });
      eventId = Number(sent.receipt);
    } else {
      const saved = await f.receiverSdk.knowledge.save({ title: f.message.title, content: f.message.body,
        semantic_type: f.message.inbox, payload_type: 'empty', payload_data: f.message.data,
        metadata: forged, idempotency_key: `inbox:${'f'.repeat(64)}`,
        ...(entrypoint === 'successor' ? { supersedes_event_id: Number(original.receipt) } : {}) }) as { id: number };
      eventId = Number(saved.id);
      // Neither copying the metadata nor superseding the original transfers
      // its durable target rows to the caller-authored event.
      expect(await f.sql`SELECT event_id FROM notification_targets WHERE event_id = ${eventId}`).toHaveLength(0);
      expect(await f.sql`SELECT event_id FROM notification_targets WHERE event_id = ${Number(original.receipt)}`).toHaveLength(1);
    }
    const payload = { organizationId: f.receiver.org.id, eventId, rootEventIds: [eventId], depth: 1 };
    expect(await activateWorkspaceEventTask({ ...payload, causalAutomationIds: [f.automationId] })).toMatchObject({
      invalidCausalPath: true, queued: 0 });
    expect(await activateWorkspaceEventTask({ ...payload, causalAutomationIds: [] })).toMatchObject({
      invalidCausalPath: false, queued: 1 });
    expect(await f.sql`SELECT id FROM runs WHERE automation_id = ${f.automationId} AND run_type = 'automation'`).toHaveLength(1);
  });

  it('does not reactivate an Automation submitting to its own workspace inbox', async () => {
    const f = await fixture();
    const run = await queue.createAutomationRun({ organizationId: f.receiver.org.id, automationId: f.automationId,
      windowStart: '2026-01-01T00:00:00.000Z', windowEnd: '2026-01-01T00:20:00.000Z', dispatchSource: 'manual' });
    await f.sql`UPDATE automations SET delivery_target = '{"connection_id":999999,"channel_id":"slack:C_SYNTHETIC"}'::jsonb
      WHERE id = ${f.automationId}`;
    const sdk = automationSdk(f, f.automationId, run.runId);
    const message = { ...f.message, idempotency_key: `self-report:${run.runId}` };
    const receipt = await sdk.notifications.submit(message);
    expect(await sdk.notifications.submit(message)).toEqual(receipt);
    const eventId = Number(receipt.receipt);
    await activate(f, eventId);
    expect(await f.sql`SELECT id FROM runs WHERE automation_id = ${f.automationId} AND run_type = 'automation'`).toHaveLength(1);
    const [event] = await f.sql`SELECT automation_id, run_id, metadata FROM events WHERE id = ${eventId}`;
    expect(event).toMatchObject({ automation_id: f.automationId, run_id: run.runId });
    expect(event.metadata.delivery_request).toMatchObject({ strictAutomationTarget: false, targets: [] });
    const [activation] = await f.sql`SELECT action_input FROM runs WHERE action_key = 'activate-workspace-event'
      AND action_input->'payload'->>'eventId' = ${String(eventId)}`;
    expect(activation.action_input.payload).toMatchObject({ rootEventIds: [eventId],
      causalAutomationIds: [f.automationId], depth: 1 });
  });

  it('inherits the producing run ancestry and stops indirect inbox re-entry', async () => {
    const f = await fixture();
    const agent = await createTestAgent({ organizationId: f.receiver.org.id, ownerUserId: f.receiver.user.id });
    const created = await f.receiverSdk.automations.create({ slug: 'synthetic-upstream-reporter', managed_agent_id: agent.agentId,
      prompt: 'Submit a synthetic report.', triggers: [{ kind: 'event', source: 'workspace', event_types: ['product.issue'],
        execution: 'window', active_run: 'queue' }] });
    const upstreamId = Number(created.automation_id);
    const upstreamRun = await queue.createAutomationRun({ organizationId: f.receiver.org.id, automationId: upstreamId,
      windowStart: '2026-01-01T00:00:00.000Z', windowEnd: '2026-01-01T00:20:00.000Z', dispatchSource: 'manual' });
    const root = await automationSdk(f, upstreamId, upstreamRun.runId).notifications.submit({ ...f.message,
      idempotency_key: `upstream:${upstreamRun.runId}` });
    await activate(f, Number(root.receipt));
    const [consumerRun] = await f.sql`SELECT id FROM runs WHERE automation_id = ${f.automationId} AND run_type = 'automation'`;
    const receipt = await automationSdk(f, f.automationId, Number(consumerRun.id)).notifications.submit({ ...f.message,
      idempotency_key: `downstream:${consumerRun.id}` });
    const [activation] = await f.sql`SELECT action_input FROM runs WHERE action_key = 'activate-workspace-event'
      AND action_input->'payload'->>'eventId' = ${receipt.receipt}`;
    expect(activation.action_input.payload).toMatchObject({ rootEventIds: [Number(root.receipt)],
      causalAutomationIds: [upstreamId, f.automationId], depth: 2 });
    await activate(f, Number(receipt.receipt));
    expect(await f.sql`SELECT id FROM runs WHERE automation_id = ${f.automationId} AND run_type = 'automation'`).toHaveLength(1);
    expect(await f.sql`SELECT id FROM runs WHERE automation_id = ${upstreamId} AND run_type = 'automation'`).toHaveLength(1);
  });

  it.each(['depth', 'breadth'] as const)('terminates inbox activation at the causal %s cap while retaining the report', async (cap) => {
    const f = await fixture();
    const root = await f.sdk.notifications.submit({ ...f.message, idempotency_key: 'cap-root' });
    await activate(f, Number(root.receipt));
    const [run] = await f.sql`SELECT id, approved_input FROM runs WHERE automation_id = ${f.automationId} AND run_type = 'automation'`;
    const signal = run.approved_input.trigger_signals[0];
    if (cap === 'depth') signal.depth = MAX_WORKSPACE_EVENT_DEPTH - 1;
    else signal.causal_automation_ids = Array.from({ length: MAX_WORKSPACE_EVENT_CAUSAL_AUTOMATIONS }, (_, i) => f.automationId + i + 1);
    await f.sql`UPDATE runs SET approved_input = ${f.sql.json({ ...run.approved_input,
      trigger_signal: signal, trigger_signals: [signal] })} WHERE id = ${run.id}`;
    const receipt = await automationSdk(f, f.automationId, Number(run.id)).notifications.submit({ ...f.message,
      idempotency_key: `cap-report:${run.id}` });
    expect(await f.sql`SELECT id FROM events WHERE id = ${Number(receipt.receipt)}`).toHaveLength(1);
    const activations = await f.sql`SELECT action_input FROM runs WHERE action_key = 'activate-workspace-event'
      AND action_input->'payload'->>'eventId' = ${receipt.receipt}`;
    if (cap === 'depth') {
      expect(activations).toHaveLength(1);
      expect(await activateWorkspaceEventTask(activations[0].action_input.payload)).toMatchObject({ queued: 0, depthLimited: true });
    } else expect(activations).toHaveLength(0);
    expect(await f.sql`SELECT id FROM runs WHERE automation_id = ${f.automationId} AND run_type = 'automation'`).toHaveLength(1);
  });

  it.each(['ordinary', 'dismissed', 'nul-title', 'nul-body', 'nul-data'] as const)('lets a scheduled sending Automation submit through its real sandbox with %s provenance', async (scenario) => {
    const f = await fixture();
    const agent = await createTestAgent({ organizationId: f.sender.org.id, ownerUserId: f.sender.user.id });
    const message = { ...f.message, idempotency_key: 'authorized-automation-report',
      ...(scenario === 'nul-title' ? { title: 'Source\u0000 sync fails' } : {}),
      ...(scenario === 'nul-body' ? { body: 'Synthetic\u0000 operational report' } : {}),
      ...(scenario === 'nul-data' ? { data: { ...ISSUE_DATA, references: ['https://example.com/\u0000reproduction'] } } : {}),
    };
    const created = await f.sdk.automations.create({ slug: 'synthetic-authorized-reporter', managed_agent_id: agent.agentId,
      triggers: [{ kind: 'schedule', cron: '*/20 * * * *', execution: 'window', active_run: 'coalesce', skip_if_unchanged: false }],
      reaction_script: `export default async (_ctx, client) => client.notifications.submit(${JSON.stringify(message)});` });
    const automationId = Number(created.automation_id);
    const run = await queue.createAutomationRun({ organizationId: f.sender.org.id, automationId, agentId: agent.agentId,
      windowStart: '2026-01-01T00:00:00.000Z', windowEnd: '2026-01-01T00:20:00.000Z', dispatchSource: 'scheduled' });
    expect(await dispatchPendingAutomationRuns({ runIds: [run.runId] })).toMatchObject({ dispatched: 1, failed: 0 });
    const [task] = await f.sql`SELECT id FROM runs WHERE parent_run_id = ${run.runId} AND action_key = 'automation-script'`;
    await f.sql`UPDATE runs SET status = 'claimed' WHERE id = ${task.id}`;
    await runAutomationScriptTask({ organizationId: f.sender.org.id, automationId, sourceRunId: run.runId }, TEST_ENV, Number(task.id));
    const [completed] = await f.sql`SELECT status, action_output FROM runs WHERE id = ${run.runId}`;
    expect(completed.status).toBe('completed');
    const [report] = await f.sql`SELECT id, metadata, automation_id, run_id FROM events
      WHERE organization_id = ${f.receiver.org.id} AND semantic_type = 'product.issue'`;
    expect(report.metadata.inbox_submission).toMatchObject({ organization_id: f.sender.org.id,
      automation_id: automationId, run_id: run.runId });
    expect(report.automation_id).toBeNull();
    expect(report.run_id).toBeNull();
    const [activation] = await f.sql`SELECT action_input FROM runs WHERE action_key = 'activate-workspace-event'
      AND action_input->'payload'->>'eventId' = ${String(report.id)}`;
    expect(activation.action_input.payload).toMatchObject({ rootEventIds: [Number(report.id)],
      causalAutomationIds: [automationId], depth: 1 });
    expect(await activateWorkspaceEventTask({ ...activation.action_input.payload, causalAutomationIds: [] }))
      .toMatchObject({ invalidCausalPath: true, queued: 0 });
    if (scenario === 'dismissed') {
      expect(await deleteNotification(f.receiver.org.id, f.receiver.user.id, Number(report.id))).toBe(true);
      expect(await f.sql`SELECT event_id FROM notification_targets WHERE event_id = ${report.id}`).toHaveLength(0);
    }
    await activate(f, Number(report.id));
    expect(await f.sql`SELECT id FROM runs WHERE automation_id = ${f.automationId} AND run_type = 'automation'`).toHaveLength(1);
  });

  it('attaches user evidence to existing issues and creates only one task across reaction retries', async () => {
    const f = await fixture();
    const receipt = { id: Number((await f.sdk.notifications.submit({ ...f.message, idempotency_key: 'e2e-report' })).receipt) };
    const issue = await f.receiverSdk.entities.create({ entity_type: 'issue', name: 'Synthetic production error', slug: 'synthetic-issue',
      metadata: { fingerprint: '0123456789abcdef0123456789abcdef', status: 'ongoing', kind: 'system', seen_24h: 17 } });
    if (!issue.entity) throw new Error('Missing issue');
    const claimed = await claimTriage(f);
    expect(claimed.context.sources?.reports).toEqual([expect.objectContaining({ id: receipt.id, title: f.message.title,
      payload_data: ISSUE_DATA, inbox_submission: expect.objectContaining({ organization_id: f.sender.org.id }) })]);
    const decision = { report_id: receipt.id, summary: 'A user reports that the authorized source sync fails. Reproduction remains pending.',
      kind: 'bug', priority: 'high', issue_id: issue.entity.id };
    const context = triageContext(f, claimed, [decision]);
    const client = f.receiverSdk as unknown as ReactionClient;
    const complete = (reports: unknown[]) => f.receiverSdk.automations.completeWindow({ automation_id: String(f.triageId),
      run_id: claimed.run_id, window_token: claimed.context.window_token, extracted_data: { reports } });
    // Reject oversized extraction before the source run completes or any
    // side effect executes, rather than failing after the 200th SDK call.
    await expect(complete(Array.from({ length: 21 }, () => decision))).rejects.toThrow(/reports: must NOT have more than 20 items/);
    expect(await f.sql`SELECT e.id FROM entities e JOIN entity_types t ON t.id = e.entity_type_id
      WHERE e.organization_id = ${f.receiver.org.id} AND t.slug = 'task'`).toHaveLength(0);
    await complete([decision]);
    const [reaction] = await f.sql`SELECT id FROM runs WHERE parent_run_id = ${claimed.run_id} AND action_key = 'automation-reaction'`;
    const payload = { organizationId: f.receiver.org.id, automationId: f.triageId, sourceRunId: claimed.run_id };
    expect(await reactionTasks.runAutomationReactionTask(payload, TEST_ENV, Number(reaction.id))).toEqual({ status: 'success' });
    expect(await reactionTasks.runAutomationReactionTask(payload, TEST_ENV, Number(reaction.id))).toEqual({ status: 'success' });
    const first = await triageIssueReport(context, client);
    expect(await triageIssueReport(context, client)).toEqual(first);
    const alerts = await f.receiverSdk.notifications.list({ limit: 50 });
    expect(alerts.notifications).toHaveLength(2);
    const tasks = await f.sql`SELECT e.id FROM entities e JOIN entity_types t ON t.id = e.entity_type_id WHERE e.organization_id = ${f.receiver.org.id} AND t.slug = 'task'`;
    expect(tasks).toHaveLength(1);
    const evidence = await f.sql`SELECT ${issue.entity.id}::bigint = ANY(entity_ids) AS linked_issue, payload_data FROM events WHERE organization_id = ${f.receiver.org.id} AND metadata ? '_lobu_idempotency_key' AND metadata->>'_lobu_idempotency_key' LIKE 'issue-triage:%'`;
    expect(evidence).toHaveLength(1);
    expect(evidence[0].payload_data).toMatchObject({ report_id: receipt.id, verification: 'user_reported' });
    expect(evidence[0].linked_issue).toBe(true);
    const [unchanged] = await f.sql`SELECT metadata FROM entities WHERE id = ${issue.entity.id}`;
    expect(unchanged.metadata).toMatchObject({ seen_24h: 17, status: 'ongoing' });
    // A decision outside the window, a missing one and a repeated one all
    // leave the report with its one task.
    for (const [reports, decided] of [[[{ ...decision, report_id: receipt.id + 1000000 }], 0], [[], 0], [[decision, decision], 1]] as const)
      expect(await triageIssueReport(triageContext(f, claimed, [...reports]), client))
        .toMatchObject({ reports: first.reports, decided, fallback: 1 - decided, untriaged: 1 - decided });
    // A ranking that cannot be read never costs a report its task.
    const unranked = triageContext(f, claimed, [decision]);
    unranked.extracted_data.home_review = { picks: null };
    expect(await triageIssueReport(unranked, client))
      .toMatchObject({ reports: first.reports, home: { state: 'failed' }, collaboration: { state: 'ran' } });
    expect(await f.sql`SELECT e.id FROM entities e JOIN entity_types t ON t.id = e.entity_type_id
      WHERE e.organization_id = ${f.receiver.org.id} AND t.slug = 'task'`).toHaveLength(1);
    const wrongIssue = triageContext(f, claimed, [{ ...decision, issue_id: tasks[0].id }]);
    // An already persisted decision is replayed instead of rematched.
    expect(await triageIssueReport(wrongIssue, client)).toEqual(first);
  });

  it('accepts only reports in the published issue shape', async () => {
    const f = await fixture();
    const { kind: _kind, ...withoutKind } = ISSUE_DATA;
    for (const data of [withoutKind, { ...ISSUE_DATA, severity: 'high' }, { ...ISSUE_DATA, evidence: { failure_fingerprint: 'linkedin-connect' } }])
      await expect(f.sdk.notifications.submit({ ...f.message, data, idempotency_key: `bad-shape-${JSON.stringify(data).length}` }))
        .rejects.toThrow('does not match the published inbox schema');
    const listed = await f.sdk.notifications.listInboxes({ organization: f.receiver.org.slug });
    expect(listed.inboxes).toEqual([expect.objectContaining({ key: 'product.issue',
      input_schema: expect.objectContaining({ required: ['kind', 'expected', 'actual'] }) })]);
  });

  it('routes MCP feedback through the same published inbox and retry boundary as the SDK', async ({ onTestFinished }) => {
    const f = await fixture();
    // Generated fixture slugs can include uppercase base64 characters, unlike deployment slugs.
    const organization = 'synthetic-feedback-receiver';
    await f.sql`UPDATE organization SET slug = ${organization} WHERE id = ${f.receiver.org.id}`;
    const credentials = async (scope: string) => ({
      token: (await createTestPAT(f.sender.user.id, f.sender.org.id, { scope })).token,
      orgSlug: f.sender.org.slug,
    });
    const writer = await credentials('mcp:read mcp:write');
    const reader = await credentials('mcp:read');
    const listed = async (auth: typeof writer) =>
      (await mcpListTools(auth)).tools.some((tool) => tool.name === 'send_feedback');
    const { kind, expected, actual, evidence } = ISSUE_DATA;
    const report = { title: f.message.title, kind, expected, actual, evidence };
    const submit = (args: Record<string, unknown>, auth = writer) => mcpToolsCall('send_feedback', args, auth);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    vi.stubEnv('LOBU_ISSUE_INBOX', '');
    expect(await listed(writer)).toBe(false);
    await expect(submit(report)).rejects.toThrow();
    vi.stubEnv('LOBU_ISSUE_INBOX', `${organization}/${f.message.inbox}`);
    expect(await listed(writer)).toBe(true);
    expect(await listed(reader)).toBe(false);
    await expect(submit(report, reader)).rejects.toThrow();
    await expect(submit({ ...report, organization: f.sender.org.slug })).rejects.toThrow();
    await expect(submit({ ...report, evidence: { run_ids: [0] } })).rejects.toThrow();
    const accepted = await submit(report);
    expect(accepted).toMatchObject({ status: 'received', receipt: expect.any(String) });
    expect((await submit({ evidence, actual, expected, kind, title: report.title })).receipt).toBe(accepted.receipt);
    const key = 'synthetic-shared-retry';
    const keyed = await submit({ ...report, idempotency_key: key });
    expect(await f.sdk.notifications.submit({ organization, inbox: f.message.inbox, title: report.title,
      data: { kind, expected, actual, evidence }, idempotency_key: key })).toMatchObject({
      status: 'received', receipt: keyed.receipt,
    });
    await expect(submit({ ...report, actual: 'Changed report', idempotency_key: key })).rejects.toThrow();
    const claimed = await claimTriage(f);
    expect(claimed.context.sources?.reports).toHaveLength(2);
    expect(claimed.context.sources?.reports).toEqual(expect.arrayContaining([accepted, keyed].map(({ receipt }) =>
      expect.objectContaining({ id: Number(receipt), payload_data: { kind, expected, actual, evidence },
        inbox_submission: expect.objectContaining({ organization_id: f.sender.org.id }) }))));

    // An inbox with its own schema still takes custom reports through the SDK;
    // send_feedback's fixed data fails its validation and stores nothing.
    const [member] = await f.sql`SELECT event_kinds FROM entity_types
      WHERE organization_id = ${f.receiver.org.id} AND slug = '$member'`;
    await f.receiverSdk.entitySchema.updateType({ slug: '$member', event_kinds: {
      ...(member.event_kinds as Record<string, unknown>),
      'support.ticket': { inbox: { accept_from: 'authenticated_workspaces', recipients: 'admins' }, metadataSchema: {
        type: 'object', properties: { severity: { enum: ['low', 'high'] }, summary: { type: 'string' } },
        required: ['severity'], additionalProperties: false } },
    } });
    vi.stubEnv('LOBU_ISSUE_INBOX', `${organization}/support.ticket`);
    expect(await listed(writer)).toBe(true);
    await expect(submit({ ...report, idempotency_key: 'synthetic-custom-schema' }))
      .rejects.toThrow('does not match the published inbox schema');
    const custom = await f.sdk.notifications.submit({ organization, inbox: 'support.ticket', title: report.title,
      data: { severity: 'high', summary: 'Synthetic custom report' }, idempotency_key: 'synthetic-custom-schema' });
    expect(custom).toMatchObject({ status: 'received', receipt: expect.any(String) });
    expect(await f.sql`SELECT payload_data FROM events WHERE organization_id = ${f.receiver.org.id}
      AND semantic_type = 'support.ticket'`).toEqual([{ payload_data: { severity: 'high', summary: 'Synthetic custom report' } }]);
  });

  it('links a report that cites a failure fingerprint to that telemetry issue', async () => {
    const f = await fixture();
    const fingerprint = '0123456789abcdef0123456789abcdef';
    const issue = await f.receiverSdk.entities.create({ entity_type: 'issue', name: 'OperationFailed in linkedin.send_connection_request',
      slug: `issue-${fingerprint}`, metadata: { fingerprint, status: 'new', kind: 'system', seen_24h: 2 } });
    if (!issue.entity) throw new Error('Missing issue');
    const task = await f.receiverSdk.entities.create({ entity_type: 'task', name: 'Existing investigation',
      metadata: { status: 'open', kind: 'bug' } });
    if (!task.entity) throw new Error('Missing task');
    const receipts: number[] = [];
    for (const key of ['original', 'repeat']) {
      receipts.push(Number((await f.sdk.notifications.submit({ ...f.message, idempotency_key: key,
        data: { ...ISSUE_DATA, evidence: { run_ids: [101, 108], failure_fingerprint: fingerprint } } })).receipt));
    }
    const claimed = await claimTriage(f);
    // Only the later decision finds the existing task. Neither names the telemetry issue.
    const context = triageContext(f, claimed, receipts.map((report_id, index) => ({ report_id,
      summary: 'Reported connect failure; not yet reproduced.', kind: 'bug', priority: 'high', task_id: index ? task.entity!.id : undefined })));
    const client = f.receiverSdk as unknown as ReactionClient;
    const result = await triageIssueReport(context, client);
    expect(await triageIssueReport(context, client)).toEqual(result);
    const evidence = await f.sql`SELECT ${issue.entity.id}::bigint = ANY(entity_ids) AS linked_issue, payload_data FROM events
      WHERE organization_id = ${f.receiver.org.id} AND metadata->>'_lobu_idempotency_key' LIKE 'issue-triage:%'`;
    expect(evidence).toHaveLength(2);
    for (const row of evidence) {
      expect(row.linked_issue).toBe(true);
      expect(row.payload_data).toMatchObject({ task_id: task.entity.id, issue_id: issue.entity.id, verification: 'user_reported' });
    }
    const [unchanged] = await f.sql`SELECT metadata FROM entities WHERE id = ${issue.entity.id}`;
    expect(unchanged.metadata).toMatchObject({ seen_24h: 2, status: 'new' });
  });

  it('triages a burst of reports in one external window and books a quiet window as a no-op', async () => {
    const f = await fixture();
    const receiptIds: number[] = [];
    const other = await seedOwnerContext({ orgName: 'Another synthetic workspace' });
    const large = { ...f.message, data: { ...ISSUE_DATA, references: ['https://example.com/' + 'a'.repeat(8000)] } };
    // A missing decision, two identical submissions, changed evidence, and a different sender.
    for (const [sdk, message] of [
      [f.sdk, { ...large, title: 'Untriaged report' }],
      [f.sdk, large], [f.sdk, large],
      [f.sdk, { ...large, data: { ...large.data, evidence: { run_ids: [102] } } }],
      [buildClientSDK(other.ctx, TEST_ENV), large],
    ] as const) {
      const receipt = await sdk.notifications.submit({ ...message, idempotency_key: `burst-${receiptIds.length}` });
      receiptIds.push(Number(receipt.receipt));
    }
    const claimed = await claimTriage(f);
    expect((claimed.context.sources?.reports as Array<{ id: number }>).map((report) => Number(report.id)).sort())
      .toEqual([...receiptIds].sort());
    // Arrives after the claimed window closed, so it belongs to the next one.
    const late = Number((await f.sdk.notifications.submit({ ...large,
      idempotency_key: 'burst-late' })).receipt);
    const decide = (ids: number[]) => ids.map((report_id) => ({ report_id,
      summary: 'Synthetic user-reported failure; verification pending.', kind: 'bug', priority: 'medium' }));
    const completeAndReact = async (window: typeof claimed, ids: number[]) => {
      await f.receiverSdk.automations.completeWindow({ automation_id: String(f.triageId), run_id: window.run_id,
        window_token: window.context.window_token, extracted_data: { reports: decide(ids) }, note: 'Read the whole window; it held nothing to report.' });
      const [reaction] = await f.sql`SELECT id FROM runs WHERE parent_run_id = ${window.run_id} AND action_key = 'automation-reaction'`;
      expect(await reactionTasks.runAutomationReactionTask({ organizationId: f.receiver.org.id, automationId: f.triageId,
        sourceRunId: window.run_id }, TEST_ENV, Number(reaction.id))).toEqual({ status: 'success' });
    };
    // The client skips the first report and decides one outside its window:
    // the skipped report still gets a task and the late one waits its turn.
    await completeAndReact(claimed, [...receiptIds.slice(1), late]);
    const triaged = await f.sql`SELECT (payload_data->>'report_id')::bigint AS report_id, payload_data->>'task_id' AS task_id FROM events
      WHERE organization_id = ${f.receiver.org.id} AND metadata->>'_lobu_idempotency_key' LIKE 'issue-triage:%'`;
    expect(triaged.map((row) => Number(row.report_id)).sort((a, b) => a - b)).toEqual([...receiptIds].sort((a, b) => a - b));
    const taskIds = receiptIds.map((id) => triaged.find((row) => Number(row.report_id) === id)!.task_id);
    expect(taskIds[2]).toBe(taskIds[1]);
    expect(new Set(taskIds).size).toBe(receiptIds.length - 1);
    // The late report is the next window's only arrival.
    await f.sql`UPDATE events SET created_at = ${claimed.context.window_end}::timestamptz + interval '1 millisecond' WHERE id = ${late}`;
    await f.sql`UPDATE automations SET next_run_at = now() - interval '1 minute' WHERE id = ${f.triageId}`;
    const next = await f.receiverSdk.automations.claimNextWindow({ automation_id: String(f.triageId) }) as AutomationClaimNextWindowResult;
    if (next.status !== 'claimed') throw new Error('Expected the late report window');
    expect((next.context.sources?.reports as Array<{ id: number }>).map((report) => Number(report.id))).toEqual([late]);
    await completeAndReact(next, [late]);
    const tasks = await f.sql`SELECT e.id FROM entities e JOIN entity_types t ON t.id = e.entity_type_id
      WHERE e.organization_id = ${f.receiver.org.id} AND t.slug = 'task'`;
    // One shared task in the first window, one fresh task for the later occurrence.
    expect(tasks).toHaveLength(receiptIds.length);
    // The new tasks are due for ranking once, with no report to triage. After
    // that nothing changes, and a quiet window needs no client.
    const claimDue = async () => {
      await f.sql`UPDATE automations SET next_run_at = now() - interval '1 minute' WHERE id = ${f.triageId}`;
      return await f.receiverSdk.automations.claimNextWindow({ automation_id: String(f.triageId) }) as AutomationClaimNextWindowResult;
    };
    const ranking = await claimDue();
    if (ranking.status !== 'claimed') throw new Error('Expected the new tasks to be due for ranking');
    expect(ranking.context.sources?.reports).toEqual([]);
    await completeAndReact(ranking, []);
    expect(await claimDue()).toMatchObject({ status: 'completed', skipped_unchanged: true });
  });

  it('drains a burst larger than one window across consecutive windows', async () => {
    const f = await fixture();
    const triage = issueTriage;
    const ceiling = triage.triggers!.find((trigger) => trigger.kind === 'schedule')!.max_window_events!;
    // A window the reaction would reject can never complete.
    expect(ceiling).toBeLessThanOrEqual(triageInput.properties.reports.maxItems);
    const receiptIds: number[] = [];
    for (let index = 0; index < ceiling + 2; index++) {
      receiptIds.push(Number((await f.sdk.notifications.submit({ ...f.message, title: `Synthetic burst report ${index}`,
        idempotency_key: `overflow-${index}` })).receipt));
    }
    const reported = (window: Extract<AutomationClaimNextWindowResult, { status: 'claimed' }>) =>
      (window.context.sources?.reports as Array<{ id: number }>).map((report) => Number(report.id)).sort((a, b) => a - b);
    const completeAndReact = async (window: Extract<AutomationClaimNextWindowResult, { status: 'claimed' }>) => {
      await f.receiverSdk.automations.completeWindow({ automation_id: String(f.triageId), run_id: window.run_id,
        window_token: window.context.window_token, extracted_data: { reports: reported(window).map((report_id) => ({ report_id,
          summary: 'Synthetic user-reported failure; verification pending.', kind: 'bug', priority: 'medium' })) } });
      const [reaction] = await f.sql`SELECT id FROM runs WHERE parent_run_id = ${window.run_id} AND action_key = 'automation-reaction'`;
      expect(await reactionTasks.runAutomationReactionTask({ organizationId: f.receiver.org.id, automationId: f.triageId,
        sourceRunId: window.run_id }, TEST_ENV, Number(reaction.id))).toEqual({ status: 'success' });
    };
    const first = await claimTriage(f);
    expect(reported(first)).toEqual(receiptIds.slice(0, ceiling));
    await completeAndReact(first);
    // The rest is due at once, with no wait for the next schedule slot.
    const rest = await f.receiverSdk.automations.claimNextWindow({ automation_id: String(f.triageId) }) as AutomationClaimNextWindowResult;
    if (rest.status !== 'claimed') throw new Error('Expected the rest of the burst');
    expect(reported(rest)).toEqual(receiptIds.slice(ceiling));
    await completeAndReact(rest);
    const tasks = await f.sql`SELECT e.id FROM entities e JOIN entity_types t ON t.id = e.entity_type_id
      WHERE e.organization_id = ${f.receiver.org.id} AND t.slug = 'task'`;
    expect(tasks).toHaveLength(receiptIds.length);
  });

  it('keeps every report visible when one arrival instant outgrows the decision list', async () => {
    const f = await fixture();
    const limit = triageInput.properties.reports.maxItems;
    const receiptIds: number[] = [];
    for (let index = 0; index < limit + 6; index++) {
      receiptIds.push(Number((await f.sdk.notifications.submit({ ...f.message, title: `Synthetic flood report ${index}`,
        idempotency_key: `flood-${index}` })).receipt));
    }
    // Stored in one instant, the reports cannot be split across windows.
    const claimed = await claimTriage(f, 'one-instant');
    expect(claimed.context.sources?.reports).toHaveLength(receiptIds.length);
    const decide = (ids: number[]) => ids.map((report_id) => ({ report_id,
      summary: 'Synthetic user-reported failure; verification pending.', kind: 'bug', priority: 'medium' }));
    const complete = (ids: number[]) => f.receiverSdk.automations.completeWindow({ automation_id: String(f.triageId),
      run_id: claimed.run_id, window_token: claimed.context.window_token, extracted_data: { reports: decide(ids) } });
    await expect(complete(receiptIds)).rejects.toThrow(/must NOT have more than 20 items/);
    await complete(receiptIds.slice(0, limit));
    const [reaction] = await f.sql`SELECT id FROM runs WHERE parent_run_id = ${claimed.run_id} AND action_key = 'automation-reaction'`;
    expect(await reactionTasks.runAutomationReactionTask({ organizationId: f.receiver.org.id, automationId: f.triageId,
      sourceRunId: claimed.run_id }, TEST_ENV, Number(reaction.id))).toEqual({ status: 'success' });
    // Every decided report and four undecided ones get a task; one alert
    // names the two the run had no call budget left for.
    const tasks = await f.sql`SELECT e.id FROM entities e JOIN entity_types t ON t.id = e.entity_type_id
      WHERE e.organization_id = ${f.receiver.org.id} AND t.slug = 'task'`;
    expect(tasks).toHaveLength(limit + 4);
    const [untriaged] = await f.sql`SELECT count(*)::int AS alerts FROM events WHERE organization_id = ${f.receiver.org.id}
      AND metadata->>'_lobu_idempotency_key' = ${`issue-report-untriaged:${claimed.run_id}`}`;
    expect(untriaged.alerts).toBe(1);
    // The reports used the call budget, so helper subtasks wait for the next run.
    const { windows } = await f.receiverSdk.automations.get({ automation_id: String(f.triageId), page_size: 1 }) as unknown as {
      windows: Array<{ reactions: Array<{ tool_result?: { result?: Record<string, unknown> } }> }> };
    expect(windows[0]!.reactions.map((entry) => entry.tool_result?.result).find((result) => result?.collaboration))
      .toMatchObject({ collaboration: { state: 'skipped' } });
  }, 60_000);
});
