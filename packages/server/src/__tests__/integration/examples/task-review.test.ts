import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { AutomationClaimNextWindowResult } from "@lobu/core/contracts/tools/manage-automations";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import teamConfig, {
  issueTriage,
} from "../../../../../../examples/lobu-team/lobu.config";
import { TASK_REVIEW_STAMPS } from "../../../../../../examples/lobu-team/task-review.schema";
import { mergeSourceImports } from "../../../../../cli/src/commands/_lib/source-bundler";
import { runAutomationReactionTask } from "../../../automations/reaction-task";
import type { Env } from "../../../index";
import { buildClientSDK } from "../../../sandbox/client-sdk";
import { ensureMemberEntityType } from "../../../utils/member-entity-type";
import { initWorkspaceProvider } from "../../../workspace";
import { cleanupTestDatabase, getTestDb } from "../../setup/test-db";
import {
  createTestAccessToken,
  createTestOAuthClient,
  seedOwnerContext,
} from "../../setup/test-fixtures";
import { mcpToolsCall } from "../../setup/test-helpers";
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

  const connect = async (name: string) => {
    const app = await createTestOAuthClient({ client_name: name });
    const { token } = await createTestAccessToken(
      user.id,
      org.id,
      app.client_id,
      { scope: "mcp:read mcp:write mcp:admin" }
    );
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
      /** Read the due window, judge it, and let the reaction finish the run. */
      async run(
        judge: (
          window: Claimed
        ) => Record<string, unknown> | Promise<Record<string, unknown>>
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
  return { sql, sdk, automationId, connect, createTask, task, rankings, helpers };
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

describe("lobu-team task review", () => {
  it("installs the High-value tasks page", async () => {
    const f = await setup();
    await f.sdk.views.set({ source_code: viewSource });
    const saved = await f.sdk.views.get({ key: "action-list" });
    expect(saved).toMatchObject({ source_code: viewSource });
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

    await f.sdk.entities.update({
      entity_id: stopped!,
      metadata: { home_choice: "stop/synthetic-choice" },
    });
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
});
