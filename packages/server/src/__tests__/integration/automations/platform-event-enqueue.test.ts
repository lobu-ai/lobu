/**
 * Stage C: a platform-written audit row actually reaches its subscriber.
 *
 * #2938 taught the activation path to handle a root, and #2944 made the type
 * subscribable — but nothing enqueued, so a subscription could exist and never
 * fire. These tests cover the write path: an audit row with a subscribed
 * `<subject>.<op>` type queues an activation, and one produced by an Automation
 * names that Automation as its own causal path so it cannot wake itself.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { getTestDb, cleanupTestDatabase } from '../../setup/test-db';
import {
  createTestAgent,
  createTestConnection,
  createTestConnectorDefinition,
  createTestEntity,
  createTestSession,
  createTestUser,
} from '../../setup/test-fixtures';
import { post } from '../../setup/test-helpers';
import { TestApiClient, TestWorkspace } from '../../setup/test-mcp-client';
import {
  insertConnectionlessAuditEvent,
  recordLifecycleEvent,
} from '../../../utils/insert-event';
import { runWithActingAutomation } from '../../../utils/acting-automation-context';
import { ensureMemberEntity } from '../../../utils/member-entity';
import { activateWorkspaceEventTask } from '../../../automations/workspace-event';
import { createAuth } from '../../../auth/index';
import { getEnvFromProcess } from '../../../utils/env';
import { WORKSPACE_EVENT_ACTIVATION_TASK } from '../../../scheduled/task-definitions';
import { MAX_COALESCED_AUTOMATION_EVENT_INPUTS } from '../../../automations/workspace-event-contract';

interface QueuedActivation {
  organizationId: string;
  eventId: number;
  rootEventIds: number[];
  causalAutomationIds: number[];
  depth: number;
}

async function subscriber(name: string, eventTypes: string[]) {
  const workspace = await TestWorkspace.create({ name });
  const ownerUserId = workspace.users.owner.id;
  const agent = await createTestAgent({
    organizationId: workspace.org.id,
    ownerUserId,
    agentId: 'platform-enqueue-agent',
  });
  const api = await TestApiClient.for({
    organizationId: workspace.org.id,
    userId: ownerUserId,
    memberRole: 'owner',
  });
  const created = (await api.automations.create({
    slug: 'platform-consumer',
    prompt: 'Handle the platform event.',
    triggers: [
      {
        kind: 'event',
        source: 'workspace',
        event_types: eventTypes,
        execution: 'window',
        active_run: 'queue',
      },
    ],
    managed_agent_id: agent.agentId,
  })) as { automation_id: string };
  return {
    organizationId: workspace.org.id,
    automationId: Number(created.automation_id),
    api,
    agentId: agent.agentId,
  };
}

/** A second real Automation in the same org — `events.automation_id` has a FK. */
async function secondAutomation(
  api: Awaited<ReturnType<typeof subscriber>>['api'],
  agentId: string,
  slug: string
): Promise<number> {
  const created = (await api.automations.create({
    slug,
    prompt: 'Upstream automation.',
    managed_agent_id: agentId,
  })) as { automation_id: string };
  return Number(created.automation_id);
}

/** Activation tasks queued for an org, newest last. */
async function queuedActivations(
  organizationId: string
): Promise<QueuedActivation[]> {
  const sql = getTestDb();
  const rows = await sql<{ action_input: { payload: QueuedActivation } }>`
    SELECT action_input
    FROM public.runs
    WHERE run_type = 'task'
      AND action_key = ${WORKSPACE_EVENT_ACTIVATION_TASK}
      AND organization_id = ${organizationId}
    ORDER BY id ASC
  `;
  return rows.map((row) => row.action_input.payload);
}

/**
 * `recordLifecycleEvent` is fire-and-forget, so the write and its enqueue both
 * settle after the call returns. Poll rather than sleep a fixed interval.
 */
async function waitForActivations(
  organizationId: string,
  count: number
): Promise<QueuedActivation[]> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const queued = await queuedActivations(organizationId);
    if (queued.length >= count) return queued;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return queuedActivations(organizationId);
}

