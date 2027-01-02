import type { AutomationReadback } from "../scripts/configure-product-activity";
import { readFileSync } from "node:fs";
import type { ReactionClient, ReactionContext } from "@lobu/connector-sdk";
import type { AutomationClaimNextWindowContext } from "@lobu/core/contracts/tools/manage-automations";
import { beforeEach, expect, test } from "vitest";
import { materializeDueAutomationRuns } from "../../../packages/server/src/automations/automation";
import { executeReaction } from "../../../packages/server/src/automations/reaction-executor";
import type { DbClient } from "../../../packages/server/src/db/client";
import { claimPendingAutomationRun } from "../../../packages/server/src/runs/queue-service";
import { buildClientSDK } from "../../../packages/server/src/sandbox/client-sdk";
import { createTestAutomationSubscription } from "../../../packages/server/src/__tests__/setup/automation-subscriptions";
import {
  cleanupTestDatabase,
  getTestDb,
} from "../../../packages/server/src/__tests__/setup/test-db";
import {
  arrivalsSettled,
  createTestAgent,
  createTestConnection,
  createTestEvent,
  insertChatConnectionRow,
  ownerToolContext,
} from "../../../packages/server/src/__tests__/setup/test-fixtures";
import { TestWorkspace } from "../../../packages/server/src/__tests__/setup/test-mcp-client";
import { runIssueTracker } from "../issue-tracker.reaction";
import config from "../lobu.config";
import { ISSUE_CHANGES_SQL } from "../product-activity-digest.prompt";
import {
  configureLiveProductActivityDigest,
  configureProductActivityDigest,
} from "../scripts/configure-product-activity";

beforeEach(cleanupTestDatabase);

async function migrationBaseline(client: TestWorkspace["owner"], id: string) {
  const { automation } = (await client.automations.get({
    automation_id: id,
  })) as AutomationReadback;
  return {
    version: automation.version,
    execution_config: automation.execution_config ?? null,
    reaction_script: automation.reaction_script ?? null,
    triggers: automation.triggers,
    delivery_target: automation.delivery_target ?? null,
    device_worker_id: automation.device_worker_id ?? null,
    agent_kind: automation.agent_kind ?? null,
  };
}

async function startNativeWindow(
  workspace: TestWorkspace,
  id: string,
  agentId: string,
  limit?: number
) {
  const sql = getTestDb();
  await materializeDueAutomationRuns(
    { ENVIRONMENT: "test" },
    sql as unknown as DbClient,
    Number(id)
  );
  const [run] = await sql`
    SELECT id FROM runs WHERE automation_id = ${id}
      AND run_type = 'automation' AND status = 'pending'
    ORDER BY id LIMIT 1
  `;
  if (!run) throw new Error("Expected the native schedule to enqueue a run");
  const runId = Number(run.id);
  const claimed = await sql.begin((tx) =>
    claimPendingAutomationRun(tx as unknown as DbClient, {
      runId,
      automationId: Number(id),
      claimedBy: `lobu:${agentId}`,
      status: "running",
    })
  );
  expect(claimed).toBe(true);
  const context = (await workspace.owner.knowledge.read({
    automation_id: Number(id),
    run_id: runId,
    limit,
  })) as AutomationClaimNextWindowContext;
  return { run_id: runId, context };
}

