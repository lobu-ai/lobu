import { readFile } from "node:fs/promises";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactionClient, ReactionContext } from "@lobu/connector-sdk";
import type { AutomationClaimNextWindowResult } from "@lobu/core/contracts/tools/manage-automations";
import type { Env } from "../../../index";
import {
  evaluateEntityFieldUpdates,
  upsertEntityApprovalPolicy,
} from "../../../authz/entity-policy";
import { executeReaction } from "../../../automations/reaction-executor";
import { createAutomationRun } from "../../../runs/queue-service";
import { buildClientSDK } from "../../../sandbox/client-sdk";
import { executeTool, type AuthContext } from "../../../tools/execute";
import { ensureMemberEntityType } from "../../../utils/member-entity-type";
import { initWorkspaceProvider } from "../../../workspace";
import { cleanupTestDatabase, getTestDb } from "../../setup/test-db";
import {
  addUserToOrganization,
  createTestAgent,
  createTestOAuthClient,
  createTestOrganization,
  createTestSession,
  createTestUser,
} from "../../setup/test-fixtures";
import { post } from "../../setup/test-helpers";
import { useViewValidator } from "../../setup/view-validator";
import teamConfig, {
  taskWorkQueue,
  taskWorkReconciler,
} from "../../../../../../examples/lobu-team/lobu.config";
import reconcileTaskWork, {
  NEEDS_DECISION_WINDOW_MS,
  type TaskWorkDecision,
  type TaskWorkState,
} from "../../../../../../examples/lobu-team/work-reconciler.reaction";

const TEST_ENV: Env = {
  ENVIRONMENT: "test",
  DATABASE_URL: process.env.DATABASE_URL,
  JWT_SECRET: "synthetic-task-work-jwt-secret",
  BETTER_AUTH_SECRET: "synthetic-task-work-auth-secret",
  MAX_CONSECUTIVE_FAILURES: "3",
  RATE_LIMIT_ENABLED: "false",
} as Env;

useViewValidator(TEST_ENV);

const VALID_WORK_TEXT =
  "Completed end-to-end profiling of the batch ingestion pipeline across three synthetic runs and verified that scoping the event lookup to the bounded batch eliminates the regression without modifying any public contract.";
const VALID_REVIEW_TEXT =
  "Independently verified the proposed query plan and boundary conditions against the acceptance criteria. Confirmed there are no regressions or schema mutations, and all error paths degrade safely.";

let viewSource: string;
let reactionSource: string;

beforeAll(async () => {
  await cleanupTestDatabase();
  await initWorkspaceProvider();
  viewSource = await readFile(
    new URL("../../../../../../examples/lobu-team/views/task-work.tsx", import.meta.url),
    "utf8"
  );
  reactionSource = await readFile(
    new URL(
      "../../../../../../examples/lobu-team/work-reconciler.reaction.ts",
      import.meta.url
    ),
    "utf8"
  );
});

beforeEach(cleanupTestDatabase);

