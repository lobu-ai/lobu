import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { AutomationClaimNextWindowResult } from "@lobu/core/contracts/tools/manage-automations";
import { transform } from "esbuild";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import teamConfig, {
  issueTriage,
} from "../../../../../../examples/lobu-team/lobu.config";
import watchAutomations from "../../../../../../examples/lobu-team/automation-watchdog.reaction";
import handOffTask from "../../../../../../examples/lobu-team/task-handoff.reaction";
import { TASK_HANDOFF_SQL } from "../../../../../../examples/lobu-team/task-handoff.sql";
import { TASK_RUNNER } from "../../../../../../examples/lobu-team/task-runner";
import { TASK_REVIEW_STAMPS } from "../../../../../../examples/lobu-team/task-review.schema";
import { mergeSourceImports } from "../../../../../cli/src/commands/_lib/source-bundler";
import { runAutomationReactionTask } from "../../../automations/reaction-task";
import { tokenDerivedSessionUserAgent } from "../../../auth/oauth/scopes";
import type { Env } from "../../../index";
import { buildClientSDK } from "../../../sandbox/client-sdk";
import { ensureMemberEntityType } from "../../../utils/member-entity-type";
import { initWorkspaceProvider } from "../../../workspace";
import { cleanupTestDatabase, getTestDb } from "../../setup/test-db";
import {
  createTestAccessToken,
  createTestOAuthClient,
  createTestPAT,
  createTestSession,
  seedOwnerContext,
} from "../../setup/test-fixtures";
import { mcpToolsCall, post } from "../../setup/test-helpers";
import { useViewValidator } from "../../setup/view-validator";

const TEST_ENV = {
  ENVIRONMENT: "test",
  JWT_SECRET: "synthetic-task-review-signing-secret",
} as Env;
useViewValidator(TEST_ENV);

const DRAFT =
  "Three synthetic imports failed at the same step. Each one stopped after the second page, so the page limit is the likely cause and worth testing first.";
const REVIEW_NOTE =
  "Checked against the task evidence. The page limit explains all three failures.";

let reactionSource: string;
let viewSource: string;
beforeAll(async () => {
  await initWorkspaceProvider();
  const project = fileURLToPath(
    new URL("../../../../../../examples/lobu-team/", import.meta.url)
  );
  reactionSource = (await mergeSourceImports(
    `${project}issue-triage.reaction.ts`,
    project
  ))!;
  viewSource = await readFile(`${project}views/action-list.tsx`, "utf8");
});