test("native cutover preserves bound Slack delivery and the checkpoint", async () => {
  const workspace = await TestWorkspace.create({
    name: "Synthetic digest cutover",
  });
  const sql = getTestDb();
  const agent = await createTestAgent({
    organizationId: workspace.org.id,
    ownerUserId: workspace.users.owner.id,
    agentId: "synthetic-digest-delivery",
  });
  await insertChatConnectionRow({
    id: "slackinst-synthetic-digest",
    organizationId: workspace.org.id,
    agentId: null,
    platform: "slack",
    metadata: { teamId: "T_SYNTHETIC_DIGEST" },
  });
  const [connection] = await sql`
    SELECT id FROM connections WHERE organization_id = ${workspace.org.id}
      AND slug = 'slackinst-synthetic-digest'
  `;
  const delivery = {
    connection_id: Number(connection.id),
    channel_id: "slack:C_SYNTHETIC_DIGEST",
  };
  await createTestAutomationSubscription({
    organizationId: workspace.org.id,
    agentId: agent.agentId,
    connectionId: delivery.connection_id,
    platform: "slack",
    channelId: delivery.channel_id,
    teamId: "T_SYNTHETIC_DIGEST",
    configuredBy: workspace.users.owner.id,
  });
  const created = await workspace.owner.automations.create({
    slug: "product-activity-digest",
    name: "Synthetic scheduled digest",
    managed_agent_id: agent.agentId,
    delivery_target: delivery,
    triggers: [{ kind: "schedule", cron: "*/20 * * * *" }],
    prompt: "Synthetic legacy job.",
    sources: [
      { name: "reaction_window", query: "SELECT * FROM events WHERE FALSE" },
    ],
  });
  if (!("automation_id" in created))
    throw new Error("Expected the synthetic Automation to be created");
  const id = String(created.automation_id);
  const checkpoint = new Date(Date.now() - 60_000).toISOString();
  await sql`UPDATE automations SET next_window_start = ${checkpoint}, execution_config = ${sql.json({ executor: { kind: "external" } })} WHERE id = ${id}`;
  const reaction = readFileSync(
    new URL("../product-activity-digest.reaction.ts", import.meta.url),
    "utf8"
  );

  const reviewed = await migrationBaseline(workspace.owner, id);
  await expect(
    configureProductActivityDigest(
      workspace.owner,
      id,
      reaction,
      {
        namespace: "synthetic-production",
        logStart: "2026-10-01T00:00:00.000Z",
        productStart: "2026-10-01T00:00:00.000Z",
      },
      {
        managedAgentId: agent.agentId,
        baseline: { ...reviewed, version: reviewed.version + 1 },
      }
    )
  ).rejects.toThrow("configuration changed");
  await expect(
    configureProductActivityDigest(
      workspace.owner,
      id,
      reaction,
      {
        namespace: "synthetic-production",
        logStart: "2026-10-01T00:00:00.000Z",
        productStart: "2026-10-01T00:00:00.000Z",
      },
      { managedAgentId: "synthetic-other-owner", baseline: reviewed }
    )
  ).rejects.toThrow("preserve the existing owning agent");
  expect(await migrationBaseline(workspace.owner, id)).toEqual(reviewed);

  await configureProductActivityDigest(
    workspace.owner,
    id,
    reaction,
    {
      namespace: "synthetic-production",
      logStart: "2026-10-01T00:00:00.000Z",
      productStart: "2026-10-01T00:00:00.000Z",
    },
    {
      managedAgentId: agent.agentId,
      baseline: await migrationBaseline(workspace.owner, id),
    }
  );

  const [stored] = await sql`
    SELECT managed_agent_id, delivery_target, triggers, execution_config,
      next_window_start, next_run_at, schedule
    FROM automations WHERE id = ${id}
  `;
  expect(stored).toMatchObject({
    managed_agent_id: agent.agentId,
    delivery_target: delivery,
    triggers: [
      {
        kind: "schedule",
        cron: "*/20 * * * *",
        timezone: "UTC",
        skip_if_unchanged: false,
      },
    ],
    execution_config: null,
    schedule: "*/20 * * * *",
  });
  expect(new Date(stored.next_window_start).toISOString()).toBe(checkpoint);

  expect(new Date(stored.next_run_at).getTime()).toBeGreaterThan(Date.now());
  await sql`UPDATE automations SET next_run_at = NOW() - INTERVAL '1 second' WHERE id = ${id}`;
  const activity = await workspace.owner.automations.listDue();
  expect(activity.due.map((item) => item.automation_id)).not.toContain(
    Number(id)
  );

  // The native scheduler queues the window; its agent reads and completes it.
  const claimed = await startNativeWindow(workspace, id, agent.agentId);
  expect(claimed.context.window_start).toBe(checkpoint);
  expect(claimed.context.content).toEqual([]);
  await workspace.owner.automations.completeWindow({
    automation_id: id,
    run_id: claimed.run_id,
    window_token: claimed.context.window_token,
    extracted_data: {
      digests: [],
      product_progress: [],
      log_progress: [
        {
          content: "Checked synthetic-production through 00:20 UTC",
          metadata: {
            checkpoint_key: `product-activity-digest:${id}:synthetic-production`,
            namespace: "synthetic-production",
            window_end: "2026-10-01T00:20:00.000Z",
            recent_windows: [],
          },
        },
      ],
    },
    client_id: "synthetic-native-client",
  });
  const progress = await sql`
    SELECT metadata FROM events WHERE automation_id = ${id}
      AND metadata->>'automation_output' = 'log_progress'
  `;
  expect(progress).toHaveLength(1);
  expect(progress[0].metadata.window_end).toBe("2026-10-01T00:20:00.000Z");
  const [advanced] =
    await sql`SELECT next_window_start, next_run_at FROM automations WHERE id = ${id}`;
  expect(new Date(advanced.next_window_start).toISOString()).toBe(
    claimed.context.window_end
  );
  expect(new Date(advanced.next_run_at).getTime()).toBeGreaterThan(Date.now());
  const after = await workspace.owner.automations.listDue();
  expect(after.due).toEqual([]);
});