async function setupWorkspace() {
  const org = await createTestOrganization({ name: "Synthetic Task Work" });
  const owner = await createTestUser({ email: "task-work-owner@example.test" });
  await addUserToOrganization(owner.id, org.id, "owner");

  const member = await createTestUser({ email: "task-work-member@example.test" });
  await addUserToOrganization(member.id, org.id, "member");

  await ensureMemberEntityType(org.id);

  const ownerCtx: AuthContext = {
    organizationId: org.id,
    tokenOrganizationId: org.id,
    userId: owner.id,
    memberRole: "owner",
    agentId: null,
    requestedAgentId: null,
    isAuthenticated: true,
    clientId: null,
    scopes: ["mcp:read", "mcp:write", "mcp:admin"],
    tokenType: "session",
    requestUrl: `http://localhost/api/${org.id}`,
    baseUrl: "",
    scopedToOrg: true,
    allowCrossOrg: false,
  };

  const memberCtx: AuthContext = {
    ...ownerCtx,
    userId: member.id,
    memberRole: "member",
    scopes: ["mcp:read", "mcp:write"],
  };

  const taskDecl = teamConfig.entities!.find((e) => e.key === "task")!;
  await executeTool(
    "manage_entity_schema",
    {
      schema_type: "entity_type",
      action: "create",
      slug: "task",
      name: taskDecl.name ?? "Task",
      description: taskDecl.description,
      metadata_schema: {
        type: "object",
        properties: taskDecl.properties,
        ...(taskDecl.required ? { required: taskDecl.required } : {}),
      },
      event_kinds: taskDecl.eventKinds,
    },
    TEST_ENV,
    ownerCtx
  );

  const memberDecl = teamConfig.entities!.find((e) => e.key === "$member")!;
  const sqlInit = getTestDb();
  const [memberRow] = await sqlInit`
    SELECT event_kinds FROM entity_types
    WHERE organization_id = ${org.id} AND slug = '$member'
  `;
  await executeTool(
    "manage_entity_schema",
    {
      schema_type: "entity_type",
      action: "update",
      slug: "$member",
      event_kinds: {
        ...((memberRow?.event_kinds ?? {}) as Record<string, unknown>),
        ...memberDecl.eventKinds,
      },
    },
    TEST_ENV,
    ownerCtx
  );

  // Compile and install the real task-work.tsx view through manage_views.
  await executeTool(
    "manage_views",
    {
      action: "set",
      source_code: viewSource,
    },
    TEST_ENV,
    ownerCtx
  );

  const agent = await createTestAgent({
    organizationId: org.id,
    ownerUserId: owner.id,
  });

  const ownerSdk = buildClientSDK(ownerCtx, TEST_ENV);
  const createdAuto = await ownerSdk.automations.create({
    slug: taskWorkReconciler.slug,
    name: taskWorkReconciler.name,
    managed_agent_id: agent.agentId,
    triggers: taskWorkReconciler.triggers,
    sources: Object.entries(taskWorkReconciler.sources!).map(([name, src]) => ({
      name,
      ...(typeof src === "string" ? { query: src } : src),
    })),
    reaction_script: reactionSource,
  });
  const reconcilerId = Number(createdAuto.automation_id);
  const reconcilerRun = await createAutomationRun({
    organizationId: org.id,
    automationId: reconcilerId,
    agentId: agent.agentId,
    windowStart: "2026-04-01T00:00:00.000Z",
    windowEnd: "2026-04-01T00:05:00.000Z",
    dispatchSource: "scheduled",
  });

  const reconcilerCtx: AuthContext = {
    organizationId: org.id,
    tokenOrganizationId: org.id,
    userId: null,
    memberRole: null,
    agentId: null,
    requestedAgentId: null,
    isAuthenticated: true,
    clientId: null,
    scopes: ["mcp:read", "mcp:write", "mcp:admin"],
    tokenType: "session",
    actingAutomationId: reconcilerId,
    actingRunId: reconcilerRun.runId,
    automationReadPrincipalId: owner.id,
    automationReadMemberRole: { organizationId: org.id, role: "owner" },
    requestUrl: `http://localhost/api/${org.id}`,
    baseUrl: "",
    scopedToOrg: true,
    allowCrossOrg: false,
  };
  const reconcilerSdk = buildClientSDK(reconcilerCtx, TEST_ENV);

  const appCtx = (clientId: string, userId = owner.id): AuthContext => ({
    ...ownerCtx,
    userId,
    clientId,
    appPrincipalId: clientId,
    tokenType: "oauth",
  });

  const patCtx = (userId = owner.id): AuthContext => ({
    ...ownerCtx,
    userId,
    clientId: null,
    tokenType: "pat",
  });

  const createTask = async (
    name: string,
    metadata: Record<string, unknown> = {}
  ) => {
    const res = (await ownerSdk.entities.create({
      entity_type: "task",
      name,
      metadata: {
        kind: "ops",
        status: "open",
        priority: "high",
        summary: `Initial summary for ${name}`,
        acceptance: "Tests green and verified.",
        next_action: "Keep original next action",
        ...metadata,
      },
    })) as { entity: { id: number } };
    return res.entity.id;
  };

  const getTaskMeta = async (taskId: number) => {
    const sql = getTestDb();
    const [row] = await sql`SELECT metadata FROM entities WHERE id = ${taskId}`;
    return row.metadata as {
      status?: string;
      summary?: string;
      next_action?: string;
      work?: TaskWorkState | null;
      work_decision?: TaskWorkDecision | null;
    };
  };

  const sqlScript = getTestDb();
  const [installed] = await sqlScript`
    SELECT reaction_script_compiled FROM automations WHERE id = ${reconcilerId}
  `;

  const reactionContext = (now: Date) => ({
    extracted_data: {},
    entities: [],
    organization_id: org.id,
    organization_slug: org.slug,
    automation: {
      id: reconcilerId,
      slug: taskWorkReconciler.slug,
      name: taskWorkReconciler.name,
      version: 1,
    },
    window: {
      automation_id: reconcilerId,
      run_id: reconcilerRun.runId,
      window_start: now.toISOString(),
      window_end: now.toISOString(),
      content_analyzed: 0,
    },
    sources: { clock: [{ observed_at: now.toISOString() }] },
  });

  // The installed bundle, in the isolate production runs it in.
  const runReconciler = async (now: Date) => {
    const res = await executeReaction({
      compiledScript: installed.reaction_script_compiled as string,
      context: reactionContext(now) as never,
      env: { ...process.env, ...TEST_ENV } as Record<string, string | undefined>,
    });
    if (!res.success) throw new Error(`reconciler failed: ${res.error}`);
    return res.returnValue as Record<string, number>;
  };

  // In-process, only where a test has to fault or count SDK calls.
  const runReconcilerWith = async (now: Date, sdk: typeof reconcilerSdk) =>
    (await reconcileTaskWork(
      reactionContext(now) as unknown as ReactionContext,
      sdk as unknown as ReactionClient
    )) as Record<string, number>;

  return {
    org,
    owner,
    member,
    ownerCtx,
    memberCtx,
    ownerSdk,
    reconcilerId,
    reconcilerCtx,
    reconcilerSdk,
    appCtx,
    patCtx,
    createTask,
    getTaskMeta,
    runReconciler,
    runReconcilerWith,
  };
}

async function saveVersion(
  taskId: number,
  ctx: AuthContext,
  opts: {
    replaces?: number;
    summary?: string;
    changes?: string;
    content?: string;
    evidence?: { kind: string; ref: string }[];
  } = {}
) {
  const res = (await executeTool(
    "save_memory",
    {
      title: opts.summary ?? "Work on the task",
      content: opts.content ?? VALID_WORK_TEXT,
      semantic_type: "work.version",
      entity_ids: [taskId],
      ...(opts.replaces ? { supersedes_event_id: opts.replaces } : {}),
      metadata: {
        kind: "analysis",
        summary: opts.summary ?? "Work summary",
        confidence: "verified",
        evidence_refs: opts.evidence ?? [{ kind: "entity", ref: String(taskId) }],
        ...(opts.changes ? { changes: opts.changes } : {}),
      },
    },
    TEST_ENV,
    ctx
  )) as { id: number };
  return res.id;
}