describe("task handoff readiness and runner activity", () => {
  it("excludes unfinished blockers from sources and the final handoff check", async () => {
    const f = await setup();
    const taskId = await f.createTask("Synthetic dependent task");
    const blockerId = await f.createTask("Synthetic prerequisite", { status: "blocked" });
    const candidates = async () =>
      (await f.sdk.query(TASK_HANDOFF_SQL.candidates)).map((row) => Number(row.task_id));
    expect(await candidates()).toContain(taskId);
    await f.sdk.entities.link({
      from_entity_id: blockerId,
      to_entity_id: taskId,
      relationship_type_slug: "blocks",
    });
    const handoff = () => handOffTask({
      extracted_data: { handoff: {
        task_id: taskId,
        next_action: "Check the synthetic import evidence.",
        acceptance: "Record the cause with a passing reproduction.",
      } },
      window: { automation_id: f.automationId, run_id: 9, window_end: new Date().toISOString() },
    } as unknown as Parameters<typeof handOffTask>[0], f.sdk);

    for (const status of ["blocked", "open", "in_progress", "review", "deferred"]) {
      await f.sdk.entities.update({ entity_id: blockerId, metadata: { status } });
      expect(await candidates()).not.toContain(taskId);
      expect(await handoff()).toMatchObject({ state: "not_eligible" });
      expect((await f.task(taskId)).metadata.home_target).toBeUndefined();
    }
    await f.sdk.entities.update({ entity_id: blockerId, metadata: { status: "done" } });
    expect(await candidates()).toContain(taskId);
  });

  it("keeps recent claimed work visible beyond the oldest 200 offered tasks", async () => {
    const f = await setup();
    const waiting = await f.createTask("Synthetic waiting task", {
      home_target: TASK_RUNNER,
    });
    const running = await f.createTask("Synthetic running task", {
      status: "in_progress",
      home_target: TASK_RUNNER,
      home_claimed_by: "synthetic-runner:run",
    });
    const [source] = await f.sql`SELECT organization_id, entity_type_id, created_by FROM entities WHERE id = ${waiting}`;
    await f.sql`INSERT INTO entities (organization_id, entity_type_id, created_by, slug, name, metadata, updated_at)
      SELECT ${source.organization_id}, ${source.entity_type_id}, ${source.created_by}, 'synthetic-waiting-' || n, 'Synthetic waiting task',
        jsonb_build_object('status', 'open', 'home_target', ${TASK_RUNNER}::text, 'next_action', 'Check the import.'), now() - interval '5 hours'
      FROM generate_series(1, 199) n`;
    await f.sql`UPDATE entities SET updated_at = now() - interval '130 minutes' WHERE id = ${waiting}`;
    await f.sql`UPDATE entities SET updated_at = now() - interval '20 minutes' WHERE id = ${running}`;
    const sent: string[] = [];
    const result = await watchAutomations({
      window: { automation_id: f.automationId, run_id: 9 },
    } as unknown as Parameters<typeof watchAutomations>[0], {
      ...f.sdk,
      notifications: {
        ...f.sdk.notifications,
        send: async ({ title }: { title: string }) => {
          sent.push(title);
          return { event_id: 1 };
        },
      },
    } as unknown as Parameters<typeof watchAutomations>[1]);
    expect(result.runner).toEqual([]);
    expect(result.problems).toEqual([]);
    expect(sent).toEqual([]);
  });

  it.each([
    ["open", "timestamp"],
    ["blocked", "timestamp"],
    ["blocked", "date"],
    ["blocked", "offset"],
  ])("finds ready %s work with %s dates beyond older ineligible offers", async (status, dateFormat) => {
    const f = await setup();
    const due_at = new Date(Date.now() - 130 * 60_000).toISOString();
    const retryAt = dateFormat === "date" ? "2000-01-01"
      : dateFormat === "offset" ? new Date(Date.parse(due_at) + 5 * 60 * 60_000).toISOString().replace("Z", "+05:00")
      : due_at;
    const waiting = await f.createTask("Synthetic ready task", {
      home_target: TASK_RUNNER,
      status,
      ...(status === "blocked" ? { home_feedback: "later", due_at: retryAt, home_result: "Retry the import." } : {}),
    });
    const deferred = { status: "blocked", home_feedback: "later", home_result: "Retry the import.", due_at };
    const ineligible = [
      { status: "blocked" },
      { status: "in_progress" },
      { next_action: " \n", home_brief: "\t" },
      { home_claimed_by: "synthetic-runner:reserved" },
      { home_feedback: "not_relevant" },
      { home_feedback: "later" },
      ...["accepted", "stopped", "needs_decision"].map((phase) => ({ work: { phase } })),
      { ...deferred, home_result: " \n" },
      { ...deferred, due_at: null },
      { ...deferred, due_at: "invalid" },
      { ...deferred, due_at: new Date(Date.now() + 60_000).toISOString() },
      { ...deferred, due_at: new Date(Date.now() - 20 * 60_000).toISOString() },
    ];
    const [source] = await f.sql`SELECT organization_id, entity_type_id, created_by FROM entities WHERE id = ${waiting}`;
    await f.sql`INSERT INTO entities (organization_id, entity_type_id, created_by, slug, name, metadata, updated_at)
      SELECT ${source.organization_id}, ${source.entity_type_id}, ${source.created_by},
        'synthetic-ineligible-' || variant || '-' || n, 'Synthetic ineligible task',
        jsonb_build_object('status', 'open', 'home_target', ${TASK_RUNNER}::text, 'next_action', 'Check the import.') || item,
        now() - interval '5 hours'
      FROM jsonb_array_elements(${f.sql.json(ineligible)}::jsonb) WITH ORDINALITY AS offers(item, variant)
      CROSS JOIN generate_series(1, 200) n`;
    await f.sql`UPDATE entities SET updated_at = now() - interval '130 minutes' WHERE id = ${waiting}`;
    const sent: string[] = [];
    const result = await watchAutomations({
      window: { automation_id: f.automationId, run_id: 9 },
    } as unknown as Parameters<typeof watchAutomations>[0], {
      ...f.sdk,
      notifications: {
        ...f.sdk.notifications,
        send: async ({ title }: { title: string }) => {
          sent.push(title);
          return { event_id: 1 };
        },
      },
    } as unknown as Parameters<typeof watchAutomations>[1]);
    expect(result.runner).toEqual([{ id: waiting, state: "runner-waiting" }]);
    expect(result.problems).toEqual([]);
    expect(sent).toHaveLength(1);
  });
});
beforeEach(cleanupTestDatabase);

type Claimed = Extract<AutomationClaimNextWindowResult, { status: "claimed" }>;
interface QueueRow {
  job: number;
  checkpoint: string;
  draft: string;
}