test("native migration pauses cadence without changing a claimed definition", async () => {
  const workspace = await TestWorkspace.create({
    name: "Synthetic active digest",
  });
  const sql = getTestDb();
  const agent = await createTestAgent({
    organizationId: workspace.org.id,
    ownerUserId: workspace.users.owner.id,
    agentId: "synthetic-active-digest",
  });
  const created = await workspace.owner.automations.create({
    slug: "product-activity-digest",
    name: "Synthetic digest",
    managed_agent_id: agent.agentId,
    prompt: "Synthetic legacy digest",
    triggers: [
      { kind: "schedule", cron: "*/20 * * * *", skip_if_unchanged: false },
    ],
  });
  if (!("automation_id" in created))
    throw new Error("Expected a created Automation");
  const id = String(created.automation_id);
  await sql`UPDATE automations SET execution_config = ${sql.json({ executor: { kind: "external" } })}, next_run_at = NOW() - INTERVAL '1 second', next_window_start = NOW() - INTERVAL '1 minute' WHERE id = ${id}`;
  const claimed = await workspace.owner.automations.claimNextWindow({
    automation_id: id,
  });
  const baseline = await migrationBaseline(workspace.owner, id);
  await expect(
    configureProductActivityDigest(
      workspace.owner,
      id,
      readFileSync(
        new URL("../product-activity-digest.reaction.ts", import.meta.url),
        "utf8"
      ),
      {
        namespace: "synthetic-production",
        logStart: "2026-10-01T00:00:00.000Z",
        productStart: "2026-10-01T00:00:00.000Z",
      },
      { managedAgentId: agent.agentId, baseline }
    )
  ).rejects.toThrow("wait for the active digest run");
  const after = await migrationBaseline(workspace.owner, id);
  expect(after).toEqual({ ...baseline, triggers: [] });
  const [run] =
    await sql`SELECT status FROM runs WHERE id = ${Number(claimed.run_id)}`;
  expect(run.status).toBe("running");
});

