/**
 * A run queued behind an in-flight run is dispatched as soon as that run ends.
 *
 * The claim's one-active-run guard rejects a follow-up while its predecessor
 * runs, so the fast dispatch at enqueue claims nothing. Before this, the
 * follow-up sat `pending` until the minute `automation` tick. Both
 * terminal paths must now dispatch it: the reply-finished resolution
 * (`ApiResponseRenderer`) and `complete_window`.
 *
 * The test server runs no embedded Lobu, so a dispatched follow-up is claimed
 * by `lobu-dispatcher` and then failed with "Embedded Lobu is not available."
 * — that claim is the observable proof it left the queue.
 */
import { createServer } from 'node:http';
import { serve } from '@hono/node-server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchNextPendingAutomationRuns } from '../../../automations/automation';
import type { DbClient } from '../../../db/client';
import { ApiResponseRenderer } from '../../../gateway/api/response-renderer';
import { ExternalAuthClient } from '../../../gateway/auth/external/client';
import { UserAgentsStore } from '../../../gateway/auth/user-agents-store';
import { ConversationStateStore } from '../../../gateway/connections/conversation-state-store';
import { createGatewayStateAdapter } from '../../../gateway/connections/state-adapter';
import { QueueProducer, RunsQueue } from '../../../gateway/infrastructure/queue';
import { createAgentApi } from '../../../gateway/routes/public/agent';
import { SessionManager, StateAdapterSessionStore } from '../../../gateway/services/session-manager';
import { app } from '../../../index';
import { createPostgresAgentConfigStore } from '../../../lobu/stores/postgres-stores';
import { createAutomationRun } from '../../../runs/queue-service';
import { computePendingWindow } from '../../../utils/window-utils';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import { createTestAgent, createTestEntity } from '../../setup/test-fixtures';
import { TestApiClient, TestWorkspace } from '../../setup/test-mcp-client';

const HOURLY_WINDOW = {
  kind: 'schedule',
  cron: '0 * * * *',
  execution: 'window',
  active_run: 'coalesce',
  skip_if_unchanged: false,
};

async function setup(slug: string) {
  const sql = getTestDb();
  const workspace = await TestWorkspace.create({ name: `Next Run Dispatch ${slug}` });
  const ownerUserId = workspace.users.owner.id;
  const entity = await createTestEntity({
    name: 'Next Run Entity',
    organization_id: workspace.org.id,
    created_by: ownerUserId,
  });
  const agent = await createTestAgent({
    organizationId: workspace.org.id,
    ownerUserId,
    agentId: `next-run-agent-${slug}`,
  });
  const api = await TestApiClient.for({
    organizationId: workspace.org.id,
    userId: ownerUserId,
    memberRole: 'owner',
  });
  const created = (await api.automations.create({
    entity_id: entity.id,
    slug,
    prompt: 'Summarize content.',
    triggers: [HOURLY_WINDOW],
    managed_agent_id: agent.agentId,
  })) as { automation_id: string };
  return {
    sql,
    api,
    organizationId: workspace.org.id,
    agentId: agent.agentId,
    automationId: Number(created.automation_id),
  };
}

type Harness = Awaited<ReturnType<typeof setup>>;

/** A pending follow-up the server dispatcher would claim if nothing blocked it. */
async function insertFollowUp(
  h: Harness,
  extra: Record<string, unknown> = {}
): Promise<number> {
  const now = new Date();
  const [row] = await h.sql`
    INSERT INTO runs (organization_id, run_type, automation_id, status, approved_input)
    VALUES (${h.organizationId}, 'automation', ${h.automationId}, 'pending',
            ${h.sql.json({
              automation_id: h.automationId,
              agent_id: h.agentId,
              window_start: new Date(now.getTime() - 60_000).toISOString(),
              window_end: now.toISOString(),
              dispatch_source: 'event',
              trigger_execution: 'turn',
              ...extra,
            })})
    RETURNING id
  `;
  return Number(row.id);
}

async function runState(h: Harness, runId: number) {
  const [row] = await h.sql<{
    status: string;
    claimed_by: string | null;
    error_message: string | null;
  }>`SELECT status, claimed_by, error_message FROM runs WHERE id = ${runId}`;
  return row;
}

function renderer(): ApiResponseRenderer {
  return new ApiResponseRenderer({
    broadcast() {},
  } as unknown as ConstructorParameters<typeof ApiResponseRenderer>[0]);
}