/** The lobu-team task page and triage Automation, with two connected apps. */
async function setup() {
  const { org, user, ctx } = await seedOwnerContext({
    orgName: "Synthetic task review",
  });
  const sql = getTestDb();
  // Generated slugs can carry characters a deployed workspace slug cannot.
  const orgSlug = "synthetic-task-review";
  await sql`UPDATE organization SET slug = ${orgSlug} WHERE id = ${org.id}`;
  const sdk = buildClientSDK(ctx, TEST_ENV);
  await ensureMemberEntityType(org.id);
  const declared = (key: string) =>
    teamConfig.entities!.find((type) => type.key === key)!;
  const [member] = await sql`SELECT event_kinds FROM entity_types
    WHERE organization_id = ${org.id} AND slug = '$member'`;
  await sdk.entitySchema.updateType({
    slug: "$member",
    event_kinds: {
      ...(member.event_kinds as Record<string, unknown>),
      ...declared("$member").eventKinds,
    },
  });
  await sdk.entitySchema.createType({
    slug: "task",
    name: "Task",
    metadata_schema: {
      type: "object",
      properties: declared("task").properties,
      "x-lobu-stamps": TASK_REVIEW_STAMPS,
    },
  });
  for (const slug of ["blocks", "related-to"]) {
    await sdk.entitySchema.createRelType({ slug, name: slug });
    await sdk.entitySchema.addRule({
      slug,
      source_entity_type_slug: "task",
      target_entity_type_slug: "task",
    });
  }
  const created = await sdk.automations.create({
    slug: "synthetic-triage",
    prompt: issueTriage.prompt,
    triggers: issueTriage.triggers,
    sources: Object.entries(issueTriage.sources!).map(([name, source]) => ({
      name,
      ...(typeof source === "string" ? { query: source } : source),
    })),
    reaction_script: reactionSource,
  });
  const automationId = Number(created.automation_id);

  const scope = "mcp:read mcp:write mcp:admin";
  const signIn = async (name: string) => {
    const app = await createTestOAuthClient({ client_name: name });
    const access = await createTestAccessToken(user.id, org.id, app.client_id, { scope });
    return { token: access.token, clientId: app.client_id };
  };
  const connect = async (
    name: string,
    access: Promise<{ token: string; clientId?: string }> = signIn(name)
  ) => {
    const { token, clientId } = await access;
    const call = async <T>(method: string, input: unknown): Promise<T> => {
      const result = await mcpToolsCall(
        "run_sdk",
        {
          title: "Review the synthetic tasks",
          script: `export default async (_ctx, client) => client.automations.${method}(${JSON.stringify(input)});`,
        },
        { token, orgSlug }
      );
      expect(result.success, JSON.stringify(result)).toBe(true);
      return result.return_value as T;
    };
    return {
      clientId,
      async edit(entity_id: number, metadata: Record<string, unknown>) {
        const result = await mcpToolsCall(
          "run_sdk",
          {
            title: "Edit the synthetic helper",
            script: `export default async (_ctx, client) => client.entities.update(${JSON.stringify({ entity_id, metadata })});`,
          },
          { token, orgSlug }
        );
        expect(result.success, JSON.stringify(result)).toBe(true);
        expect(result.return_value).not.toMatchObject({ approval_queued: true });
      },
      async choose(entity_id: number, home_choice: string) {
        const result = await mcpToolsCall(
          "invoke_view_action",
          {
            view: "action-list",
            action: "decideWork",
            value: { entity_id, set: { home_choice } },
            interaction_id: `app-${crypto.randomUUID()}`,
          },
          { token, orgSlug }
        );
        expect(result).toMatchObject({
          applied: { entity_id, fields: { home_choice } },
        });
      },
      /** The same choice sent to the route Lobu Web uses. */
      async chooseOverRest(entity_id: number, home_choice: string) {
        const result = await post(
          `/api/${orgSlug}/views/action-list/actions/decideWork`,
          {
            body: {
              value: { entity_id, set: { home_choice } },
              interaction_id: `app-${crypto.randomUUID()}`,
            },
            token,
          }
        );
        const body = await result.json();
        expect(result.status, JSON.stringify(body)).toBe(200);
        expect(body).toMatchObject({
          applied: { entity_id, fields: { home_choice } },
        });
      },
      /** Read the due window, judge it, and let the reaction finish the run. */
      async run(
        judge: (
          window: Claimed
        ) => Record<string, unknown> | Promise<Record<string, unknown>>,
        /** The app this one says it is when it completes the run. */
        claimedClientId?: string
      ) {
        await sql`UPDATE automations SET next_run_at = now() - interval '1 minute' WHERE id = ${automationId}`;
        const claimed = await call<AutomationClaimNextWindowResult>(
          "claimNextWindow",
          { automation_id: String(automationId) }
        );
        if (claimed.status !== "claimed") return claimed;
        await call("completeWindow", {
          automation_id: String(automationId),
          run_id: claimed.run_id,
          window_token: claimed.context.window_token,
          extracted_data: { reports: [], ...(await judge(claimed)) },
          note: "Read the whole window; it held nothing to report.",
          ...(claimedClientId ? { client_id: claimedClientId } : {}),
        });
        const [reaction] = await sql`SELECT id FROM runs
          WHERE parent_run_id = ${claimed.run_id} AND action_key = 'automation-reaction'`;
        expect(
          await runAutomationReactionTask(
            {
              organizationId: org.id,
              automationId,
              sourceRunId: claimed.run_id,
            },
            TEST_ENV,
            Number(reaction.id)
          )
        ).toEqual({ status: "success" });
        return claimed;
      },
    };
  };

  /** An app that signs in with a personal access token instead of OAuth. */
  const connectWithToken = (name: string) =>
    connect(name, createTestPAT(user.id, org.id, { name, scope }));

  const createTask = async (name: string, metadata = {}) => {
    const { entity } = await sdk.entities.create({
      entity_type: "task",
      name,
      metadata: {
        kind: "bug",
        status: "open",
        priority: "high",
        summary: `${name} fails for every synthetic import since this morning.`,
        next_action: "Find the step that fails.",
        ...metadata,
      },
    });
    // Edited before the window that ranks it closes.
    await sql`UPDATE entities SET updated_at = now() - interval '1 minute' WHERE id = ${entity!.id}`;
    return Number(entity!.id);
  };
  const task = async (id: number) => {
    const [row] =
      await sql`SELECT metadata, updated_at FROM entities WHERE id = ${id}`;
    return row as { metadata: Record<string, any>; updated_at: Date };
  };
  const rankings = async () =>
    (await sql`SELECT metadata FROM events
      WHERE organization_id = ${org.id} AND semantic_type = 'task.priority_review' ORDER BY id`) as unknown as Array<{
      metadata: { picks: Array<{ task_id: number }>; review_automation: number };
    }>;
  const helpers = async (parent: number) =>
    (
      await sql`SELECT id FROM entities WHERE parent_id = ${parent} ORDER BY id`
    ).map((row) => Number(row.id));
  /** Edits made to a record, each with the fields it changed. */
  const edits = async (id: number) =>
    (
      await sql`SELECT metadata FROM events WHERE organization_id = ${org.id}
        AND semantic_type = 'change' AND ${id} = ANY(entity_ids)
        AND metadata->>'_lobu_event_type' = 'entity.updated' ORDER BY id`
    ).map((row) =>
      (
        row.metadata as { changes: Array<{ field: string }> }
      ).changes.map((change) => change.field)
    );
  /** Make a run due by touching a task that has no helper. */
  const nudge = () => createTask(`Import ${crypto.randomUUID()}`);
  /** A click on Home, signed in directly or with a session exchanged for a token. */
  const choose = async (
    entity_id: number,
    home_choice: string,
    signIn: "direct" | "token" = "direct"
  ) => {
    await sdk.views.set({ source_code: viewSource });
    const session = await createTestSession(user.id);
    if (signIn === "token")
      await sql`UPDATE "session" SET "userAgent" = ${tokenDerivedSessionUserAgent()} WHERE id = ${session.sessionId}`;
    const result = await post(
      `/api/${orgSlug}/views/action-list/actions/decideWork`,
      {
        body: {
          value: { entity_id, set: { home_choice } },
          interaction_id: `web-${crypto.randomUUID()}`,
        },
        cookie: session.cookieHeader,
      }
    );
    const body = await result.json();
    expect(result.status, JSON.stringify(body)).toBe(200);
    expect(body).toMatchObject({
      applied: { entity_id, fields: { home_choice } },
    });
  };
  return {
    sql,
    sdk,
    automationId,
    connect,
    connectWithToken,
    createTask,
    task,
    rankings,
    helpers,
    edits,
    nudge,
    choose,
  };
}