test("ClickHouse progress survives completion retries and product pagination without a legacy feed", async () => {
  const workspace = await TestWorkspace.create({
    name: "Synthetic primary digest",
  });
  const sql = getTestDb();
  const agent = await createTestAgent({
    organizationId: workspace.org.id,
    ownerUserId: workspace.users.owner.id,
    agentId: "synthetic-query-digest",
  });
  const created = await workspace.owner.automations.create({
    slug: "product-activity-digest",
    name: "Synthetic query digest",
    prompt: "Synthetic pre-cutover processor",
    managed_agent_id: agent.agentId,
    sources: [{ name: "content", query: "SELECT * FROM events WHERE FALSE" }],
  });
  if (!("automation_id" in created))
    throw new Error("Expected the synthetic Automation to be created");
  const id = String(created.automation_id);
  await configureProductActivityDigest(
    workspace.owner,
    id,
    readFileSync(
      new URL("../product-activity-digest.reaction.ts", import.meta.url),
      "utf8"
    ),
    {
      namespace: "synthetic-production",
      logStart: "2026-10-01T00:00:00.000Z",
      productStart: "2026-10-01T00:00:00.000Z",
    },
    {
      managedAgentId: agent.agentId,
      baseline: await migrationBaseline(workspace.owner, id),
    }
  );
  const start = new Date(Date.now() - 60_000);
  await sql`UPDATE automations SET next_window_start = ${start}, next_run_at = NOW() - INTERVAL '1 second' WHERE id = ${id}`;
  for (const [slug, contents] of [
    ["synthetic-unlisted-connection", ["Unlisted source must not be consumed"]],
    ["github-app-install", ["Synthetic commit", "Synthetic PR"]],
  ] as const) {
    const connection = await createTestConnection({
      organization_id: workspace.org.id,
      connector_key: "synthetic.digest-source",
      createDefaultFeed: false,
      slug,
      created_by: workspace.users.owner.id,
    });
    for (const content of contents)
      await createTestEvent({
        organization_id: workspace.org.id,
        connection_id: connection.id,
        feed_key: "commits",
        content,
        metadata: { source: slug },
        created_at: new Date(start.getTime() + 30_000),
      });
  }
  const first = await startNativeWindow(workspace, id, agent.agentId, 1);
  expect(first.context.page.has_more).toBe(true);
  const cursor = first.context.page.next_cursor;
  if (!cursor) throw new Error("Expected a second product page");
  const second = (await workspace.owner.knowledge.read({
    automation_id: Number(id),
    run_id: first.run_id,
    limit: 1,
    before_occurred_at: cursor.occurred_at,
    before_id: cursor.id,
  })) as AutomationClaimNextWindowContext;
  expect(second.page.has_more).toBe(false);
  expect(
    [...first.context.content, ...second.content]
      .map((row) => (row as { payload_text: string }).payload_text)
      .sort()
  ).toEqual(["Synthetic PR", "Synthetic commit"]);
  const completion = {
    automation_id: id,
    run_id: first.run_id,
    window_tokens: [first.context.window_token, second.window_token],
  };
  const snapshot = {
    window_start: "2026-10-01T00:00:00.000Z",
    window_end: "2026-10-01T00:20:00.000Z",
    parsed_records: "9007199254740993",
    errors: "1",
    warnings: "0",
    http_client_errors: "0",
    http_server_errors: "0",
  };
  const progress = {
    content: "Checked the first production log window",
    metadata: {
      checkpoint_key: `product-activity-digest:${id}:synthetic-production`,
      namespace: "synthetic-production",
      window_end: snapshot.window_end,
      recent_windows: [snapshot],
    },
  };
  await expect(
    workspace.owner.automations.completeWindow({
      ...completion,
      extracted_data: {
        digests: [],
        product_progress: [],
        log_progress: [
          {
            ...progress,
            metadata: {
              ...progress.metadata,
              recent_windows: [{ ...snapshot, errors: "-1" }],
            },
          },
        ],
      },
    })
  ).rejects.toThrow("extraction contract");
  const [unchanged] =
    await sql`SELECT next_window_start FROM automations WHERE id = ${id}`;
  expect(new Date(unchanged.next_window_start).toISOString()).toBe(
    start.toISOString()
  );
  expect(
    await sql`SELECT id FROM events WHERE automation_id = ${id}`
  ).toHaveLength(0);

  await workspace.owner.automations.completeWindow({
    ...completion,
    extracted_data: {
      digests: [],
      product_progress: [],
      log_progress: [progress],
    },
  });
  const reader = buildClientSDK(
    ownerToolContext(workspace.org.id, workspace.users.owner.id),
    { ENVIRONMENT: "test" }
  );
  const readProgress = () =>
    reader.query(`
    SELECT id, metadata FROM events WHERE automation_id = ${Number(id)}
      AND semantic_type = 'summary' AND metadata->>'automation_output' = 'log_progress'
    ORDER BY created_at DESC, id DESC LIMIT 1
  `) as Promise<Array<{ id: number; metadata: typeof progress.metadata }>>;
  expect((await readProgress())[0].metadata).toMatchObject(progress.metadata);

  // A new processor uses persisted state, not the old claim's local variables.
  // ClickHouse failure is represented by no new progress, while product arrival
  // processing can still complete. The old log cursor must survive unchanged.
  await sql`UPDATE automations SET next_run_at = NOW() - INTERVAL '1 second' WHERE id = ${id}`;
  const resumed = await startNativeWindow(workspace, id, agent.agentId);
  expect(resumed.context.window_start).toBe(first.context.window_end);
  expect(resumed.context.content).toEqual([]);
  const old = (await readProgress())[0];
  await workspace.owner.automations.completeWindow({
    automation_id: id,
    run_id: resumed.run_id,
    window_token: resumed.context.window_token,
    extracted_data: { digests: [], product_progress: [], log_progress: [] },
  });
  expect(await readProgress()).toEqual([old]);

  // Rechecked late arrivals replace the keyed current head without erasing
  // history, and without moving the event-time cursor forward.
  await sql`UPDATE automations SET next_run_at = NOW() - INTERVAL '1 second' WHERE id = ${id}`;
  const recheck = await startNativeWindow(workspace, id, agent.agentId);
  await workspace.owner.automations.completeWindow({
    automation_id: id,
    run_id: recheck.run_id,
    window_token: recheck.context.window_token,
    extracted_data: {
      digests: [],
      product_progress: [],
      log_progress: [
        {
          ...progress,
          metadata: {
            ...progress.metadata,
            recent_windows: [{ ...snapshot, errors: "2" }],
          },
        },
      ],
    },
  });
  const latest = (await readProgress())[0];
  expect(latest.id).not.toBe(old.id);
  expect(latest.metadata.window_end).toBe(old.metadata.window_end);
  expect(latest.metadata.recent_windows[0].errors).toBe("2");
  const history =
    await sql`SELECT superseded_by FROM events WHERE id = ${old.id}`;
  expect(Number(history[0].superseded_by)).toBe(Number(latest.id));
  const [advanced] =
    await sql`SELECT next_window_start FROM automations WHERE id = ${id}`;
  expect(new Date(advanced.next_window_start).toISOString()).toBe(
    recheck.context.window_end
  );
});