async function finishReply(messageId: string) {
  await renderer().handleCompletion(
    {
      messageId,
      channelId: `api-${messageId}`,
      conversationId: `api-${messageId}`,
      userId: 'automation-test',
      teamId: 'api',
      timestamp: Date.now(),
    },
    'session'
  );
}

async function insertRunningTurn(h: Harness, messageId: string): Promise<number> {
  const [row] = await h.sql`
    INSERT INTO runs (organization_id, run_type, automation_id, status,
                      claimed_by, claimed_at, dispatched_message_id, approved_input)
    VALUES (${h.organizationId}, 'automation', ${h.automationId}, 'running',
            'lobu-dispatcher', NOW(), ${messageId},
            ${h.sql.json({ dispatch_source: 'event', trigger_execution: 'turn' })})
    RETURNING id
  `;
  return Number(row.id);
}

describe('next pending Automation run dispatch on completion', () => {
  beforeEach(async () => {
    await cleanupTestDatabase();
  });

  it.each(['completed', 'failed'])('dispatches the follow-up when the in-flight reply is %s', async (status) => {
    const h = await setup('reply-finished');
    const activeId = await insertRunningTurn(h, 'msg-reply-finished');
    const followUpId = await insertFollowUp(h);

    if (status === 'completed') {
      await finishReply('msg-reply-finished');
    } else {
      await renderer().handleError({
        messageId: 'msg-reply-finished',
        channelId: 'api-msg-reply-finished',
        conversationId: 'api-msg-reply-finished',
        userId: 'automation-test',
        teamId: 'api',
        timestamp: Date.now(),
        error: 'Synthetic failure',
      }, 'session');
    }

    expect((await runState(h, activeId)).status).toBe(status);
    const followUp = await runState(h, followUpId);
    expect(followUp.status).not.toBe('pending');
    expect(followUp.claimed_by).toBe('lobu-dispatcher');
    expect(followUp.error_message).toBe('Embedded Lobu is not available.');
  });

  it('bounds immediate dispatch even when every queued run fails', async () => {
    const h = await setup('bounded-dispatch');
    await h.sql`
      INSERT INTO runs (organization_id, run_type, automation_id, status, approved_input)
      SELECT ${h.organizationId}, 'automation', ${h.automationId}, 'pending',
             ${h.sql.json({ agent_id: h.agentId, dispatch_source: 'event' })}
      FROM generate_series(1, 101)
    `;

    await dispatchNextPendingAutomationRuns([h.automationId]);

    const rows = await h.sql`SELECT status FROM runs WHERE automation_id = ${h.automationId}`;
    expect(rows.filter((row) => row.status === 'failed')).toHaveLength(100);
    expect(rows.filter((row) => row.status === 'pending')).toHaveLength(1);
  });

  it('drains a backlog in order, claiming one run per Automation per pass', async () => {
    const h = await setup('drain-backlog');
    const other = await setup('drain-backlog-other');
    const script = { executor: { kind: 'script', source: 'export default async () => ({})' } };
    const queued = [await insertFollowUp(h, { agent_id: 'missing-agent' })];
    for (let i = 0; i < 5; i++) queued.push(await insertFollowUp(h, script));
    const otherId = await insertFollowUp(other, script);
    let transactions = 0;
    const db = new Proxy(h.sql, {
      get(target, key) {
        if (key === 'begin') transactions++;
        return Reflect.get(target, key);
      },
    }) as unknown as DbClient;

    const started: number[] = [];
    for (let pass = 0; pass < 5; pass++) {
      await dispatchNextPendingAutomationRuns([h.automationId, other.automationId], db);
      const running = await h.sql<{ id: string }>`
        SELECT id FROM runs
        WHERE automation_id = ${h.automationId} AND run_type = 'automation' AND status = 'running'
      `;
      expect(running).toHaveLength(1);
      started.push(Number(running[0]!.id));
      await h.sql`UPDATE runs SET status = 'completed', completed_at = NOW() WHERE id = ${started[pass]!}`;
    }

    // The failed run did not hold the lane, and the other Automation had its own.
    expect((await runState(h, queued[0]!)).status).toBe('failed');
    expect(started).toEqual(queued.slice(1));
    expect((await runState(other, otherId)).status).toBe('running');
    // At most a claim and a hand-off per run, however long the queue is.
    expect(transactions).toBeLessThanOrEqual(2 * (queued.length + 1));
  });

  it('dispatches the follow-up when complete_window commits', async () => {
    const h = await setup('complete-window');
    await h.sql`UPDATE automations SET next_run_at = NOW() - INTERVAL '10 minutes' WHERE id = ${h.automationId}`;
    const pending = await computePendingWindow(h.sql as unknown as DbClient, h.automationId);
    const active = await createAutomationRun({
      organizationId: h.organizationId,
      automationId: h.automationId,
      agentId: h.agentId,
      windowStart: pending.windowStart.toISOString(),
      windowEnd: pending.windowEnd.toISOString(),
      dispatchSource: 'scheduled',
    });
    await h.sql`
      UPDATE runs SET status = 'running', claimed_at = NOW(), claimed_by = ${`lobu:${h.agentId}`}
      WHERE id = ${active.runId}
    `;
    const followUpId = await insertFollowUp(h);
    const knowledge = (await h.api.knowledge.read({
      automation_id: h.automationId,
      run_id: active.runId,
    })) as { window_token: string };

    await h.api.automations.completeWindow({
      automation_id: String(h.automationId),
      window_token: knowledge.window_token,
      extracted_data: {},
      run_id: active.runId,
    });

    expect((await runState(h, active.runId)).status).toBe('completed');
    const followUp = await runState(h, followUpId);
    expect(followUp.status).not.toBe('pending');
    expect(followUp.claimed_by).toBe('lobu-dispatcher');
  });

  it.each([
    ['device-pinned', { device_worker_id: 'device-worker-synthetic' }],
    ['external', { executor: { kind: 'external' } }],
    ['manual-open', { agent_id: null }],
  ])('leaves a %s follow-up to its own executor', async (label, extra) => {
    const h = await setup(`leave-${label}`);
    await insertRunningTurn(h, `msg-leave-${label}`);
    const followUpId = await insertFollowUp(h, extra);

    await finishReply(`msg-leave-${label}`);

    const followUp = await runState(h, followUpId);
    expect(followUp.status).toBe('pending');
    expect(followUp.claimed_by).toBeNull();
  });
});