const rank = (ids: number[], extra: Record<string, unknown> = {}) => ({
  home_review: {
    picks: ids.map((task_id) => ({
      task_id,
      why: "Imports are failing now.",
      step: "Find the step that fails.",
    })),
    coverage: "All open tasks.",
    ...extra,
  },
});
const helperFor = (task_id: number) => ({
  subtasks: [
    {
      task_id,
      kind: "analysis",
      title: "Compare the failed imports",
      body: DRAFT,
    },
  ],
});
const queued = (window: Claimed) =>
  (window.context.sources?.home_queue ?? []) as unknown as QueueRow[];

/** Answer every draft waiting for a check or a rewrite. */
const respond = (action: string, text: string) => (window: Claimed) => ({
  home_steps: queued(window).map(({ job, checkpoint }) => ({
    job,
    checkpoint,
    action,
    text,
  })),
});

/** A draft by Alpha, waiting for its check. */
async function withDraft() {
  const f = await setup();
  const alpha = await f.connect("Synthetic Alpha");
  const beta = await f.connect("Synthetic Beta");
  const parent = await f.createTask("Import one");
  await alpha.run(() => rank([parent], helperFor(parent)));
  const [job] = await f.helpers(parent);
  await f.nudge();
  const state = async () => {
    const { status, home_cycle } = (await f.task(job!)).metadata;
    return { status, ...home_cycle };
  };
  return { ...f, alpha, beta, parent, job: job!, state };
}