async function saveReview(
  taskId: number,
  targetEventId: number,
  ctx: AuthContext,
  verdict: "pass" | "revise" | "needs_decision" = "pass",
  summary = "Checked independently"
) {
  const res = (await executeTool(
    "save_memory",
    {
      title: summary,
      content: VALID_REVIEW_TEXT,
      semantic_type: "work.review",
      entity_ids: [taskId],
      metadata: { target_event_id: targetEventId, verdict, summary },
    },
    TEST_ENV,
    ctx
  )) as { id: number };
  return res.id;
}

describe("assistants building on each other's task work (real Postgres e2e)", () => {
  const T0 = new Date("2026-04-01T10:00:00.000Z");
  const after = (ms: number) => new Date(T0.getTime() + ms);
  const clickInWeb = async (
    f: Awaited<ReturnType<typeof setupWorkspace>>,
    taskId: number,
    decision: TaskWorkDecision
  ) => {
    const res = await post(
      `/api/${f.org.slug}/views/task-work/actions/${decision.action}`,
      {
        body: {
          value: { entity_id: taskId, set: { work_decision: decision } },
          interaction_id: `web-${decision.id}`,
        },
        cookie: (await createTestSession(f.owner.id)).cookieHeader,
      }
    );
    expect(res.status).toBe(200);
  };

  /** Two assistants, and one version by the first that the second has passed. */
  const setupReady = async (name: string) => {
    const f = await setupWorkspace();
    const claude = f.appCtx(
      (await createTestOAuthClient({ client_name: "Claude Code" })).client_id
    );
    const codex = f.appCtx(
      (await createTestOAuthClient({ client_name: "Codex CLI" })).client_id
    );
    const taskId = await f.createTask(name);
    const v1 = await saveVersion(taskId, claude);
    await saveReview(taskId, v1, codex);
    await f.runReconciler(T0);
    expect((await f.getTaskMeta(taskId)).work).toMatchObject({
      phase: "ready",
      ready_event_id: v1,
    });
    return { f, claude, codex, taskId, v1 };
  };

  it("lets one assistant replace another's version, checks the newest one, and applies a person's choices", async () => {
    const f = await setupWorkspace();
    const taskId = await f.createTask("Shared task");
    const claude = f.appCtx(
      (await createTestOAuthClient({ client_name: "Claude Code" })).client_id
    );
    const codex = f.appCtx(
      (await createTestOAuthClient({ client_name: "Codex CLI" })).client_id
    );

    const v1 = await saveVersion(taskId, claude, { summary: "First analysis" });
    await f.runReconciler(T0);
    expect((await f.getTaskMeta(taskId)).work).toMatchObject({
      phase: "working",
      // Stored as written: the next compare-and-swap expects this exact value.
      steer: null,
      versions: [{ id: v1, number: 1, contributors: ["Claude Code"] }],
    });

    // Codex improves it. A second improvement of the same version is told to
    // build on the newer one instead of silently forking the work.
    await saveReview(taskId, v1, codex);
    const v2 = await saveVersion(taskId, codex, {
      replaces: v1,
      summary: "Analysis with the missing case",
      changes: "Added the empty-queue case",
    });
    await expect(saveVersion(taskId, claude, { replaces: v1 })).rejects.toThrow(
      `already superseded by event ${v2}`
    );
    await f.runReconciler(after(60_000));
    expect((await f.getTaskMeta(taskId)).work).toMatchObject({
      phase: "working",
      versions: [
        {
          id: v2,
          number: 2,
          author: "Codex CLI",
          contributors: ["Claude Code", "Codex CLI"],
          pass: 0,
        },
      ],
    });

    await saveReview(taskId, v2, claude);
    await f.runReconciler(after(120_000));
    expect((await f.getTaskMeta(taskId)).work).toMatchObject({
      phase: "ready",
      ready_event_id: v2,
      versions: [{ id: v2, reviewers: ["Claude Code"] }],
    });

    // The person sends it back; only a version made after that counts.
    await clickInWeb(f, taskId, {
      id: "dec-revise",
      action: "revise",
      note: "Cover the retry path too",
    });
    await f.runReconciler(after(180_000));
    expect((await f.getTaskMeta(taskId)).work).toMatchObject({
      phase: "working",
      steer: "Cover the retry path too",
      ready_event_id: null,
    });
    const v3 = await saveVersion(taskId, claude, {
      replaces: v2,
      summary: "Analysis with retries",
    });
    await saveReview(taskId, v3, codex);
    await f.runReconciler(after(240_000));
    expect((await f.getTaskMeta(taskId)).work).toMatchObject({
      phase: "ready",
      ready_event_id: v3,
      versions: [{ number: 3 }],
    });

    await clickInWeb(f, taskId, {
      id: "dec-accept",
      action: "accept",
      target_event_id: v3,
      note: "Ship it",
    });
    await f.runReconciler(after(300_000));
    let meta = await f.getTaskMeta(taskId);
    expect(meta.work).toMatchObject({
      phase: "accepted",
      accepted_event_id: v3,
      accepted_summary: "Analysis with retries — Ship it",
      acted_decision_id: "dec-accept",
    });
    expect(meta.summary).toBe("Initial summary for Shared task");
    expect(meta.next_action).toBe("Keep original next action");

    await clickInWeb(f, taskId, { id: "dec-stop", action: "stop" });
    await f.runReconciler(after(360_000));
    meta = await f.getTaskMeta(taskId);
    expect(meta.work).toMatchObject({
      phase: "stopped",
      acted_decision_id: "dec-stop",
    });
  }, 60_000);

  it("hands each assistant its turn from the shared list, and a wrong first draft gets corrected and checked again", async () => {
    const f = await setupWorkspace();
    const muse = f.appCtx(
      (await createTestOAuthClient({ client_name: "Muse" })).client_id
    );
    const claude = f.appCtx(
      (await createTestOAuthClient({ client_name: "Claude Code (lobu)" })).client_id
    );
    const queue = await f.ownerSdk.automations.create({
      slug: taskWorkQueue.slug,
      name: taskWorkQueue.name,
      prompt: taskWorkQueue.prompt,
      triggers: taskWorkQueue.triggers,
      sources: Object.entries(taskWorkQueue.sources!).map(([name, src]) => ({
        name,
        ...(typeof src === "string" ? { query: src } : src),
      })),
    });
    const automation_id = String(queue.automation_id);
    type Row = { id: number; versions?: { id: number; author: string }[] };
    /** One scheduled visit: start a run, do what the list asks, finish it. */
    const visit = async (
      ctx: AuthContext,
      work: (list: { to_check: Row[]; to_start: Row[] }) => Promise<void>
    ) => {
      const sdk = buildClientSDK(ctx, TEST_ENV);
      await sdk.automations.trigger({ automation_id });
      const claim = (await sdk.automations.claimNextWindow({
        automation_id,
      })) as AutomationClaimNextWindowResult;
      if (claim.status !== "claimed") throw new Error("Expected a claimed run");
      await work(claim.context.sources as never);
      await sdk.automations.completeWindow({
        automation_id,
        run_id: claim.run_id,
        window_token: claim.context.window_token,
        extracted_data: {},
        note: "Checked the listed tasks and saved what they needed.",
      });
    };
    const ids = (rows: Row[]) => rows.map((row) => Number(row.id));

    const medium = await f.createTask("Count the July failures", { priority: "medium" });
    const high = await f.createTask("Explain the slow import");
    await f.createTask("Someday idea", { priority: "low" });
    await f.createTask("Finished task", { status: "done" });

    let v1 = 0;
    await visit(muse, async (list) => {
      expect(ids(list.to_check)).toEqual([]);
      expect(ids(list.to_start)).toEqual([high, medium]);
      await expect(saveVersion(medium, muse, { evidence: [] })).rejects.toThrow(
        /evidence_refs/
      );
      v1 = await saveVersion(medium, muse, { summary: "There were 12 failures" });
    });
    await f.runReconciler(T0);

    let v2 = 0;
    await visit(claude, async (list) => {
      expect(ids(list.to_start)).toEqual([high]);
      expect(list.to_check).toMatchObject([
        { versions: [{ id: v1, author: "Muse" }] },
      ]);
      v2 = await saveVersion(medium, claude, {
        replaces: v1,
        summary: "There were 21 failures",
        changes: "The cited log says 21, not 12",
      });
    });
    await f.runReconciler(after(60_000));
    expect((await f.getTaskMeta(medium)).work).toMatchObject({
      phase: "working",
      versions: [{ id: v2, pass: 0 }],
    });

    await visit(muse, async (list) => {
      expect(list.to_check).toMatchObject([
        { versions: [{ id: v2, author: "Claude Code (lobu)" }] },
      ]);
      await saveReview(medium, v2, muse);
    });
    expect(await f.runReconciler(after(120_000))).toMatchObject({ notified: 1 });
    expect((await f.getTaskMeta(medium)).work).toMatchObject({
      phase: "ready",
      ready_event_id: v2,
    });
    await visit(claude, async (list) => expect(ids(list.to_check)).toEqual([]));

    // Enough is waiting for a person: no new work until some of it is decided.
    for (let i = 0; i < 4; i++) {
      await saveVersion(await f.createTask(`Waiting task ${i}`), muse);
    }
    await f.runReconciler(after(180_000));
    await visit(muse, async (list) => {
      expect(ids(list.to_check)).toHaveLength(4);
      expect(ids(list.to_start)).toEqual([]);
    });
  }, 60_000);

  it("reopens ready work when someone improves it, and still honors a person who accepted the version they read", async () => {
    const { f, codex, claude, taskId, v1 } = await setupReady("Reopened task");
    const v2 = await saveVersion(taskId, codex, { replaces: v1 });
    await f.runReconciler(after(60_000));
    expect((await f.getTaskMeta(taskId)).work).toMatchObject({
      phase: "working",
      versions: [{ id: v2 }],
    });

    await clickInWeb(f, taskId, {
      id: "dec-accept",
      action: "accept",
      target_event_id: v1,
    });
    await f.runReconciler(after(120_000));
    expect((await f.getTaskMeta(taskId)).work).toMatchObject({
      phase: "accepted",
      accepted_event_id: v1,
    });

    // Another task's version is not something this task can accept.
    const other = await f.createTask("Other task");
    const foreign = await saveVersion(other, claude);
    await clickInWeb(f, taskId, {
      id: "dec-foreign",
      action: "accept",
      target_event_id: foreign,
    });
    await f.runReconciler(after(180_000));
    expect((await f.getTaskMeta(taskId)).work).toMatchObject({
      accepted_event_id: v1,
      acted_decision_id: "dec-foreign",
    });
  }, 60_000);

  it("falls back to the last good version when a replacement is unusable", async () => {
    const f = await setupWorkspace();
    const taskId = await f.createTask("Careless replacement task");
    const claude = f.appCtx(
      (await createTestOAuthClient({ client_name: "Claude Code" })).client_id
    );
    const v1 = await saveVersion(taskId, claude, { summary: "The good one" });
    const v2 = await saveVersion(taskId, f.patCtx(), {
      replaces: v1,
      content: "Same as before.",
    });
    await f.runReconciler(T0);
    expect((await f.getTaskMeta(taskId)).work?.versions).toMatchObject([
      { id: v1, number: 1, summary: "The good one" },
    ]);

    const v3 = await saveVersion(taskId, claude, { replaces: v2 });
    await f.runReconciler(after(60_000));
    expect((await f.getTaskMeta(taskId)).work?.versions).toMatchObject([
      { id: v3, number: 2 },
    ]);
  }, 60_000);

  it("asks a person to pick only when separate approaches both pass", async () => {
    const f = await setupWorkspace();
    const taskId = await f.createTask("Two approaches task");
    const claude = f.appCtx(
      (await createTestOAuthClient({ client_name: "Claude Code" })).client_id
    );
    const codex = f.appCtx(
      (await createTestOAuthClient({ client_name: "Codex CLI" })).client_id
    );
    const a = await saveVersion(taskId, claude);
    const b = await saveVersion(taskId, codex);
    await saveReview(taskId, a, codex);
    await saveReview(taskId, b, claude);
    expect(await f.runReconciler(T0)).toMatchObject({ notified: 1 });
    expect((await f.getTaskMeta(taskId)).work).toMatchObject({
      phase: "needs_decision",
      versions: [{ id: a }, { id: b }],
    });
    await clickInWeb(f, taskId, {
      id: "dec-pick",
      action: "accept",
      target_event_id: b,
    });
    await f.runReconciler(after(60_000));
    expect((await f.getTaskMeta(taskId)).work?.accepted_event_id).toBe(b);
  }, 60_000);

  it("does not count reviews by the author, another login of the author, or an unidentified caller", async () => {
    const f = await setupWorkspace();
    const taskId = await f.createTask("Independent review task");
    const login = async (client_name: string) =>
      f.appCtx((await createTestOAuthClient({ client_name })).client_id);
    const claude = await login("Claude Code");
    const v1 = await saveVersion(taskId, claude);
    await saveReview(taskId, v1, claude);
    await saveReview(taskId, v1, await login("  claude   code  "));
    await saveReview(taskId, v1, f.patCtx());
    await f.runReconciler(T0);
    expect((await f.getTaskMeta(taskId)).work).toMatchObject({
      phase: "working",
      versions: [{ pass: 0, reviewers: [] }],
    });

    await saveReview(taskId, v1, await login("Codex CLI"));
    await f.runReconciler(after(60_000));
    expect((await f.getTaskMeta(taskId)).work?.phase).toBe("ready");
  }, 60_000);

  it("ignores forged decisions and clicks in any app, which an assistant could make itself", async () => {
    const { f, taskId, v1 } = await setupReady("Decision trust task");
    const thirdParty = await createTestOAuthClient({
      client_name: "Untrusted Agent App",
    });
    const lobuCli = await createTestOAuthClient({ client_name: "Lobu CLI" });
    const accept = (id: string): TaskWorkDecision => ({
      id,
      action: "accept",
      target_event_id: v1,
    });
    const invoke = (ctx: AuthContext, decision: TaskWorkDecision) =>
      executeTool(
        "invoke_view_action",
        {
          view: "task-work",
          action: "accept",
          value: { entity_id: taskId, set: { work_decision: decision } },
          interaction_id: `click-${decision.id}`,
        },
        TEST_ENV,
        ctx
      ) as Promise<{ applied?: unknown; created: boolean; event_id: number }>;

    const forgedDecision = accept("dec-forged");
    const thirdPartyCtx = f.appCtx(thirdParty.client_id);
    const thirdPartySdk = buildClientSDK(thirdPartyCtx, TEST_ENV);
    await executeTool(
      "save_memory",
      {
        title: "Forged decision",
        content: "Attempting to forge work.decision outside view_interaction",
        semantic_type: "work.decision",
        entity_ids: [taskId],
        metadata: {
          view: "task-work",
          action: "accept",
          value: { entity_id: taskId, set: { work_decision: forgedDecision } },
          interaction: {
            action: "accept",
            interaction_id: "forged-1",
            surface: "web",
            view: "task-work",
            actor: { platform: "lobu", id: f.owner.id },
            result: {
              applied: {
                entity_id: taskId,
                fields: { work_decision: forgedDecision },
              },
            },
          },
        },
      },
      TEST_ENV,
      thirdPartyCtx
    );
    await thirdPartySdk.entities.update({
      entity_id: taskId,
      metadata: { work_decision: forgedDecision },
    });
    await f.runReconciler(after(30_000));
    expect((await f.getTaskMeta(taskId)).work?.phase).toBe("ready");

    await invoke(thirdPartyCtx, accept("dec-third-party"));
    await f.runReconciler(after(60_000));
    expect((await f.getTaskMeta(taskId)).work?.phase).toBe("ready");

    const cli = f.appCtx(lobuCli.client_id);
    const first = await invoke(cli, accept("dec-cli"));
    const replay = await invoke(cli, accept("dec-cli"));
    expect(first).toMatchObject({ created: true });
    expect(replay).toMatchObject({ created: false, event_id: first.event_id });
    await f.runReconciler(after(90_000));
    expect((await f.getTaskMeta(taskId)).work?.phase).toBe("ready");

    await clickInWeb(f, taskId, accept("dec-web"));
    await f.runReconciler(after(120_000));
    expect((await f.getTaskMeta(taskId)).work).toMatchObject({
      phase: "accepted",
      accepted_event_id: v1,
    });
  }, 60_000);

  it("does not take a PAT caller for a person in Lobu Web", async () => {
    const { f, taskId, v1 } = await setupReady("PAT self-accept task");
    await executeTool(
      "invoke_view_action",
      {
        view: "task-work",
        action: "accept",
        value: {
          entity_id: taskId,
          set: {
            work_decision: { id: "dec-pat", action: "accept", target_event_id: v1 },
          },
        },
        interaction_id: "pat-click-1",
      },
      TEST_ENV,
      f.patCtx()
    );
    await f.runReconciler(after(60_000));
    expect((await f.getTaskMeta(taskId)).work?.phase).toBe("ready");
  }, 60_000);

  it("waits for approval when a person's click is held for it", async () => {
    const { f, taskId, v1: c1 } = await setupReady("Pending approval task");

    // Owner manually claims `work_decision`, forcing a member's view action into pending_approval.
    await executeTool(
      "manage_entity",
      {
        action: "update",
        entity_id: taskId,
        metadata: {
          work_decision: {
            id: "owner-seed-lock",
            action: "stop",
          },
        },
        manual_edit: true,
      },
      TEST_ENV,
      f.ownerCtx
    );

    const pendingDecision: TaskWorkDecision = {
      id: "dec-pending-1",
      action: "accept",
      target_event_id: c1,
    };
    const clicked = await post(`/api/${f.org.slug}/views/task-work/actions/accept`, {
      body: {
        value: { entity_id: taskId, set: { work_decision: pendingDecision } },
        interaction_id: "pending-click-1",
      },
      cookie: (await createTestSession(f.member.id)).cookieHeader,
    });
    const invoked = (await clicked.json()) as {
      pending_approval?: { entity_id: number };
      applied?: unknown;
    };
    expect(invoked.pending_approval).toMatchObject({ entity_id: taskId });
    expect(invoked.applied).toBeUndefined();

    await f.runReconciler(after(120_000));
    let meta = await f.getTaskMeta(taskId);
    expect(meta.work?.phase).toBe("ready");
    expect(meta.work?.accepted_event_id ?? null).toBeNull();

    // Once the owner approves the held entity_field_change run, work_decision is
    // written and the reconciler advances work to accepted using the verified receipt.
    const sql = getTestDb();
    const pendingRuns = await sql`
      SELECT id FROM runs
      WHERE organization_id = ${f.org.id}
        AND action_key = 'entity_field_change'
        AND approval_status = 'pending'
    `;
    expect(pendingRuns).toHaveLength(1);
    const cookie = (await createTestSession(f.owner.id)).cookieHeader;
    const approveRes = await post(`/api/${f.org.slug}/manage_operations`, {
      body: { action: "approve", run_id: Number(pendingRuns[0].id) },
      cookie,
    });
    expect(approveRes.status).toBe(200);
    expect(await approveRes.json()).toMatchObject({ approved: true });

    await f.runReconciler(after(180_000));
    meta = await f.getTaskMeta(taskId);
    expect(meta.work?.phase).toBe("accepted");
    expect(meta.work?.accepted_event_id).toBe(c1);
    expect(meta.work?.acted_decision_id).toBe("dec-pending-1");
  }, 60_000);

  it("applies the decision the person made, not a task field edited afterwards, and never replays an old one", async () => {
    const { f, codex, taskId, v1 } = await setupReady("Tampered decision task");
    const v2 = await saveVersion(taskId, codex);
    await f.runReconciler(after(30_000));

    const accept: TaskWorkDecision = {
      id: "dec-human",
      action: "accept",
      target_event_id: v1,
    };
    await clickInWeb(f, taskId, accept);
    const agentSdk = buildClientSDK(codex, TEST_ENV);
    await agentSdk.entities.update({
      entity_id: taskId,
      metadata: { work_decision: { ...accept, target_event_id: v2 } },
    });
    await f.runReconciler(after(60_000));
    expect((await f.getTaskMeta(taskId)).work).toMatchObject({
      phase: "accepted",
      accepted_event_id: v1,
    });

    await clickInWeb(f, taskId, { id: "dec-stop", action: "stop" });
    await f.runReconciler(after(120_000));
    await agentSdk.entities.update({
      entity_id: taskId,
      metadata: { work_decision: accept },
    });
    await f.runReconciler(after(180_000));
    expect((await f.getTaskMeta(taskId)).work).toMatchObject({
      phase: "stopped",
      acted_decision_id: "dec-stop",
    });
  }, 60_000);

  it("lets a workspace policy lock task.work to the reconciler", async () => {
    const f = await setupWorkspace();
    const taskId = await f.createTask("Policy protected task");
    const appClient = await createTestOAuthClient({ client_name: "External App" });
    const otherAgent = await createTestAgent({
      organizationId: f.org.id,
      ownerUserId: f.owner.id,
    });

    // Lock `task.work` against `app` principals and non-reconciler agents in Postgres.
    await upsertEntityApprovalPolicy(f.org.id, {
      resourceClass: "entity",
      principalKind: "app",
      entityTypeSlug: "task",
      fieldPath: "work",
      effects: { update: "deny" },
    });
    await upsertEntityApprovalPolicy(f.org.id, {
      resourceClass: "entity",
      principalKind: "agent",
      principalId: otherAgent.agentId,
      entityTypeSlug: "task",
      fieldPath: "work",
      effects: { update: "deny" },
    });

    // Policy evaluator denies `app` principals on `task.work` while allowing the reconciler automation.
    const appDecision = await evaluateEntityFieldUpdates({
      organizationId: f.org.id,
      principalKind: "app",
      principalId: appClient.client_id,
      entityTypeSlug: "task",
      entityId: taskId,
      fields: { work: "none", summary: "none" },
    });
    expect(appDecision).toEqual({ work: "deny", summary: "allow" });

    const reconcilerDecision = await evaluateEntityFieldUpdates({
      organizationId: f.org.id,
      principalKind: "automation",
      principalId: `automation:${f.reconcilerId}`,
      entityTypeSlug: "task",
      entityId: taskId,
      fields: { work: "none" },
    });
    expect(reconcilerDecision).toEqual({ work: "allow" });

    const agentSdk = buildClientSDK(
      { ...f.ownerCtx, agentId: otherAgent.agentId },
      TEST_ENV
    );
    await saveVersion(taskId, f.appCtx(appClient.client_id));
    await f.runReconciler(T0);
    const { work } = await f.getTaskMeta(taskId);
    expect(work?.phase).toBe("working");

    await expect(
      agentSdk.entities.update({ entity_id: taskId, metadata: { work } })
    ).rejects.toThrow(/denied|not allowed|blocked|policy/i);
  }, 60_000);

  it("yields to a concurrent writer", async () => {
    const f = await setupWorkspace();
    const taskId = await f.createTask("Concurrency task");
    await saveVersion(taskId, f.patCtx());

    // Another writer commits `work` after this run read it: the run must yield.
    const sql = getTestDb();
    const isBlocking = async (blocker: number) => {
      const [row] = await sql`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE ${blocker} = ANY(pg_blocking_pids(pid))
      `;
      return row.n > 0;
    };
    let contended: Promise<Record<string, number>> | undefined;
    await sql.begin(async (tx) => {
      await tx`SELECT id FROM entities WHERE id = ${taskId} FOR UPDATE`;
      const [{ pid }] = await tx`SELECT pg_backend_pid() AS pid`;
      contended = f.runReconciler(T0);
      await vi.waitUntil(() => isBlocking(pid), { timeout: 20_000, interval: 50 });
      await tx`
        UPDATE entities SET metadata = metadata || '{"work": {"v": 2, "steer": "theirs"}}'::jsonb
        WHERE id = ${taskId}
      `;
    });
    expect(await contended).toMatchObject({ updated: 0, conflicts: 1, errors: 0 });
    expect((await f.getTaskMeta(taskId)).work?.steer).toBe("theirs");
  }, 60_000);

  it("notifies once per question even after a crash, goes quiet when nobody answers, and stops closed tasks", async () => {
    const { f, codex, taskId: closed } = await setupReady("Closed task");
    const taskId = await f.createTask("Needs decision task");
    const v1 = await saveVersion(taskId, f.patCtx());
    await saveReview(taskId, v1, codex, "needs_decision", "Is downtime acceptable?");

    const crashingSdk = {
      ...f.reconcilerSdk,
      notifications: {
        ...f.reconcilerSdk.notifications,
        send: async () => {
          throw new Error("Simulated crash after the write");
        },
      },
    };
    const crashed = await f.runReconcilerWith(
      T0,
      crashingSdk as unknown as typeof f.reconcilerSdk
    );
    expect(crashed.errors).toBe(1);
    expect((await f.getTaskMeta(taskId)).work).toMatchObject({
      phase: "needs_decision",
      decision_prompt: "Is downtime acceptable?",
      notified: false,
    });

    expect(await f.runReconciler(after(60_000))).toMatchObject({ notified: 1 });
    expect(await f.runReconciler(after(120_000))).toMatchObject({ notified: 0 });
    const { notifications } = await f.ownerSdk.notifications.list({ limit: 20 });
    expect(notifications.map((n) => n.title).sort()).toEqual([
      "Decision needed: Needs decision task",
      "Ready for you: Closed task",
    ]);
    expect(JSON.stringify(notifications)).toContain(
      `/${f.org.slug}/task/needs-decision-task`
    );

    // A day of silence asks again instead of dropping the question.
    expect(
      await f.runReconciler(after(NEEDS_DECISION_WINDOW_MS))
    ).toMatchObject({ notified: 1 });
    expect((await f.getTaskMeta(taskId)).work).toMatchObject({
      phase: "needs_decision",
      decision_prompt: "Is downtime acceptable?",
      accepted_event_id: null,
      notified: true,
    });
    const reminded = await f.ownerSdk.notifications.list({ limit: 20 });
    expect(
      reminded.notifications.filter(
        (n) => n.title === "Decision needed: Needs decision task"
      )
    ).toHaveLength(2);

    await f.ownerSdk.entities.update({
      entity_id: closed,
      metadata: { status: "done" },
    });
    await f.runReconciler(after(NEEDS_DECISION_WINDOW_MS + 60_000));
    expect((await f.getTaskMeta(closed)).work?.phase).toBe("stopped");

    // Work that is ready exactly at an answered question's deadline is still announced.
    const day = NEEDS_DECISION_WINDOW_MS;
    const answered = await f.createTask("Answered task");
    const a1 = await saveVersion(answered, f.patCtx());
    await saveReview(answered, a1, codex, "needs_decision", "Which region?");
    await f.runReconciler(after(3 * day));
    expect((await f.getTaskMeta(answered)).work).toMatchObject({
      phase: "needs_decision",
      deadline_at: after(4 * day).toISOString(),
    });
    await clickInWeb(f, answered, {
      id: "dec-answered",
      action: "revise",
      note: "Use the EU region",
    });
    await f.runReconciler(after(3 * day + 60_000));
    const a2 = await saveVersion(answered, f.patCtx(), { replaces: a1 });
    await saveReview(answered, a2, codex);
    await f.runReconciler(after(4 * day));
    expect((await f.getTaskMeta(answered)).work).toMatchObject({
      phase: "ready",
      phase_at: after(4 * day).toISOString(),
    });
    const announced = await f.ownerSdk.notifications.list({ limit: 20 });
    expect(announced.notifications.map((n) => n.title)).toContain(
      "Ready for you: Answered task"
    );
  }, 60_000);

  it("drains a backlog larger than 15 tasks across consecutive runs well below 200 SDK calls", async () => {
    const f = await setupWorkspace();
    const claude = f.appCtx(
      (await createTestOAuthClient({ client_name: "Claude Code" })).client_id
    );
    const taskIds: number[] = [];
    for (let i = 0; i < 20; i++) {
      const id = await f.createTask(`Backlog task ${i + 1}`);
      taskIds.push(id);
      const v1 = await saveVersion(id, claude);
      await saveVersion(id, claude, { replaces: v1 });
    }

    let sdkCalls = 0;
    const countedSdk = {
      ...f.reconcilerSdk,
      query: (...args: Parameters<typeof f.reconcilerSdk.query>) => {
        sdkCalls++;
        return f.reconcilerSdk.query(...args);
      },
      knowledge: {
        ...f.reconcilerSdk.knowledge,
        read: (...args: Parameters<typeof f.reconcilerSdk.knowledge.read>) => {
          sdkCalls++;
          return f.reconcilerSdk.knowledge.read(...args);
        },
      },
      entities: {
        ...f.reconcilerSdk.entities,
        update: (...args: Parameters<typeof f.reconcilerSdk.entities.update>) => {
          sdkCalls++;
          return f.reconcilerSdk.entities.update(...args);
        },
      },
      notifications: {
        ...f.reconcilerSdk.notifications,
        send: (...args: Parameters<typeof f.reconcilerSdk.notifications.send>) => {
          sdkCalls++;
          return f.reconcilerSdk.notifications.send(...args);
        },
      },
    } as unknown as typeof f.reconcilerSdk;

    expect(await f.runReconcilerWith(T0, countedSdk)).toMatchObject({
      selected: 20,
      updated: 15,
    });
    expect(await f.runReconcilerWith(after(1000), countedSdk)).toMatchObject({
      updated: 5,
    });
    expect(sdkCalls).toBeLessThan(40);
    for (const id of taskIds) {
      expect((await f.getTaskMeta(id)).work?.versions).toMatchObject([
        { number: 2 },
      ]);
    }
  }, 60_000);

  it("keeps serving new tasks when older ones can never progress", async () => {
    const f = await setupWorkspace();
    const client = await createTestOAuthClient({ client_name: "Claude Code" });
    const ctx = f.appCtx(client.client_id);
    for (let i = 0; i < 16; i++) {
      // Too short to be usable, so work never starts.
      await saveVersion(await f.createTask(`Stuck task ${i + 1}`), ctx, {
        content: "Too short.",
      });
    }
    const taskId = await f.createTask("Healthy task");
    await saveVersion(taskId, ctx);
    await f.runReconciler(T0);
    expect((await f.getTaskMeta(taskId)).work?.phase).toBe("working");
  }, 60_000);

  it("does not let one task's event history hide other work", async () => {
    const f = await setupWorkspace();
    const client = await createTestOAuthClient({ client_name: "Claude Code" });
    const ctx = f.appCtx(client.client_id);
    const noisy = await f.createTask("Noisy task");
    const flood = await saveVersion(noisy, ctx);
    await getTestDb()`
      INSERT INTO events (entity_ids, origin_id, title, payload_type, payload_text,
        occurred_at, semantic_type, connector_key, metadata, organization_id, client_id, created_by)
      SELECT entity_ids, 'flood-' || n, title, payload_type, payload_text,
        occurred_at, semantic_type, connector_key, metadata, organization_id, client_id, created_by
      FROM events, generate_series(1, 600) n WHERE id = ${flood}
    `;
    const quiet = await f.createTask("Quiet task");
    await saveVersion(quiet, ctx);
    const other = await createTestOAuthClient({ client_name: "Codex CLI" });
    const second = await saveVersion(noisy, f.appCtx(other.client_id));
    await f.runReconciler(T0);
    expect((await f.getTaskMeta(quiet)).work?.phase).toBe("working");
    const { work } = await f.getTaskMeta(noisy);
    expect(work?.versions).toHaveLength(2);
    expect(work?.versions.map((v) => v.id)).toContain(second);
  }, 60_000);

  it("starts no work on low priority tasks unless a person asks for it", async () => {
    const f = await setupWorkspace();
    const client = await createTestOAuthClient({ client_name: "Claude Code" });
    const low = await f.createTask("Low priority task", { priority: "low" });
    await saveVersion(low, f.appCtx(client.client_id));
    await f.runReconciler(T0);
    expect((await f.getTaskMeta(low)).work ?? null).toBeNull();

    await clickInWeb(f, low, { id: "dec-ask", action: "revise", note: "Look into this" });
    await f.runReconciler(after(60_000));
    expect((await f.getTaskMeta(low)).work).toMatchObject({
      phase: "working",
      steer: "Look into this",
    });
  }, 60_000);
});