describe('Automation dispatcher ownership across HTTP waits', () => {
  beforeEach(async () => {
    await cleanupTestDatabase();
  });

  it.each([
    ['cancelled', 200, 'session'],
    ['reclaimed', 200, 'session'],
    ['reclaimed', 503, 'session'],
    ['unchanged', 200, 'session'],
    ['unchanged', 503, 'session'],
    ['reclaimed', 200, 'message'],
  ] as const)('fences a %s run across HTTP %s at %s', async (transition, responseStatus, waitAt) => {
    const h = await setup(`dispatch-fence-${transition}-${responseStatus}-${waitAt}`);
    const runId = await insertFollowUp(h);
    let sessionStarted!: () => void;
    let releaseSession!: () => void;
    const started = new Promise<void>(resolve => { sessionStarted = resolve; });
    const released = new Promise<void>(resolve => { releaseSession = resolve; });
    const delivered: string[] = [];
    const server = createServer(async (request, response) => {
      if (request.url === '/api/v1/agents') {
        if (waitAt === 'session') {
          sessionStarted();
          await released;
        }
        response.writeHead(responseStatus, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ agentId: h.agentId, messagesUrl: `${baseUrl}/messages` }));
      } else {
        for await (const chunk of request) delivered.push(chunk.toString());
        if (waitAt === 'message') {
          sessionStarted();
          await released;
        }
        response.writeHead(waitAt === 'message' ? 503 : 200).end('{}');
      }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const priorUrl = process.env.DISPATCHER_URL;
    let dispatch: Promise<unknown> | undefined;
    try {
      process.env.DISPATCHER_URL = baseUrl;
      vi.resetModules();
      vi.doMock('../../../lobu/gateway', async () => ({
        ...await vi.importActual<typeof import('../../../lobu/gateway')>('../../../lobu/gateway'),
        isLobuGatewayRunning: () => true,
      }));
      const { dispatchPendingAutomationRuns } = await import('../../../automations/automation');
      dispatch = dispatchPendingAutomationRuns({ db: h.sql as unknown as DbClient, runIds: [runId] });
      await started;
      if (transition === 'cancelled') {
        await h.sql`UPDATE runs SET status = 'cancelled', completed_at = now(), error_message = 'Cancelled during dispatch'
          WHERE id = ${runId}`;
      } else if (transition === 'reclaimed') {
        // A different replica reclaims with the same dispatcher name. Preserve
        // microseconds so an owner-only or JS-Date fence cannot pass this test.
        await h.sql`UPDATE runs SET claimed_at = claimed_at + interval '1 microsecond', error_message = 'Replacement claim'
          WHERE id = ${runId}`;
      }
      releaseSession();
      const result = await dispatch;
      const state = await runState(h, runId);
      if (transition === 'unchanged') {
        expect(state.status).toBe(responseStatus === 200 ? 'running' : 'failed');
        expect(result).toMatchObject({ dispatched: responseStatus === 200 ? 1 : 0, failed: responseStatus === 503 ? 1 : 0 });
      } else {
        expect(state).toMatchObject({
          status: transition === 'cancelled' ? 'cancelled' : waitAt === 'message' ? 'running' : 'claimed',
          claimed_by: waitAt === 'message' ? `lobu:${h.agentId}` : 'lobu-dispatcher',
          error_message: transition === 'cancelled' ? 'Cancelled during dispatch' : 'Replacement claim',
        });
        expect(result).toMatchObject({ reconciled: 1, dispatched: 0, failed: 0 });
      }
      expect(delivered.length).toBe(waitAt === 'message' || (transition === 'unchanged' && responseStatus === 200) ? 1 : 0);
    } finally {
      releaseSession();
      await dispatch;
      vi.doUnmock('../../../lobu/gateway');
      vi.resetModules();
      if (priorUrl === undefined) delete process.env.DISPATCHER_URL;
      else process.env.DISPATCHER_URL = priorUrl;
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
});

describe('Automation dispatch identity', () => {
  beforeEach(async () => {
    await cleanupTestDatabase();
  });

  /** An Automation on an agent owned by `ownerUserId`, created by `creator`. */
  async function automationFor(
    workspace: TestWorkspace,
    slug: string,
    ownerUserId: string,
    creator: TestApiClient
  ): Promise<Harness> {
    const { agentId } = await createTestAgent({
      organizationId: workspace.org.id,
      ownerUserId,
      agentId: slug,
    });
    const created = (await creator.automations.create({
      slug,
      prompt: 'Summarize content.',
      triggers: [HOURLY_WINDOW],
      managed_agent_id: agentId,
    })) as { automation_id: string };
    return {
      sql: getTestDb(),
      api: creator,
      organizationId: workspace.org.id,
      agentId,
      automationId: Number(created.automation_id),
    };
  }

  /** Dispatch through the real session route, userinfo endpoint and queue. */
  async function dispatchThroughGateway(runIds: number[]) {
    let agentApi: ReturnType<typeof createAgentApi> | undefined;
    let baseUrl = '';
    const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
      const listening = serve(
        {
          hostname: '127.0.0.1',
          port: 0,
          fetch: (request) =>
            new URL(request.url).pathname.startsWith('/api/v1/agents')
              ? (agentApi as NonNullable<typeof agentApi>).fetch(request)
              : app.fetch(request, { ...process.env, PUBLIC_WEB_URL: baseUrl } as never),
        },
        (info) => {
          baseUrl = `http://127.0.0.1:${info.port}`;
          resolve(listening);
        }
      );
    });
    const oauthClientCache = new Map<string, string>();
    const queue = new RunsQueue();
    const state = createGatewayStateAdapter();
    const priorUrl = process.env.DISPATCHER_URL;
    try {
      await queue.start();
      await state.connect();
      const queueProducer = new QueueProducer(queue);
      await queueProducer.start();
      agentApi = createAgentApi({
        queueProducer,
        sessionManager: new SessionManager(
          new StateAdapterSessionStore(new ConversationStateStore(state))
        ),
        publicGatewayUrl: baseUrl,
        externalAuthClient: ExternalAuthClient.fromConfig({
          issuerUrl: baseUrl,
          publicGatewayUrl: baseUrl,
          cacheStore: {
            get: async (key) => oauthClientCache.get(key) ?? null,
            set: async (key, value) => void oauthClientCache.set(key, value),
          },
        }) ?? undefined,
        userAgentsStore: new UserAgentsStore(),
        agentMetadataStore: createPostgresAgentConfigStore(),
      } as unknown as Parameters<typeof createAgentApi>[0]);
      process.env.DISPATCHER_URL = baseUrl;
      vi.resetModules();
      vi.doMock('../../../lobu/gateway', async () => ({
        ...await vi.importActual<typeof import('../../../lobu/gateway')>('../../../lobu/gateway'),
        isLobuGatewayRunning: () => true,
      }));
      const { dispatchPendingAutomationRuns } = await import('../../../automations/automation');
      await dispatchPendingAutomationRuns({ db: getTestDb() as unknown as DbClient, runIds });
    } finally {
      vi.doUnmock('../../../lobu/gateway');
      vi.resetModules();
      if (priorUrl === undefined) delete process.env.DISPATCHER_URL;
      else process.env.DISPATCHER_URL = priorUrl;
      await queue.stop();
      await state.disconnect();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  }

  async function queuedTurns(h: Harness): Promise<number> {
    const [row] = await h.sql`
      SELECT count(*)::int AS count FROM runs
      WHERE organization_id = ${h.organizationId} AND run_type <> 'automation'
        AND action_input->>'agentId' = ${h.agentId}
    `;
    return Number(row.count);
  }

  it('starts runs for every admin-owned agent, whoever created the Automation', async () => {
    const workspace = await TestWorkspace.create({ name: 'Dispatch Identity' });
    const { owner, admin } = workspace.users;
    // One workspace, one agent per admin: whichever admin an unordered lookup
    // returns first, the other one's agent would be refused.
    const ownersAgent = await automationFor(workspace, 'agent-of-owner', owner.id, workspace.admin);
    const adminsAgent = await automationFor(workspace, 'agent-of-admin', admin.id, workspace.owner);
    const runs = [await insertFollowUp(ownersAgent), await insertFollowUp(adminsAgent)];

    await dispatchThroughGateway(runs);

    expect(await Promise.all([runState(ownersAgent, runs[0]), runState(adminsAgent, runs[1])])).toEqual([
      { status: 'running', claimed_by: 'lobu:agent-of-owner', error_message: null },
      { status: 'running', claimed_by: 'lobu:agent-of-admin', error_message: null },
    ]);
    expect([await queuedTurns(ownersAgent), await queuedTurns(adminsAgent)]).toEqual([1, 1]);
  });

  it('uses an admin the agent is shared with when its owner has left', async () => {
    const workspace = await TestWorkspace.create({ name: 'Dispatch Shared Agent' });
    const { owner, admin } = workspace.users;
    const agents = [
      await automationFor(workspace, 'shared-with-owner', 'departed-user', workspace.owner),
      await automationFor(workspace, 'shared-with-admin', 'departed-user', workspace.owner),
    ];
    await new UserAgentsStore().addAgent('external', owner.id, agents[0].agentId, workspace.org.id);
    await new UserAgentsStore().addAgent('external', admin.id, agents[1].agentId, workspace.org.id);
    const runs = [await insertFollowUp(agents[0]), await insertFollowUp(agents[1])];

    await dispatchThroughGateway(runs);

    expect((await runState(agents[0], runs[0])).status).toBe('running');
    expect((await runState(agents[1], runs[1])).status).toBe('running');
  });

  it.each(['plain member', 'former member', 'nobody'] as const)(
    'never borrows an identity for an agent owned by %s',
    async (ownedBy) => {
      const workspace = await TestWorkspace.create({ name: 'Dispatch No Admin Owner' });
      const h = await automationFor(
        workspace,
        'agent-without-admin-owner',
        workspace.users.member.id,
        workspace.owner
      );
      if (ownedBy === 'former member') {
        await h.sql`DELETE FROM "member" WHERE "userId" = ${workspace.users.member.id}`;
      } else if (ownedBy === 'nobody') {
        await h.sql`UPDATE agents SET owner_platform = NULL, owner_user_id = NULL WHERE id = ${h.agentId}`;
      }
      const runId = await insertFollowUp(h);

      await dispatchThroughGateway([runId]);

      const state = await runState(h, runId);
      expect(state.status).toBe('failed');
      expect(state.error_message).toContain('(403)');
      expect(await queuedTurns(h)).toBe(0);
      const minted = await h.sql`
        SELECT 1 FROM oauth_tokens
        WHERE client_id = 'lobu-internal' AND user_id = ${workspace.users.member.id}
      `;
      expect(minted).toHaveLength(0);
    }
  );
});