describe("lobu-team task review", () => {
  it("installs the High-value tasks page", async () => {
    const f = await setup();
    await f.sdk.views.set({ source_code: viewSource });
    const saved = await f.sdk.views.get({ key: "action-list" });
    expect(saved).toMatchObject({ source_code: viewSource });
  });

  it("checks helper parents outside the 500 most recently edited tasks", async () => {
    const f = await withDraft();
    await f.sql`INSERT INTO entities (organization_id, entity_type_id, name, slug, metadata, created_by)
      SELECT organization_id, entity_type_id, 'Recent task ' || n, 'recent-task-' || n, metadata, created_by
      FROM entities CROSS JOIN generate_series(1, 500) n WHERE id = ${f.parent}`;

    // Render the real component with query results supplied by the real SDK.
    // Appending exports keeps this test seam out of the deployed view module.
    const compiled = await transform(
      `${viewSource}\nexport { WorkItem, taskNetwork, scheduleRead };`,
      { loader: "tsx", format: "cjs" }
    );
    const require = createRequire(import.meta.url);
    const queries: Array<{ text: string }> = [];
    let read: Record<string, unknown> = { data: null, loading: true };
    const module = { exports: {} as Record<string, any> };
    new Function("require", "module", "exports", compiled.code)(
      (name: string) => name === "@lobu/views"
        ? {
            ...require(name),
            useQuery: (input: { text: string }) => { queries.push(input); return read; },
          }
        : require(name),
      module,
      module.exports
    );
    const { WorkItem, taskNetwork, scheduleRead } = module.exports;
    const recent = await f.sdk.query(scheduleRead.text);
    const edits = new Map(recent.map((row) => [Number(row.task_id), row.edited_at]));
    expect(edits.has(f.parent)).toBe(false);
    const parent = { id: f.parent, metadata: (await f.task(f.parent)).metadata };
    const base = (await f.task(f.job)).metadata;
    const job = {
      id: f.job,
      parent_id: f.parent,
      name: "Synthetic helper",
      metadata: {
        ...base,
        status: "blocked",
        home_cycle: { ...base.home_cycle, phase: "decision" },
      },
    };
    const directory = {
      apps: [],
      edits,
      ready: true,
      links: new Map(),
      net: taskNetwork([parent, job], []),
    };
    const render = () => renderToStaticMarkup(createElement(WorkItem, {
      task: job, directory, expanded: true,
    }));
    expect(render()).not.toContain("Accept result");
    const load = async () => {
      const query = queries.at(-1);
      if (query) read = { data: await f.sdk.query(query.text), loading: false };
    };
    await load();
    expect(render()).toContain("Accept result");
    expect(render()).toContain(">Retry</button>");
    job.metadata.home_cycle.phase = "paused";
    expect(render()).toContain(">Retry</button>");

    // A finished draft can be accepted while its task is blocked.
    job.metadata.home_cycle.phase = "decision";
    const parentStatus = parent.metadata.status;
    parent.metadata.status = "blocked";
    expect(render()).toContain("Accept result");
    expect(render()).not.toContain(">Retry</button>");
    parent.metadata.status = parentStatus;

    // A queued choice hides the decision, but running work can still be stopped.
    job.metadata.home_choice = "accept/synthetic-choice";
    expect(render()).not.toContain("Stop work");
    Object.assign(job.metadata, { status: base.status });
    job.metadata.home_cycle.phase = "review";
    expect(render()).toContain("Stop work");
    Object.assign(job.metadata, { status: "blocked", home_choice: undefined });

    job.metadata.home_cycle.phase = "decision";
    for (const state of [
      { data: [], loading: false },
      { data: read.data, error: "Parent read failed" },
      { data: read.data, truncated: true },
      { data: read.data, truncatedColumns: ["updated_at"] },
      { data: read.data, loading: true },
      { data: [{ id: f.parent, updated_at: "invalid" }] },
      { data: [{ id: f.job, updated_at: base.home_cycle.snapshot }] },
    ]) {
      read = state;
      expect(render()).not.toContain("Accept result");
      expect(render()).not.toContain(">Retry</button>");
      expect(render()).toContain("Stop work");
    }
    await f.sql`UPDATE entities SET updated_at = now() WHERE id = ${f.parent}`;
    await load();
    expect(render()).toContain("The parent changed");
    expect(render()).not.toContain("Accept result");
    expect(render()).not.toContain(">Retry</button>");
  });

  it("publishes a ranking of the tasks it was shown, and stays quiet until a task changes", async () => {
    const f = await setup();
    const app = await f.connect("Synthetic Alpha");
    const first = await f.createTask("Import one");
    const second = await f.createTask("Import two", { priority: "medium" });
    const closed = await f.createTask("Import three", { status: "done" });

    let shown: number[] = [];
    await app.run((window) => {
      const chunks = window.context.sources?.home_tasks as unknown as Array<{
        tasks: Array<{ task_id: number }>;
      }>;
      shown = chunks.flatMap((chunk) =>
        chunk.tasks.map((item) => Number(item.task_id))
      );
      // A closed task was never offered, so ranking it is ignored.
      return rank([second, closed, first]);
    });
    expect(shown.sort()).toEqual([first, second].sort());
    const [ranking] = await f.rankings();
    expect(ranking!.metadata.picks.map((pick) => pick.task_id)).toEqual([
      second,
      first,
    ]);
    // The page reads the Automation's schedule from here.
    expect(Number(ranking!.metadata.review_automation)).toBe(f.automationId);

    expect(await app.run(() => rank([first]))).toMatchObject({
      status: "completed",
      skipped_unchanged: true,
    });

    // Edited while the assistant was judging it: the last ranking stands.
    await f.createTask("Import four");
    await app.run(async () => {
      await f.sdk.entities.update({
        entity_id: first,
        metadata: { next_action: "Test the page limit." },
      });
      return rank([first, second]);
    });
    expect(await f.rankings()).toHaveLength(1);
  });

  it("finishes a helper subtask only when a different app checked it", async () => {
    const f = await setup();
    const writer = await f.connect("Synthetic Alpha");
    const sameApp = await f.connect("Synthetic Alpha on another laptop");
    const checker = await f.connect("Synthetic Beta");
    const parent = await f.createTask("Import one");
    const before = await f.task(parent);

    await writer.run(() => rank([parent], helperFor(parent)));
    const [job] = await f.helpers(parent);
    expect((await f.task(job!)).metadata).toMatchObject({
      status: "in_progress",
      home_cycle: { phase: "review", draft: DRAFT, writer_name: "Synthetic Alpha" },
    });

    const pass = (window: Claimed) => {
      const [row] = queued(window);
      expect(row).toMatchObject({ job, draft: DRAFT });
      return {
        home_steps: [
          {
            job,
            checkpoint: row!.checkpoint,
            action: "pass",
            text: REVIEW_NOTE,
          },
        ],
      };
    };
    await sameApp.run(pass);
    expect((await f.task(job!)).metadata.home_cycle.phase).toBe("review");

    // Nor can the writer pass its own draft by saying it is another known app.
    await f.nudge();
    await checker.run(() => ({}));
    await f.nudge();
    await writer.run(pass, checker.clientId);
    expect((await f.task(job!)).metadata.home_cycle.phase).toBe("review");

    // Its own check changed nothing, so only a later look makes a run due.
    await f.createTask("Import two");
    await checker.run(pass);
    expect((await f.task(job!)).metadata).toMatchObject({
      status: "done",
      home_cycle: {
        phase: "done",
        reviewer_name: "Synthetic Beta",
        note: REVIEW_NOTE,
      },
    });
    // The result never touches the task it was made for.
    expect(await f.task(parent)).toEqual(before);
  });

  it("stops a helper subtask when a person says so or the task moved on", async () => {
    const f = await setup();
    const app = await f.connect("Synthetic Alpha");
    const kept = await f.createTask("Import one");
    const moved = await f.createTask("Import two");
    await app.run(() =>
      rank([kept, moved], {
        subtasks: [
          ...helperFor(kept).subtasks,
          {
            task_id: moved,
            kind: "research",
            title: "List the affected imports",
            body: `${DRAFT} The list covers this morning only.`,
          },
        ],
      })
    );
    const [stopped] = await f.helpers(kept);
    const [obsolete] = await f.helpers(moved);
    expect([stopped, obsolete]).toEqual([expect.any(Number), expect.any(Number)]);

    await f.choose(stopped!, "stop/synthetic-choice");
    await f.sdk.entities.update({
      entity_id: moved,
      metadata: { status: "done" },
    });
    await app.run(() => ({}));
    expect((await f.task(stopped!)).metadata).toMatchObject({
      status: "deferred",
      home_cycle: { phase: "stopped", reason: "Stopped from Home." },
    });
    expect((await f.task(obsolete!)).metadata).toMatchObject({
      status: "deferred",
      home_cycle: { phase: "stopped" },
    });
  });

  it("saves each step of a helper subtask as one edit", async () => {
    const f = await withDraft();
    const before = (await f.edits(f.job)).length;
    await f.beta.run(respond("pass", REVIEW_NOTE));
    expect(await f.state()).toMatchObject({ status: "done", phase: "done" });
    const [edit, ...more] = (await f.edits(f.job)).slice(before);
    expect(edit).toEqual(expect.arrayContaining(["home_cycle", "status", "summary"]));
    expect(more).toEqual([]);
  });

  it("asks a person after two failed checks, and keeps their answer while the task is blocked", async () => {
    const f = await withDraft();
    await f.beta.run(respond("revise", REVIEW_NOTE));
    expect(await f.state()).toMatchObject({ status: "in_progress", phase: "revise" });
    await f.alpha.run(respond("rewrite", `${DRAFT} The second page has 500 rows.`));
    expect(await f.state()).toMatchObject({ phase: "review", round: 2, previous: DRAFT });
    await f.beta.run(respond("revise", `${REVIEW_NOTE} The row count is wrong.`));
    expect(await f.state()).toMatchObject({ status: "blocked", phase: "decision" });

    const blocker = await f.createTask("Blocker");
    await f.sdk.entities.link({
      from_entity_id: blocker,
      to_entity_id: f.parent,
      relationship_type_slug: "blocks",
    });
    // Without a person's click it keeps waiting, even once the blocker clears.
    const waiting = await f.state();
    const acted = "retry/synthetic-app-choice";
    await f.alpha.edit(f.job, { home_choice: acted });
    await f.beta.run(() => ({}));
    expect(await f.state()).toEqual({ ...waiting, acted });
    await f.sdk.entities.update({ entity_id: blocker, metadata: { status: "done" } });
    await f.beta.run(() => ({}));
    expect(await f.state()).toEqual({ ...waiting, acted });
    await f.sdk.entities.update({ entity_id: blocker, metadata: { status: "open" } });

    await f.choose(f.job, "accept/synthetic-choice");
    await f.beta.run(() => ({}));
    expect(await f.state()).toMatchObject({ status: "done", phase: "done" });
  });

  it.each([
    ["accept", "OAuth"],
    ["stop", "OAuth"],
    ["retry", "OAuth"],
    ["accept", "PAT"],
    ["stop", "PAT"],
    ["retry", "PAT"],
  ])(
    "ignores an app's %s choice through %s without a person's click",
    async (action, login) => {
      const f = await withDraft();
      await f.beta.run(respond("decision", REVIEW_NOTE));
      const before = await f.state();
      expect(before).toMatchObject({ status: "blocked", phase: "decision" });
      const app = login === "OAuth"
        ? f.alpha
        : await f.connectWithToken("Synthetic token app");
      const choice = `${action}/synthetic-app-choice`;

      await app.edit(f.job, { home_choice: choice });
      expect((await f.task(f.job)).metadata.home_choice).toBe(choice);
      await app.run(() => ({}));
      // Handled without effect, so Home offers the buttons again.
      expect(await f.state()).toEqual({ ...before, acted: choice });

      await f.sdk.views.set({ source_code: viewSource });
      for (const route of ["choose", "chooseOverRest"] as const) {
        const clicked = `${choice}-${route}`;
        await app[route](f.job, clicked);
        await f.nudge();
        await app.run(() => ({}));
        expect(await f.state()).toEqual({ ...before, acted: clicked });
      }

      const exchanged = `${choice}-exchanged`;
      await f.choose(f.job, exchanged, "token");
      await app.run(() => ({}));
      expect(await f.state()).toEqual({ ...before, acted: exchanged });

      await f.choose(f.job, "accept/synthetic-person-choice");
      await app.run(() => ({}));
      expect(await f.state()).toMatchObject({ status: "done", phase: "done" });
    }
  );

  it("does not transfer a web receipt to another helper or a different choice", async () => {
    const f = await withDraft();
    await f.beta.run(respond("decision", REVIEW_NOTE));
    const before = await f.state();
    const other = await f.createTask("Another piece of work");
    await f.choose(other, "accept/synthetic-choice");
    await f.alpha.edit(f.job, { home_choice: "accept/synthetic-choice" });
    await f.alpha.run(() => ({}));
    expect(await f.state()).toEqual({ ...before, acted: "accept/synthetic-choice" });

    await f.choose(f.job, "retry/synthetic-choice");
    await f.alpha.edit(f.job, { home_choice: "accept/synthetic-swap" });
    await f.alpha.run(() => ({}));
    expect(await f.state()).toEqual({ ...before, acted: "accept/synthetic-swap" });
  });

  it("resumes only from a current web receipt and applies it once", async () => {
    const f = await withDraft();
    // A choice made for an earlier checkpoint cannot decide a later draft.
    await f.choose(f.job, "retry/synthetic-old-choice");
    await f.beta.run(respond("decision", REVIEW_NOTE));
    const before = await f.state();
    expect(before).toMatchObject({
      phase: "decision",
      acted: "retry/synthetic-old-choice",
    });
    await f.nudge();
    await f.alpha.run(() => ({}));
    expect(await f.state()).toEqual(before);

    await f.choose(f.job, "retry/synthetic-new-choice");
    await f.alpha.run(() => ({}));
    expect(await f.state()).toMatchObject({
      status: "in_progress",
      phase: "revise",
      acted: "retry/synthetic-new-choice",
    });
    await f.alpha.run(respond("rewrite", `${DRAFT} The second page has 500 rows.`));
    await f.beta.run(respond("decision", REVIEW_NOTE));
    const later = await f.state();
    expect(later.phase).toBe("decision");
    await f.nudge();
    await f.alpha.run(() => ({}));
    expect(await f.state()).toEqual(later);

    for (const replay of ["old", "new"]) {
      const acted = `retry/synthetic-${replay}-choice`;
      await f.alpha.edit(f.job, { home_choice: acted });
      await f.alpha.run(() => ({}));
      expect(await f.state()).toEqual({ ...later, acted });
    }
  });

  it("pauses a helper subtask while its task is blocked, then resumes it", async () => {
    const f = await withDraft();
    const blocker = await f.createTask("Blocker");
    await f.sdk.entities.link({
      from_entity_id: blocker,
      to_entity_id: f.parent,
      relationship_type_slug: "blocks",
    });
    await f.beta.run(() => ({}));
    expect(await f.state()).toMatchObject({ status: "blocked", phase: "paused" });
    await f.sdk.entities.update({ entity_id: blocker, metadata: { status: "done" } });
    await f.beta.run(() => ({}));
    expect(await f.state()).toMatchObject({ status: "in_progress", phase: "review" });
  });

  it("keeps the draft and checkpoint until another app can check it", async () => {
    const f = await withDraft();
    await f.sql`UPDATE entities SET metadata = metadata || jsonb_build_object('home_cycle_at', (now() - interval '46 minutes')::text)
      WHERE id = ${f.job}`;
    const before = await f.task(f.job);
    await f.alpha.run(respond("pass", REVIEW_NOTE));
    expect(await f.task(f.job)).toEqual(before);
    await f.nudge();
    await f.beta.run(respond("revise", REVIEW_NOTE));
    await f.sql`UPDATE entities SET metadata = metadata || jsonb_build_object('home_cycle_at', (now() - interval '46 minutes')::text)
      WHERE id = ${f.job}`;
    const revision = await f.task(f.job);
    await f.nudge();
    await f.beta.run(() => ({}));
    expect(await f.task(f.job)).toEqual(revision);
    await f.nudge();
    await f.alpha.run(respond("rewrite", DRAFT + " Confirm the row count."));
    await f.beta.run(respond("pass", REVIEW_NOTE));
    expect(await f.state()).toMatchObject({ phase: "done", previous: DRAFT });
  });

  it("releases capacity when only the writer is available and protects deferred drafts", async () => {
    const f = await withDraft();
    await f.sql`UPDATE entities SET metadata = metadata || jsonb_build_object('home_cycle_at', (now() - interval '136 minutes')::text)
      WHERE id = ${f.job}`;
    await f.nudge();
    await f.alpha.run(() => ({}));
    expect(await f.state()).toMatchObject({ phase: "paused", retries: 0, draft: DRAFT, status: "blocked" });
    await f.sql`UPDATE entities SET created_at = now() - interval '2 days', metadata = metadata || '{"status":"deferred"}'::jsonb
      WHERE id = ${f.job}`;
    await f.nudge();
    await f.alpha.run((window) => {
      const chunks = window.context.sources?.home_tasks as unknown as Array<{
        tasks: Array<{ task_id: number; can_prepare: boolean }>;
      }>;
      expect(chunks.flatMap((chunk) => chunk.tasks)
        .find((row) => Number(row.task_id) === f.parent)?.can_prepare).toBe(false);
      return {};
    });
  });

  it("pauses after two missed independent reviews without making a duplicate draft", async () => {
    const f = await withDraft();
    const phases: unknown[] = [];
    for (let look = 0; look < 3; look++) {
      await f.sql`UPDATE entities SET metadata = metadata || jsonb_build_object('home_cycle_at', (now() - interval '46 minutes')::text)
        WHERE id = ${f.job}`;
      await f.nudge();
      await f.beta.run(() => ({}));
      const { phase, retries } = await f.state();
      phases.push([phase, retries]);
    }
    expect(phases).toEqual([
      ["review", 1],
      ["review", 2],
      ["paused", 2],
    ]);
    await f.sql`UPDATE entities SET created_at = now() - interval '2 days' WHERE id = ${f.job}`;
    await f.nudge();
    await f.alpha.run((window) => {
      const chunks = window.context.sources?.home_tasks as unknown as Array<{
        tasks: Array<{ task_id: number; can_prepare: boolean }>;
      }>;
      const parent = chunks.flatMap((chunk) => chunk.tasks)
        .find((row) => Number(row.task_id) === f.parent);
      expect(parent?.can_prepare).toBe(false);
      return rank([f.parent], helperFor(f.parent));
    });
    expect(await f.helpers(f.parent)).toEqual([f.job]);
    await f.choose(f.job, "retry/resume-draft");
    await f.alpha.run(() => ({}));
    await f.beta.run(respond("pass", REVIEW_NOTE));
    expect(await f.state()).toMatchObject({ phase: "done", draft: DRAFT });
  });

  it("starts helpers only for tasks in the published ranking", async () => {
    const f = await setup();
    const app = await f.connect("Synthetic Alpha");
    const kept = await f.createTask("Import one");
    const dropped = await f.createTask("Import two");
    await app.run(() => {
      const review = rank([kept, dropped], helperFor(dropped));
      // Blank once trimmed, so the ranking leaves this task out.
      review.home_review.picks[1]!.why = " ".repeat(8);
      return review;
    });
    const [ranking] = await f.rankings();
    expect(ranking!.metadata.picks.map((pick) => pick.task_id)).toEqual([kept]);
    expect(await f.helpers(dropped)).toEqual([]);
  });

  it("runs at most three helper subtasks at once", async () => {
    const f = await setup();
    const app = await f.connect("Synthetic Alpha");
    const parents: number[] = [];
    for (const name of ["one", "two", "three", "four"])
      parents.push(await f.createTask(`Import ${name}`));
    const suggest = (ids: number[]) =>
      rank(ids, {
        subtasks: ids.map((task_id, index) => ({
          task_id,
          kind: "analysis",
          title: `Compare failed import set ${task_id}`,
          body: `${DRAFT} This is set number ${index} of ${task_id}.`,
        })),
      });
    await app.run(() => suggest(parents.slice(0, 2)));
    await f.nudge();
    await app.run(() => suggest(parents.slice(2)));
    const counts = await Promise.all(
      parents.map(async (id) => (await f.helpers(id)).length)
    );
    expect(counts).toEqual([1, 1, 1, 0]);
  });

  it("does not guess which app a token belongs to", async () => {
    const f = await setup();
    const laptop = await f.connectWithToken("Synthetic Alpha on laptop");
    const parent = await f.createTask("Import one");
    await laptop.run(() => rank([parent], helperFor(parent)));
    const [job] = await f.helpers(parent);
    expect((await f.task(job!)).metadata.home_cycle.writer_name).toBe(
      "Synthetic Alpha on laptop"
    );
    await f.nudge();
    const desktop = await f.connectWithToken("Synthetic Alpha on desktop");
    await desktop.run(respond("pass", REVIEW_NOTE));
    expect((await f.task(job!)).metadata.home_cycle.phase).toBe("review");
    // Two tokens are at work now, so new work has no known writer.
    const second = await f.createTask("Import two");
    await laptop.run(() => rank([second], helperFor(second)));
    expect(await f.helpers(second)).toEqual([]);
  });
});