test("external live-source migration preserves its executor and commits product progress independently", async () => {
  const workspace = await TestWorkspace.create({
    name: "Synthetic external live analyst",
  });
  const sql = getTestDb();
  const created = await workspace.owner.automations.create({
    slug: "product-activity-digest",
    name: "Synthetic external analyst",
    prompt: "Analyze sources",
    sources: [{ name: "content", query: "SELECT * FROM events WHERE FALSE" }],
    triggers: [
      { kind: "schedule", cron: "*/20 * * * *", skip_if_unchanged: false },
    ],
  });
  if (!("automation_id" in created)) throw new Error("Expected Automation");
  const id = String(created.automation_id);
  const before = (
    (await workspace.owner.automations.get({
      automation_id: id,
    })) as AutomationReadback
  ).automation;
  const start = new Date(Date.now() - 60_000).toISOString();
  await sql`UPDATE automations SET next_window_start = ${start} WHERE id = ${id}`;
  await configureLiveProductActivityDigest(
    workspace.owner,
    id,
    readFileSync(
      new URL("../product-activity-digest.reaction.ts", import.meta.url),
      "utf8"
    ),
    {
      namespace: "synthetic-production",
      logStart: "2026-10-01T00:00:00.000Z",
      productStart: "2026-10-01T00:00:00.000Z",
    },
    before.version
  );
  const [state] =
    await sql`SELECT managed_agent_id, device_worker_id, execution_config, next_window_start FROM automations WHERE id = ${id}`;
  expect(state.managed_agent_id).toBeNull();
  expect(state.device_worker_id).toBeNull();
  expect(state.execution_config).toBeNull();
  expect(new Date(state.next_window_start).toISOString()).toBe(start);
  const progress = {
    content: "Read live source interval",
    metadata: {
      checkpoint_key: `product-activity-source:${id}`,
      window_end: "2026-10-01T01:00:00.000Z",
    },
  };
  for (const items of [[progress], []]) {
    await sql`UPDATE automations SET next_run_at = NOW() - INTERVAL '1 second' WHERE id = ${id}`;
    const claim = await workspace.owner.automations.claimNextWindow({
      automation_id: id,
    });
    if (!("context" in claim))
      throw new Error("Expected an external claim even for a quiet tick");
    expect(claim.context.content).toEqual([]);
    const completion = {
      automation_id: id,
      run_id: claim.run_id,
      window_token: claim.context.window_token,
      extracted_data: {
        digests: [],
        log_progress: [],
        product_progress: items,
      },
      note: "Read the window; no product change to report.",
    };
    await workspace.owner.automations.completeWindow(completion);
    await workspace.owner.automations.completeWindow(completion);
  }
  const rows = await sql`SELECT metadata FROM events WHERE automation_id = ${id}
    AND metadata->>'automation_output' = 'product_progress'`;
  expect(rows).toHaveLength(1);
  expect(rows[0].metadata).toMatchObject(progress.metadata);

  // An error series reaches the digest only as an Issue tracker record: the
  // real tracker writes it, the prompt's issue query names its episode, and
  // the installed reaction delivers from the persisted run alone.
  const sdk = buildClientSDK(
    ownerToolContext(workspace.org.id, workspace.users.owner.id),
    { ENVIRONMENT: "test" }
  );
  const issueType = config.entities?.find((type) => type.key === "issue");
  if (!issueType) throw new Error("issue type missing from lobu.config");
  await sdk.entitySchema.createType({
    slug: issueType.key,
    name: issueType.name ?? "Issue",
    metadata_schema: { type: "object", properties: issueType.properties },
  });
  const fingerprint = "0123456789abcdef0123456789abcdef";
  const seen = new Date().toISOString();
  let occurrence = {
    fingerprint,
    kind: "system",
    issue_title: "Error: Synthetic quota reached",
    issue_culprit: "tool synthetic_tool",
    message: "Synthetic quota reached",
    first_seen_at: seen,
    last_seen_at: seen,
    seen_2h: "4",
    seen_24h: "4",
    seen_14d: "4",
    max_orgs: "1",
    max_users: "1",
    releases_2h: ["rel-a"],
    last_release: "rel-a",
    sample_trace_id: "synthetic-trace",
  };
  const track = () =>
    runIssueTracker(
      {
        window: {
          run_id: 1,
          automation_id: 1,
          window_start: seen,
          window_end: seen,
        },
      } as Parameters<typeof runIssueTracker>[0],
      {
        ...sdk,
        query: (query: string, options?: { connection?: string }) =>
          options?.connection === "lobu-analytics"
            ? Promise.resolve([occurrence])
            : sdk.query(query, options),
      } as unknown as ReactionClient,
      false
    );
  type IssueChange = {
    fingerprint: string;
    status: string;
    priority: string;
    since: string;
    metadata: Record<string, unknown>;
  };
  const changedSince = async (start: string) =>
    (await sdk.query(
      ISSUE_CHANGES_SQL.replaceAll("{window_start}", start)
    )) as IssueChange[];
  const topicOf = (row: IssueChange) => ({
    kind: "issue",
    key: row.fingerprint,
    state: row.status,
    since: row.since,
    priority: row.priority,
  });
  const after = (iso: string) => new Date(Date.parse(iso) + 1).toISOString();

  await track();
  const [opened] = await changedSince(seen);
  expect(opened).toMatchObject({
    fingerprint,
    status: "new",
    priority: "medium",
  });

  const [installed] =
    await sql`SELECT reaction_script_compiled FROM automations WHERE id = ${id}`;
  const item = (content: string, topic: Record<string, unknown>) => ({
    title: "Synthetic quota",
    content,
    metadata: { topic },
  });
  /** Claim, complete and react to one window; `retry` reruns its reaction. */
  const deliver = async (digests: unknown[]) => {
    await sql`UPDATE automations SET next_run_at = NOW() - INTERVAL '1 second' WHERE id = ${id}`;
    await arrivalsSettled();
    const claim = await workspace.owner.automations.claimNextWindow({
      automation_id: id,
    });
    if (!("context" in claim)) throw new Error("Expected an external claim");
    // Completion enforces the topic contract before anything is persisted.
    const { since: _since, ...unmarked } = topicOf(opened);
    for (const topic of [
      undefined,
      unmarked,
      { ...topicOf(opened), key: "quota-series" },
    ])
      await expect(
        workspace.owner.automations.completeWindow({
          automation_id: id,
          run_id: claim.run_id,
          window_token: claim.context.window_token,
          extracted_data: {
            digests: [{ content: "Untyped", metadata: { topic } }],
            log_progress: [],
            product_progress: [],
          },
        })
      ).rejects.toThrow("extraction contract");
    const extracted_data = { digests, log_progress: [], product_progress: [] };
    await workspace.owner.automations.completeWindow({
      automation_id: id,
      run_id: claim.run_id,
      window_token: claim.context.window_token,
      extracted_data,
      note: "Read every topic in the window and compared it with the last digest.",
    });
    const context = {
      window: {
        automation_id: Number(id),
        run_id: claim.run_id,
        window_start: claim.context.window_start,
        window_end: claim.context.window_end,
      },
      automation: {
        id: Number(id),
        slug: "product-activity-digest",
        name: "Synthetic external analyst",
        version: 1,
      },
      organization_id: workspace.org.id,
      organization_slug: workspace.org.slug,
      extracted_data,
      trigger_signals: [],
      entities: [],
    } as unknown as ReactionContext;
    const retry = async () => {
      const run = await executeReaction({
        compiledScript: installed.reaction_script_compiled,
        context,
        env: { ENVIRONMENT: "test" },
      });
      expect(run, run.error).toMatchObject({ success: true });
      return run.returnValue;
    };
    return { result: await retry(), retry };
  };
  const untracked = {
    kind: "issue",
    key: "f".repeat(32),
    reason: "no_issue_record",
  };
  const first = await deliver([
    item("SDK quota reached at 02:15.", topicOf(opened)),
    item("A failure the tracker never admitted.", {
      ...topicOf(opened),
      key: untracked.key,
    }),
  ]);
  const createdKey = `product-activity-digest:${id}:issue:${fingerprint}:new:${opened.since}`;
  expect(first.result).toEqual({
    delivered: [createdKey],
    repeated: [],
    dropped: [untracked],
  });

  // A medium-priority spike escalates without an alert, so escalated_at stays
  // unset; the issue query still finds the transition.
  occurrence = { ...occurrence, seen_2h: "40", seen_24h: "45", seen_14d: "60" };
  await track();
  const [escalated] = await changedSince(after(opened.since));
  expect(escalated).toMatchObject({ status: "escalating", priority: "medium" });
  expect(escalated.metadata.escalated_at).toBeUndefined();

  // Retrying the completed first run after that change repeats its own key.
  expect(await first.retry()).toEqual({
    delivered: [],
    repeated: [createdKey],
    dropped: [untracked],
  });
  const second = await deliver([
    item("SDK quota failures are spreading.", topicOf(escalated)),
  ]);
  const escalatedKey = `product-activity-digest:${id}:issue:${fingerprint}:escalating:${escalated.since}`;
  expect(second.result).toEqual({
    delivered: [escalatedKey],
    repeated: [],
    dropped: [],
  });
  // A soft delete keeps the record's identity: a retry still repeats.
  await sql`UPDATE entities SET deleted_at = NOW()
    WHERE organization_id = ${workspace.org.id} AND slug = ${`issue-${fingerprint}`}`;
  expect(await second.retry()).toEqual({
    delivered: [],
    repeated: [escalatedKey],
    dropped: [],
  });
  const notifications = await sql`
    SELECT payload_text FROM events
    WHERE organization_id = ${workspace.org.id} AND semantic_type = 'notification'
      AND metadata->>'_lobu_idempotency_key' LIKE ${`product-activity-digest:${id}:%`}
    ORDER BY id`;
  expect(notifications.map((row) => row.payload_text)).toEqual([
    "SDK quota reached at 02:15.",
    "SDK quota failures are spreading.",
  ]);
});