describe('platform event activation enqueue', () => {
  beforeEach(async () => {
    await cleanupTestDatabase();
  });

  it('queues a root activation for a subscribed platform event', async () => {
    const { organizationId } = await subscriber('Enqueue Org', [
      'connection.deleted',
    ]);

    recordLifecycleEvent({
      organizationId,
      entityType: 'connection',
      op: 'deleted',
      entityId: 42,
      summary: 'Connection deleted',
    });

    const queued = await waitForActivations(organizationId, 1);
    expect(queued).toHaveLength(1);
    const activation = queued[0]!;
    expect(activation.organizationId).toBe(organizationId);
    expect(activation.eventId).toBeGreaterThan(0);
    // A root: it is its own root, nothing ran before it, depth starts at 1.
    expect(activation.rootEventIds).toEqual([activation.eventId]);
    expect(activation.causalAutomationIds).toEqual([]);
    expect(activation.depth).toBe(1);
  });

  it('queues nothing when no Automation subscribes to the type', async () => {
    // Subscribes to a DIFFERENT platform type, so the org has a workspace
    // subscription but not one for the row being written.
    const { organizationId } = await subscriber('Unsubscribed Org', [
      'connection.deleted',
    ]);

    recordLifecycleEvent({
      organizationId,
      entityType: 'device',
      op: 'created',
      entityId: 7,
      summary: 'Device created',
    });

    // Give the fire-and-forget write time to settle before asserting absence.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await queuedActivations(organizationId)).toEqual([]);
  });

  it('names the producing Automation as its own causal path', async () => {
    const { organizationId, automationId } = await subscriber(
      'Self Trigger Org',
      ['connection.deleted']
    );

    // The same audit write, but driven by the subscribing Automation — the
    // shape that would otherwise loop forever, since every self-write mints a
    // fresh root at depth 1 and the depth cap never bites.
    await runWithActingAutomation({ automationId }, async () => {
      recordLifecycleEvent({
        organizationId,
        entityType: 'connection',
        op: 'deleted',
        entityId: 99,
        summary: 'Connection deleted by automation',
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
    });

    const queued = await waitForActivations(organizationId, 1);
    expect(queued).toHaveLength(1);
    // Ancestry names the producer, so the matcher skips it and the Automation
    // cannot be woken by the audit exhaust of its own write.
    expect(queued[0]!.causalAutomationIds).toEqual([automationId]);
  });

  it('stamps the producing Automation on the audit row itself', async () => {
    const { organizationId, automationId } = await subscriber('Stamp Org', [
      'connection.deleted',
    ]);

    await runWithActingAutomation({ automationId }, async () => {
      recordLifecycleEvent({
        organizationId,
        entityType: 'connection',
        op: 'deleted',
        entityId: 123,
        summary: 'Connection deleted by automation',
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
    });

    const sql = getTestDb();
    const rows = await sql<{ automation_id: number | null; acting_run_id: string | null }>`
      SELECT automation_id, metadata->>'acting_run_id' AS acting_run_id
      FROM public.events
      WHERE organization_id = ${organizationId}
        AND metadata->>'_lobu_event_type' = 'connection.deleted'
      ORDER BY id DESC
      LIMIT 1
    `;
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]!.automation_id)).toBe(automationId);
    // A scope without a run claims none.
    expect(rows[0]!.acting_run_id).toBeNull();
  });

  it('leaves an unattributed write as a genuine root', async () => {
    const { organizationId } = await subscriber('Root Org', [
      'connection.deleted',
    ]);

    // No acting scope: a person in the UI, a cron tick, a connector sync.
    recordLifecycleEvent({
      organizationId,
      entityType: 'connection',
      op: 'deleted',
      entityId: 5,
      summary: 'Connection deleted by a person',
    });

    const queued = await waitForActivations(organizationId, 1);
    expect(queued[0]!.causalAutomationIds).toEqual([]);

    const sql = getTestDb();
    const rows = await sql<{ automation_id: number | null }>`
      SELECT automation_id
      FROM public.events
      WHERE organization_id = ${organizationId}
        AND metadata->>'_lobu_event_type' = 'connection.deleted'
      ORDER BY id DESC
      LIMIT 1
    `;
    expect(rows[0]!.automation_id).toBeNull();
  });
});

/**
 * Inheriting the producing run's chain.
 *
 * Naming only the immediate producer closes the SELF loop but leaves a mutual
 * one open: A writes (causal `[A]`) wakes B, B writes (causal `[B]`) wakes A,
 * forever, because every audit row starts a fresh root at depth 1 and the
 * depth cap therefore never accrues. These cover the inheritance that makes
 * each hop a real step in one chain.
 */
describe('audit rows inherit the producing run causal chain', () => {
  beforeEach(async () => {
    await cleanupTestDatabase();
  });

  /** A run for `automationId` that was itself woken by a workspace event. */
  async function runWokenByWorkspaceEvent(args: {
    organizationId: string;
    automationId: number;
    upstreamAutomationId: number;
    rootEventId: number;
    depth: number;
  }): Promise<{ runId: number }> {
    const sql = getTestDb();
    const rows = (await sql`
      INSERT INTO public.runs (
        organization_id, run_type, action_key, status, automation_id,
        approved_input
      ) VALUES (
        ${args.organizationId}, 'automation', 'run_automation', 'running',
        ${args.automationId},
        ${sql.json({
          trigger_signals: [
            {
              kind: 'event',
              source: 'workspace',
              event_id: args.rootEventId,
              event_type: 'connection.deleted',
              delivery_id: `workspace-event:${args.rootEventId}`,
              occurred_at: new Date().toISOString(),
              root_event_ids: [args.rootEventId],
              causal_automation_ids: [args.upstreamAutomationId],
              depth: args.depth,
            },
          ],
        })}
      )
      RETURNING id
    `) as unknown as Array<{ id: number }>;
    return { runId: Number(rows[0]!.id) };
  }

  it('accrues depth and ancestry instead of minting a fresh root', async () => {
    const { organizationId, automationId, api, agentId } = await subscriber(
      'Chain Org',
      ['connection.deleted']
    );
    const upstreamAutomationId = await secondAutomation(api, agentId, 'upstream');
    const rootEventId = 4242;
    const { runId } = await runWokenByWorkspaceEvent({
      organizationId,
      automationId,
      upstreamAutomationId,
      rootEventId,
      depth: 1,
    });

    await runWithActingAutomation({ automationId, runId }, async () => {
      recordLifecycleEvent({
        organizationId,
        entityType: 'connection',
        op: 'deleted',
        entityId: 77,
        summary: 'Connection deleted inside a woken run',
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
    });

    const queued = await waitForActivations(organizationId, 1);
    expect(queued).toHaveLength(1);
    const activation = queued[0]!;
    // Depth ACCRUES — this is the property that makes MAX_WORKSPACE_EVENT_DEPTH
    // reachable across audit-mediated hops. A fresh root would report 1.
    expect(activation.depth).toBe(2);
    // The chain keeps its original root rather than restarting at this row.
    expect(activation.rootEventIds).toEqual([rootEventId]);
    // Both the upstream Automation and this producer are excluded downstream,
    // which is what stops the mutual A -> B -> A cascade.
    expect(activation.causalAutomationIds).toEqual([
      upstreamAutomationId,
      automationId,
    ]);

    // The row names the run that wrote it, so a run's changes can be read
    // back together.
    const sql = getTestDb();
    const rows = await sql<{ acting_run_id: string | null }>`
      SELECT metadata->>'acting_run_id' AS acting_run_id
      FROM public.events
      WHERE organization_id = ${organizationId}
        AND metadata->>'_lobu_event_type' = 'connection.deleted'
    `;
    expect(rows.map((row) => row.acting_run_id)).toEqual([String(runId)]);
  });

  it('commits a transactional mutation while terminating an over-broad causal chain', async () => {
    const { organizationId, automationId, api, agentId } = await subscriber(
      'Causality Cap Org',
      ['connection.deleted']
    );
    const upstreamAutomationId = await secondAutomation(
      api,
      agentId,
      'cap-upstream'
    );
    const sql = getTestDb();
    const roots = Array.from(
      { length: MAX_COALESCED_AUTOMATION_EVENT_INPUTS * 2 },
      (_, index) => index + 1
    );
    const signals = [
      roots.slice(0, MAX_COALESCED_AUTOMATION_EVENT_INPUTS),
      roots.slice(MAX_COALESCED_AUTOMATION_EVENT_INPUTS),
    ].map((rootEventIds, index) => ({
      kind: 'event',
      source: 'workspace',
      event_id: rootEventIds[0],
      event_type: 'connection.deleted',
      delivery_id: `workspace-event:cap-${index}`,
      occurred_at: new Date().toISOString(),
      root_event_ids: rootEventIds,
      causal_automation_ids: [upstreamAutomationId],
      depth: 2,
    }));
    const [sourceRun] = await sql<{ id: number }>`
      INSERT INTO public.runs (
        organization_id, run_type, action_key, status, automation_id,
        approved_input
      ) VALUES (
        ${organizationId}, 'automation', 'run_automation', 'running',
        ${automationId}, ${sql.json({ trigger_signals: signals })}
      )
      RETURNING id
    `;
    const originId = `causality_cap_transaction_${Date.now()}`;

    await runWithActingAutomation(
      { automationId, runId: Number(sourceRun.id) },
      () =>
        sql.begin(async (tx) => {
          await tx`UPDATE organization SET name = 'Causality cap committed' WHERE id = ${organizationId}`;
          await insertConnectionlessAuditEvent(
            {
              entityIds: [],
              organizationId,
              originId,
              title: 'Connection deleted at causality cap',
              semanticType: 'change',
            },
            { subject: 'connection', op: 'deleted' },
            { sql: tx }
          );
        })
    );

    const [organization] = await sql<{ name: string }>`
      SELECT name FROM organization WHERE id = ${organizationId}
    `;
    expect(organization.name).toBe('Causality cap committed');
    expect(
      await sql`SELECT id FROM events
        WHERE organization_id = ${organizationId} AND origin_id = ${originId}`
    ).toHaveLength(1);
    expect(await queuedActivations(organizationId)).toEqual([]);
  });

  it('resolves the run through the declared window when the lane has no run id', async () => {
    const { organizationId, automationId, api, agentId } = await subscriber(
      'Window Org',
      ['connection.deleted']
    );
    const upstreamAutomationId = await secondAutomation(api, agentId, 'upstream');
    const rootEventId = 5353;
    const sql = getTestDb();
    const [sourceRun] = await sql<{ id: number }[]>`
      INSERT INTO public.runs (
        organization_id, run_type, action_key, status, automation_id,
        approved_input
      ) VALUES (
        ${organizationId}, 'automation', 'run_automation', 'running',
        ${automationId},
        ${sql.json({
          trigger_signals: [
            {
              kind: 'event',
              source: 'workspace',
              event_id: rootEventId,
              event_type: 'connection.deleted',
              delivery_id: `workspace-event:${rootEventId}`,
              occurred_at: new Date().toISOString(),
              root_event_ids: [rootEventId],
              causal_automation_ids: [upstreamAutomationId],
              depth: 3,
            },
          ],
        })}
      ) RETURNING id
    `;

    // The declared Automation source carries the producing run.
    await runWithActingAutomation(
      { automationId, runId: sourceRun.id },
      async () => {
        recordLifecycleEvent({
          organizationId,
          entityType: 'connection',
          op: 'deleted',
          entityId: 88,
          summary: 'Connection deleted by an agent-lane run',
        });
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    );

    const queued = await waitForActivations(organizationId, 1);
    expect(queued[0]!.depth).toBe(4);
    expect(queued[0]!.rootEventIds).toEqual([rootEventId]);
  });

  it('does not inherit when an explicit producer disagrees with the ambient scope', async () => {
    const { organizationId, automationId, api, agentId } = await subscriber(
      'Mismatch Org',
      ['connection.deleted']
    );
    // A REAL second Automation: `events.automation_id` carries a foreign key,
    // so a fabricated id would fail the insert rather than test attribution.
    const otherAutomationId = await secondAutomation(api, agentId, 'other');
    const { runId } = await runWokenByWorkspaceEvent({
      organizationId,
      automationId,
      upstreamAutomationId: automationId,
      rootEventId: 6464,
      depth: 2,
    });

    // Inside the scope of `automationId`'s run, but the row is explicitly
    // attributed to a DIFFERENT Automation. Inheriting the surrounding run's
    // chain would put another Automation's ancestry on this row.
    await runWithActingAutomation({ automationId, runId }, async () => {
      await insertConnectionlessAuditEvent(
        {
          entityIds: [],
          organizationId,
          originId: `explicit_producer_${Date.now()}`,
          title: 'Connection deleted, explicitly attributed',
          semanticType: 'change',
          automationId: otherAutomationId,
          metadata: {
            category: 'lifecycle',
            entity_type: 'connection',
            op: 'deleted',
            entity_id: '55',
          },
        },
        { subject: 'connection', op: 'deleted' }
      );
    });

    const queued = await waitForActivations(organizationId, 1);
    expect(queued[0]!.causalAutomationIds).toEqual([otherAutomationId]);
    expect(queued[0]!.depth).toBe(1);
  });

  it('starts a fresh chain when the producing run had no workspace trigger', async () => {
    const { organizationId, automationId } = await subscriber('Fresh Org', [
      'connection.deleted',
    ]);
    const sql = getTestDb();
    // A schedule- or connector-triggered run: real producer, no upstream chain.
    const rows = (await sql`
      INSERT INTO public.runs (
        organization_id, run_type, action_key, status, automation_id
      ) VALUES (
        ${organizationId}, 'automation', 'run_automation', 'running',
        ${automationId}
      )
      RETURNING id
    `) as unknown as Array<{ id: number }>;

    await runWithActingAutomation(
      { automationId, runId: Number(rows[0]!.id) },
      async () => {
        recordLifecycleEvent({
          organizationId,
          entityType: 'connection',
          op: 'deleted',
          entityId: 66,
          summary: 'Connection deleted by a scheduled run',
        });
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    );

    const queued = await waitForActivations(organizationId, 1);
    expect(queued[0]!.depth).toBe(1);
    expect(queued[0]!.causalAutomationIds).toEqual([automationId]);
  });

  it('starts a fresh chain when the run was woken by a connector event', async () => {
    const { organizationId, automationId } = await subscriber('Connector Org', [
      'connection.deleted',
    ]);
    const sql = getTestDb();
    // A connector-triggered run: `approved_input` HAS trigger signals, but none
    // of them workspace ones. Deriving ancestry from these would produce an
    // EMPTY root set, which `activateWorkspaceEventTask` rejects — the row must
    // instead start its own chain.
    const rows = (await sql`
      INSERT INTO public.runs (
        organization_id, run_type, action_key, status, automation_id,
        approved_input
      ) VALUES (
        ${organizationId}, 'automation', 'run_automation', 'running',
        ${automationId},
        ${sql.json({
          trigger_signals: [
            {
              connector_key: 'gmail',
              event_type: 'message.received',
              delivery_id: 'gmail:msg-1',
              label: 'New message',
              input_text: 'New message received',
            },
          ],
        })}
      )
      RETURNING id
    `) as unknown as Array<{ id: number }>;

    await runWithActingAutomation(
      { automationId, runId: Number(rows[0]!.id) },
      async () => {
        recordLifecycleEvent({
          organizationId,
          entityType: 'connection',
          op: 'deleted',
          entityId: 99,
          summary: 'Connection deleted by a connector-triggered run',
        });
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    );

    const queued = await waitForActivations(organizationId, 1);
    expect(queued).toHaveLength(1);
    expect(queued[0]!.rootEventIds).toHaveLength(1);
    expect(queued[0]!.depth).toBe(1);
    expect(queued[0]!.causalAutomationIds).toEqual([automationId]);
  });

  it('does not inherit through a window belonging to another Automation', async () => {
    const { organizationId, automationId, api, agentId } = await subscriber(
      'Foreign Window Org',
      ['connection.deleted']
    );
    const upstreamAutomationId = await secondAutomation(api, agentId, 'upstream');
    const sql = getTestDb();
    // The declared run belongs to the other Automation. Caller input must not
    // be allowed to plant that Automation into this row's causal path.
    const [sourceRun] = await sql<{ id: number }[]>`
      INSERT INTO public.runs (
        organization_id, run_type, action_key, status, automation_id,
        approved_input
      ) VALUES (
        ${organizationId}, 'automation', 'run_automation', 'running',
        ${upstreamAutomationId},
        ${sql.json({
          trigger_signals: [
            {
              kind: 'event',
              source: 'workspace',
              event_id: 7575,
              event_type: 'connection.deleted',
              delivery_id: 'workspace-event:7575',
              occurred_at: new Date().toISOString(),
              root_event_ids: [7575],
              causal_automation_ids: [upstreamAutomationId],
              depth: 5,
            },
          ],
        })}
      ) RETURNING id
    `;

    await runWithActingAutomation(
      { automationId, runId: sourceRun.id },
      async () => {
        recordLifecycleEvent({
          organizationId,
          entityType: 'connection',
          op: 'deleted',
          entityId: 111,
          summary: 'Connection deleted with a foreign declared window',
        });
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    );

    const queued = await waitForActivations(organizationId, 1);
    expect(queued[0]!.depth).toBe(1);
    expect(queued[0]!.rootEventIds).toHaveLength(1);
    expect(queued[0]!.causalAutomationIds).toEqual([automationId]);
  });
});

/**
 * One change writes several audit rows under one `<subject>.<op>` type: the
 * config or workspace event that commits with it, plus lifecycle and
 * entity-history copies. A subscriber must still run once per change, whether
 * or not it is bound to the entity the changed object belongs to.
 */
describe('one change starts each subscriber once', () => {
  beforeEach(async () => {
    await cleanupTestDatabase();
  });

  async function scenario(eventType: string, ...matches: Array<Record<string, string>>) {
    const workspace = await TestWorkspace.create({ name: 'One Run Org' });
    const organizationId = workspace.org.id;
    const agent = await createTestAgent({
      organizationId,
      ownerUserId: workspace.users.owner.id,
      agentId: 'one-run-agent',
    });
    const entity = await createTestEntity({
      name: 'Bound record',
      organization_id: organizationId,
    });
    const subscribe = async (
      slug: string,
      options: { entity_id?: number; match?: Record<string, string> } = {}
    ) => {
      const created = (await workspace.owner.automations.create({
        slug,
        prompt: 'Handle the change.',
        managed_agent_id: agent.agentId,
        ...(options.entity_id ? { entity_id: options.entity_id } : {}),
        triggers: [
          {
            kind: 'event',
            source: 'workspace',
            event_types: [eventType],
            execution: 'window',
            active_run: 'queue',
            ...(options.match ? { match: options.match } : {}),
          },
        ],
      })) as { automation_id: string };
      return Number(created.automation_id);
    };
    const unbound = await subscribe('unbound-subscriber');
    const bound = await subscribe('bound-subscriber', { entity_id: entity.id });
    const matching: number[] = [];
    for (const [index, match] of matches.entries()) {
      matching.push(await subscribe(`matching-subscriber-${index}`, { match }));
    }
    return { workspace, organizationId, agent, entity, subscribe, unbound, bound, matching };
  }

  /**
   * Wait for every audit copy of the change, run every activation they queued,
   * and count the runs each subscriber got.
   */
  async function runsPerSubscriber(
    organizationId: string,
    eventType: string,
    auditRows: number,
    subscribers: number[]
  ): Promise<number[]> {
    const sql = getTestDb();
    const written = async () =>
      (
        await sql`
          SELECT id FROM public.events
          WHERE organization_id = ${organizationId}
            AND metadata->>'_lobu_event_type' = ${eventType}
        `
      ).length;
    for (let attempt = 0; attempt < 60 && (await written()) < auditRows; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(await written()).toBe(auditRows);
    // The copies queue after they commit, so let that settle.
    await new Promise((resolve) => setTimeout(resolve, 300));
    for (const activation of await queuedActivations(organizationId)) {
      await activateWorkspaceEventTask(activation);
    }
    const counts: number[] = [];
    for (const automationId of subscribers) {
      const runs = await sql`
        SELECT id FROM public.runs
        WHERE run_type = 'automation' AND automation_id = ${automationId}
      `;
      counts.push(runs.length);
    }
    return counts;
  }

  /** A run can read as an ordinary member, so the event it points at must be readable by one. */
  async function expectActivationReadableByMember(organizationId: string, userId: string) {
    const activations = await queuedActivations(organizationId);
    expect(activations).toHaveLength(1);
    const reader = await TestApiClient.for({ organizationId, userId, memberRole: 'member' });
    const { content } = (await reader.knowledge.read({
      content_ids: [activations[0]!.eventId],
    })) as { content: Array<{ id: number }> };
    expect(content.map((row) => Number(row.id))).toEqual([activations[0]!.eventId]);
  }

  /** The history filtered to one member lists the change once, not once per audit row. */
  async function expectOneHistoryRow(workspace: TestWorkspace, memberId: string) {
    const { content } = (await workspace.owner.knowledge.read({
      resource_kind: 'member',
      resource_id: memberId,
    })) as { content: Array<{ metadata: { category: string } }> };
    expect(content.map((row) => row.metadata.category)).toEqual(['workspace']);
  }

  it('runs once for a deleted connection', async () => {
    const { workspace, organizationId, entity, unbound, bound, matching } = await scenario(
      'connection.deleted',
      { connector_key: 'example.source' },
      { action: 'connection_deleted' },
      { entity_type: 'connection' }
    );
    const connection = await createTestConnection({
      organization_id: organizationId,
      connector_key: 'example.source',
      entity_ids: [entity.id],
      created_by: workspace.users.owner.id,
    });

    expect(await workspace.owner.connections.delete(connection.id)).toMatchObject({
      deleted: true,
    });

    expect(
      await runsPerSubscriber(organizationId, 'connection.deleted', 3, [unbound, bound, ...matching])
    ).toEqual([1, 1, 1, 1, 1]);
  });

  it('runs once for a deleted feed', async () => {
    const { workspace, organizationId, entity, unbound, bound, matching } = await scenario(
      'feed.deleted',
      { feed_key: 'default' },
      { action: 'feed_deleted' },
      { resource_kind: 'feed' }
    );
    const connection = await createTestConnection({
      organization_id: organizationId,
      connector_key: 'example.source',
      entity_ids: [entity.id],
      created_by: workspace.users.owner.id,
    });
    const [feed] = await getTestDb()`
      SELECT id FROM feeds WHERE connection_id = ${connection.id}
    `;

    expect(await workspace.owner.feeds.delete({ feed_id: Number(feed!.id) })).toMatchObject({
      deleted: true,
    });

    expect(
      await runsPerSubscriber(organizationId, 'feed.deleted', 2, [unbound, bound, ...matching])
    ).toEqual([1, 1, 1, 1, 1]);
  });

  it('runs once for a deleted Automation', async () => {
    const { workspace, organizationId, agent, entity, unbound, bound, matching } =
      await scenario(
        'automation.deleted',
        { automation_name: 'Doomed' },
        { action: 'delete' },
        { entity_type: 'automation' }
      );
    const doomed = (await workspace.owner.automations.create({
      slug: 'doomed',
      name: 'Doomed',
      prompt: 'Deleted by this test.',
      managed_agent_id: agent.agentId,
      entity_id: entity.id,
    })) as { automation_id: string };

    expect(await workspace.owner.automations.delete({ automation_ids: [doomed.automation_id] })).toMatchObject({
      summary: { successful: 1 },
    });

    expect(
      await runsPerSubscriber(organizationId, 'automation.deleted', 3, [unbound, bound, ...matching])
    ).toEqual([1, 1, 1, 1, 1]);
  });

  it('runs once for each created Automation', async () => {
    const { workspace, organizationId, agent, unbound } = await scenario('automation.created');
    await workspace.owner.automations.create({
      slug: 'fresh',
      prompt: 'Created by this test.',
      managed_agent_id: agent.agentId,
    });

    // Three were created: both subscribers and this one. Each wrote two rows.
    expect(await runsPerSubscriber(organizationId, 'automation.created', 6, [unbound])).toEqual([3]);
  });

  it('runs once for a created connection', async () => {
    const { workspace, organizationId, unbound } = await scenario('connection.created');
    await createTestConnectorDefinition({
      organization_id: organizationId,
      key: 'example.source',
      name: 'Example source',
    });
    expect(
      await workspace.owner.connections.create({ connector_key: 'example.source' })
    ).toMatchObject({ connection: { connector_key: 'example.source' } });

    expect(await runsPerSubscriber(organizationId, 'connection.created', 2, [unbound])).toEqual([1]);
  });

  it('runs once for a renamed agent', async () => {
    const { workspace, organizationId, agent, unbound, matching } = await scenario(
      'agent.updated',
      { entity_type: 'agent', entity_id: 'one-run-agent' },
      { entity_id: 'another-agent' }
    );
    const session = await createTestSession(workspace.users.owner.id);
    const response = await post(`/api/${workspace.org.slug}/manage_agents`, {
      cookie: session.cookieHeader,
      body: { action: 'update', agent_id: agent.agentId, name: 'Renamed agent' },
    });
    expect(response.status).toBe(200);

    expect(
      await runsPerSubscriber(organizationId, 'agent.updated', 2, [unbound, ...matching])
    ).toEqual([1, 1, 0]);
  });

  it('runs once for a removed member', async () => {
    const { workspace, organizationId, subscribe, unbound, matching } = await scenario(
      'member.deleted',
      { resource_kind: 'member', actor_source: 'ui' }
    );
    const { member, owner } = workspace.users;
    await ensureMemberEntity({
      organizationId,
      userId: member.id,
      name: 'Leaving member',
      email: member.email,
      role: 'member',
      status: 'active',
    });
    const [record] = await getTestDb()`
      SELECT entity_id FROM entity_identities
      WHERE organization_id = ${organizationId}
        AND namespace = 'auth_user_id' AND identifier = ${member.id}
    `;
    const [membership] = await getTestDb()`
      SELECT id FROM member
      WHERE "organizationId" = ${organizationId} AND "userId" = ${member.id}
    `;
    const byMembership = await subscribe('by-membership', {
      match: { resource_id: String(membership!.id) },
    });
    const byUser = await subscribe('by-user', { match: { entity_id: member.id } });
    const session = await createTestSession(owner.id);
    const response = await post(`/api/${workspace.org.slug}/manage_entity`, {
      cookie: session.cookieHeader,
      body: { action: 'delete', entity_id: Number(record!.entity_id) },
    });
    expect(response.status).toBe(200);

    expect(
      await runsPerSubscriber(organizationId, 'member.deleted', 2, [
        unbound,
        ...matching,
        byMembership,
        byUser,
      ])
    ).toEqual([1, 1, 1, 1]);
    await expectActivationReadableByMember(organizationId, owner.id);
    await expectOneHistoryRow(workspace, String(membership!.id));
  });

  it('runs once for a member removed through the sign-in route', async () => {
    const { workspace, organizationId, subscribe, unbound, matching } = await scenario(
      'member.deleted',
      { resource_kind: 'member', actor_source: 'ui' }
    );
    const { member, owner } = workspace.users;
    const [membership] = await getTestDb()`
      SELECT id FROM member
      WHERE "organizationId" = ${organizationId} AND "userId" = ${member.id}
    `;
    const byMembership = await subscribe('by-membership', {
      match: { resource_id: String(membership!.id) },
    });
    const byUser = await subscribe('by-user', { match: { entity_id: member.id } });
    const session = await createTestSession(owner.id);
    const response = await post('/api/auth/organization/remove-member', {
      cookie: session.cookieHeader,
      body: { memberIdOrEmail: membership!.id, organizationId },
    });
    expect(response.status).toBe(200);

    expect(
      await runsPerSubscriber(organizationId, 'member.deleted', 2, [
        unbound,
        ...matching,
        byMembership,
        byUser,
      ])
    ).toEqual([1, 1, 1, 1]);
    await expectActivationReadableByMember(organizationId, owner.id);
    await expectOneHistoryRow(workspace, String(membership!.id));
  });

  it('runs once for an added member', async () => {
    const { workspace, organizationId, unbound, matching } = await scenario(
      'member.created',
      { resource_kind: 'member', actor_source: 'ui' }
    );
    const joiner = await createTestUser({ email: 'joiner@test.example.com' });
    const auth = await createAuth(getEnvFromProcess());
    // Server-only Better Auth call: no HTTP route adds a member directly.
    const { addMember } = auth.api as unknown as {
      addMember(input: {
        body: { userId: string; organizationId: string; role: string };
      }): Promise<unknown>;
    };
    await addMember({ body: { userId: joiner.id, organizationId, role: 'member' } });

    expect(
      await runsPerSubscriber(organizationId, 'member.created', 2, [unbound, ...matching])
    ).toEqual([1, 1]);
    await expectActivationReadableByMember(organizationId, workspace.users.owner.id);
    const [membership] = await getTestDb()`
      SELECT id FROM member
      WHERE "organizationId" = ${organizationId} AND "userId" = ${joiner.id}
    `;
    await expectOneHistoryRow(workspace, String(membership!.id));
  });
});
