import { readFile } from "node:fs/promises";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactionClient, ReactionContext } from "@lobu/connector-sdk";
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
  taskWorkReconciler,
} from "../../../../../../examples/lobu-team/lobu.config";
import reconcileTaskWork, {
  COLLECTING_WINDOW_MS,
  NEEDS_DECISION_WINDOW_MS,
  REVIEWING_WINDOW_MS,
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

const VALID_CANDIDATE_TEXT =
  "Completed end-to-end profiling of the batch ingestion pipeline across three synthetic runs and verified that scoping the event lookup to the bounded batch eliminates the regression without modifying any public contract.";
const VALID_REVIEW_TEXT =
  "Independently verified the proposed query plan and boundary conditions against the acceptance criteria. Confirmed there are no regressions or schema mutations, and all error paths degrade safely.";

let viewSource: string;
let rulesSource: string;
let reactionSource: string;

beforeAll(async () => {
  await cleanupTestDatabase();
  await initWorkspaceProvider();
  viewSource = await readFile(
    new URL("../../../../../../examples/lobu-team/views/task-work.tsx", import.meta.url),
    "utf8"
  );
  rulesSource = await readFile(
    new URL("../../../../../../examples/lobu-team/task-work.rules.ts", import.meta.url),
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
      rules_source: rulesSource,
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

  const oauthCtx = (clientId: string, userId = owner.id): AuthContext => ({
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
    oauthCtx,
    patCtx,
    createTask,
    getTaskMeta,
    runReconciler,
    runReconcilerWith,
  };
}

async function saveCandidate(
  taskId: number,
  ctx: AuthContext,
  opts: {
    round?: number;
    kind?: "analysis" | "research" | "draft";
    summary?: string;
    content?: string;
  } = {}
) {
  const res = (await executeTool(
    "save_memory",
    {
      title: opts.summary ?? "Candidate work artifact",
      content: opts.content ?? VALID_CANDIDATE_TEXT,
      semantic_type: "work.candidate",
      entity_ids: [taskId],
      metadata: {
        round: opts.round ?? 1,
        kind: opts.kind ?? "analysis",
        summary: opts.summary ?? "Candidate summary",
        confidence: "verified",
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
  opts: {
    round?: number;
    verdict?: "pass" | "revise" | "needs_decision";
    score?: number;
    summary?: string;
    content?: string;
  } = {}
) {
  const res = (await executeTool(
    "save_memory",
    {
      title: opts.summary ?? "Independent work review",
      content: opts.content ?? VALID_REVIEW_TEXT,
      semantic_type: "work.review",
      entity_ids: [taskId],
      metadata: {
        round: opts.round ?? 1,
        target_event_id: targetEventId,
        verdict: opts.verdict ?? "pass",
        score: opts.score ?? 0.9,
        summary: opts.summary ?? "Independent review passed",
      },
    },
    TEST_ENV,
    ctx
  )) as { id: number };
  return res.id;
}

describe("lock-free task work collaboration (real Postgres e2e)", () => {
  it("compiles task-work view, converges parallel OAuth candidates to ready, and runs accept/retry/stop actions", async () => {
    const f = await setupWorkspace();
    const taskId = await f.createTask("Parallel convergence task");

    const clientA = await createTestOAuthClient({ client_name: "Claude Code" });
    const clientB = await createTestOAuthClient({ client_name: "Codex CLI" });

    const c1 = await saveCandidate(taskId, f.oauthCtx(clientA.client_id), {
      summary: "Analysis from Claude Code",
    });
    const c2 = await saveCandidate(taskId, f.oauthCtx(clientB.client_id), {
      summary: "Draft from Codex CLI",
      kind: "draft",
    });

    const t0 = new Date("2026-04-01T10:00:00.000Z");
    await f.runReconciler(t0);
    let meta = await f.getTaskMeta(taskId);
    expect(meta.work?.phase).toBe("collecting");
    expect(meta.work?.candidates.map((c) => c.id)).toEqual([c1, c2]);
    // Stored as written: the next compare-and-swap expects this exact value.
    expect(meta.work?.steer).toBeNull();
    expect(meta.work?.candidates.map((c) => c.actor_name)).toEqual([
      "Claude Code",
      "Codex CLI",
    ]);

    // Advance past collecting deadline -> enters reviewing with pinned candidates.
    const tReview = new Date(t0.getTime() + COLLECTING_WINDOW_MS + 1000);
    await f.runReconciler(tReview);
    meta = await f.getTaskMeta(taskId);
    expect(meta.work?.phase).toBe("reviewing");
    expect(meta.work?.pinned_candidate_ids).toEqual([c1, c2]);

    // Independent cross-reviews converge deterministically to ready (higher score wins).
    await saveReview(taskId, c1, f.oauthCtx(clientB.client_id), {
      verdict: "pass",
      score: 0.75,
      summary: "Solid analysis",
    });
    await saveReview(taskId, c2, f.oauthCtx(clientA.client_id), {
      verdict: "pass",
      score: 0.95,
      summary: "Cleaner implementation draft",
    });

    await f.runReconciler(new Date(tReview.getTime() + 60_000));
    meta = await f.getTaskMeta(taskId);
    expect(meta.work?.phase).toBe("ready");
    expect(meta.work?.winner_event_id).toBe(c2);

    // Invoke real web view action: accept -> reconciler marks accepted without overwriting summary/next_action.
    const cookie = (await createTestSession(f.owner.id)).cookieHeader;
    const acceptDecision: TaskWorkDecision = {
      id: "dec-accept-1",
      action: "accept",
      target_event_id: c2,
      expected_round: 1,
      note: "Ship this draft",
    };
    const acceptRes = await post(
      `/api/${f.org.slug}/views/task-work/actions/accept`,
      {
        body: {
          value: {
            entity_id: taskId,
            set: { work_decision: acceptDecision },
          },
          expected: { work_decision: null },
          interaction_id: "web-accept-1",
        },
        cookie,
      }
    );
    expect(acceptRes.status).toBe(200);

    await f.runReconciler(new Date(tReview.getTime() + 120_000));
    meta = await f.getTaskMeta(taskId);
    expect(meta.work?.phase).toBe("accepted");
    expect(meta.work?.accepted_event_id).toBe(c2);
    expect(meta.work?.acted_decision_id).toBe("dec-accept-1");
    expect(meta.summary).toBe("Initial summary for Parallel convergence task");
    expect(meta.next_action).toBe("Keep original next action");

    // Invoke retry action via web view -> increments round and resets auto_revise_used.
    const retryDecision: TaskWorkDecision = {
      id: "dec-retry-2",
      action: "retry",
      expected_round: 1,
      note: "Focus on edge-case throughput",
    };
    const retryRes = await post(
      `/api/${f.org.slug}/views/task-work/actions/retry`,
      {
        body: {
          value: {
            entity_id: taskId,
            set: { work_decision: retryDecision },
          },
          expected: { work_decision: acceptDecision },
          interaction_id: "web-retry-2",
        },
        cookie,
      }
    );
    expect(retryRes.status).toBe(200);

    await f.runReconciler(new Date(tReview.getTime() + 180_000));
    meta = await f.getTaskMeta(taskId);
    expect(meta.work?.phase).toBe("collecting");
    expect(meta.work?.round).toBe(2);
    expect(meta.work?.auto_revise_used).toBe(false);
    expect(meta.work?.steer).toBe("Focus on edge-case throughput");

    // Invoke stop action via web view -> transitions to stopped.
    const stopDecision: TaskWorkDecision = {
      id: "dec-stop-3",
      action: "stop",
      expected_round: 2,
    };
    const stopRes = await post(
      `/api/${f.org.slug}/views/task-work/actions/stop`,
      {
        body: {
          value: {
            entity_id: taskId,
            set: { work_decision: stopDecision },
          },
          expected: { work_decision: retryDecision },
          interaction_id: "web-stop-3",
        },
        cookie,
      }
    );
    expect(stopRes.status).toBe(200);

    await f.runReconciler(new Date(tReview.getTime() + 240_000));
    meta = await f.getTaskMeta(taskId);
    expect(meta.work?.phase).toBe("stopped");
    expect(meta.work?.acted_decision_id).toBe("dec-stop-3");
  }, 60_000);

  it("rejects self-review (same client_id or normalized client_name) and excludes PAT reviews", async () => {
    const f = await setupWorkspace();
    const taskId = await f.createTask("Provenance boundary task");

    const clientA = await createTestOAuthClient({ client_name: "Claude Code" });
    const clientASibling = await createTestOAuthClient({
      client_name: "  claude   code  ",
    });
    const clientB = await createTestOAuthClient({ client_name: "Codex CLI" });

    const c1 = await saveCandidate(taskId, f.oauthCtx(clientA.client_id), {
      summary: "Candidate by Claude Code",
    });

    const t0 = new Date("2026-04-01T10:00:00.000Z");
    await f.runReconciler(t0);
    const tReview = new Date(t0.getTime() + COLLECTING_WINDOW_MS + 1000);
    await f.runReconciler(tReview);

    // 1. Same client_id self-review -> ignored.
    await saveReview(taskId, c1, f.oauthCtx(clientA.client_id), {
      verdict: "pass",
      score: 1,
    });
    // 2. Different client_id with same normalized client_name -> ignored.
    await saveReview(taskId, c1, f.oauthCtx(clientASibling.client_id), {
      verdict: "pass",
      score: 1,
    });
    // 3. PAT (client_id = null) review -> ignored.
    await saveReview(taskId, c1, f.patCtx(), {
      verdict: "pass",
      score: 1,
    });

    await f.runReconciler(new Date(tReview.getTime() + 60_000));
    let meta = await f.getTaskMeta(taskId);
    expect(meta.work?.phase).toBe("reviewing");
    expect(meta.work?.candidates[0]?.pass).toBe(0);

    // 4. Genuine independent OAuth client review -> converges to ready.
    await saveReview(taskId, c1, f.oauthCtx(clientB.client_id), {
      verdict: "pass",
      score: 0.88,
    });
    await f.runReconciler(new Date(tReview.getTime() + 120_000));
    meta = await f.getTaskMeta(taskId);
    expect(meta.work?.phase).toBe("ready");
    expect(meta.work?.winner_event_id).toBe(c1);
  }, 60_000);

  it("blocks forged knowledge.save decisions and third-party OAuth view actions, while accepting Web and allowlisted CLI", async () => {
    const f = await setupWorkspace();
    const taskId = await f.createTask("Decision trust boundary task");
    const clientA = await createTestOAuthClient({ client_name: "Claude Code" });
    const clientB = await createTestOAuthClient({ client_name: "Codex CLI" });
    const thirdParty = await createTestOAuthClient({
      client_name: "Untrusted Agent App",
    });
    const lobuCli = await createTestOAuthClient({ client_name: "Lobu CLI" });

    const c1 = await saveCandidate(taskId, f.oauthCtx(clientA.client_id));
    const t0 = new Date("2026-04-01T10:00:00.000Z");
    await f.runReconciler(t0);
    const tReview = new Date(t0.getTime() + COLLECTING_WINDOW_MS + 1000);
    await f.runReconciler(tReview);
    await saveReview(taskId, c1, f.oauthCtx(clientB.client_id), {
      verdict: "pass",
    });
    await f.runReconciler(new Date(tReview.getTime() + 60_000));
    expect((await f.getTaskMeta(taskId)).work?.phase).toBe("ready");

    // 1. Forged work.decision via save_memory + direct work_decision write by an OAuth app -> ignored.
    const forgedDecision: TaskWorkDecision = {
      id: "dec-forged",
      action: "accept",
      target_event_id: c1,
      expected_round: 1,
    };
    const thirdPartyCtx = f.oauthCtx(thirdParty.client_id);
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
    await f.runReconciler(new Date(tReview.getTime() + 90_000));
    expect((await f.getTaskMeta(taskId)).work?.phase).toBe("ready");

    // 2. Unauthorized third-party OAuth client calling invoke_view_action -> ignored.
    const thirdPartyDecision: TaskWorkDecision = {
      id: "dec-third-party",
      action: "accept",
      target_event_id: c1,
      expected_round: 1,
    };
    await executeTool(
      "invoke_view_action",
      {
        view: "task-work",
        action: "accept",
        value: {
          entity_id: taskId,
          set: { work_decision: thirdPartyDecision },
        },
        interaction_id: "third-party-click-1",
      },
      TEST_ENV,
      thirdPartyCtx
    );
    await f.runReconciler(new Date(tReview.getTime() + 120_000));
    expect((await f.getTaskMeta(taskId)).work?.phase).toBe("ready");

    // 3. Allowlisted CLI client calling invoke_view_action -> accepted!
    const cliDecision: TaskWorkDecision = {
      id: "dec-cli-1",
      action: "accept",
      target_event_id: c1,
      expected_round: 1,
    };
    const cliInvoke = (await executeTool(
      "invoke_view_action",
      {
        view: "task-work",
        action: "accept",
        value: {
          entity_id: taskId,
          set: { work_decision: cliDecision },
        },
        interaction_id: "cli-click-1",
      },
      TEST_ENV,
      f.oauthCtx(lobuCli.client_id)
    )) as { applied?: { entity_id: number } };
    expect(cliInvoke.applied).toMatchObject({ entity_id: taskId });
    await f.runReconciler(new Date(tReview.getTime() + 150_000));
    const meta = await f.getTaskMeta(taskId);
    expect(meta.work?.phase).toBe("accepted");
    expect(meta.work?.accepted_event_id).toBe(c1);
    expect(meta.work?.acted_decision_id).toBe("dec-cli-1");
  }, 60_000);

  it("does not advance work on a pending_approval view-action receipt", async () => {
    const f = await setupWorkspace();
    const taskId = await f.createTask("Pending approval task");
    const clientA = await createTestOAuthClient({ client_name: "Claude Code" });
    const clientB = await createTestOAuthClient({ client_name: "Codex CLI" });

    const c1 = await saveCandidate(taskId, f.oauthCtx(clientA.client_id));
    const t0 = new Date("2026-04-01T10:00:00.000Z");
    await f.runReconciler(t0);
    const tReview = new Date(t0.getTime() + COLLECTING_WINDOW_MS + 1000);
    await f.runReconciler(tReview);
    await saveReview(taskId, c1, f.oauthCtx(clientB.client_id), {
      verdict: "pass",
    });
    await f.runReconciler(new Date(tReview.getTime() + 60_000));
    expect((await f.getTaskMeta(taskId)).work?.phase).toBe("ready");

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
            expected_round: 99,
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
      expected_round: 1,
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

    await f.runReconciler(new Date(tReview.getTime() + 120_000));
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

    await f.runReconciler(new Date(tReview.getTime() + 180_000));
    meta = await f.getTaskMeta(taskId);
    expect(meta.work?.phase).toBe("accepted");
    expect(meta.work?.accepted_event_id).toBe(c1);
    expect(meta.work?.acted_decision_id).toBe("dec-pending-1");
  }, 60_000);

  it("enforces write_approval_policies locking task.work against app and non-reconciler agent principals while allowing the reconciler automation, and enforces task-work.rules.ts", async () => {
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
    const validWork: TaskWorkState = {
      v: 2,
      round: 1,
      auto_revise_used: false,
      phase: "collecting",
      phase_at: new Date().toISOString(),
      deadline_at: null,
      task_fp: "synthetic",
      candidates: [],
    };

    // Non-reconciler agent is denied direct writes to `work` at the manage_entity seam.
    await expect(
      agentSdk.entities.update({
        entity_id: taskId,
        metadata: { work: validWork },
      })
    ).rejects.toThrow(/denied|not allowed|blocked|policy/i);

    // Reconciler automation succeeds writing `work`.
    await saveCandidate(taskId, f.oauthCtx(appClient.client_id));
    await f.runReconciler(new Date("2026-04-01T10:00:00.000Z"));
    expect((await f.getTaskMeta(taskId)).work?.phase).toBe("collecting");

    // task-work.rules.ts rejects illegal state invariants even from the reconciler.
    await expect(
      f.reconcilerSdk.entities.update({
        entity_id: taskId,
        metadata: {
          work: { ...validWork, phase: "ready", winner_event_id: null },
        },
      })
    ).rejects.toThrow(/winner_event_id/);

    await expect(
      f.reconcilerSdk.entities.update({
        entity_id: taskId,
        metadata: {
          work: { ...validWork, round: 2 },
        },
      })
    ).resolves.toBeDefined();

    await expect(
      f.reconcilerSdk.entities.update({
        entity_id: taskId,
        metadata: {
          work: { ...validWork, round: 1 },
        },
      })
    ).rejects.toThrow(/cannot decrease/);
  }, 60_000);

  it("yields to a concurrent writer, replays an interaction_id once, and ignores a stale expected_round", async () => {
    const f = await setupWorkspace();
    const taskId = await f.createTask("Concurrency and stale round task");
    const clientA = await createTestOAuthClient({ client_name: "Claude Code" });
    const clientB = await createTestOAuthClient({ client_name: "Codex CLI" });

    const c1 = await saveCandidate(taskId, f.oauthCtx(clientA.client_id));
    const t0 = new Date("2026-04-01T10:00:00.000Z");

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
      contended = f.runReconciler(t0);
      await vi.waitUntil(() => isBlocking(pid), { timeout: 20_000, interval: 50 });
      await tx`
        UPDATE entities SET metadata = metadata || '{"work": {"v": 2, "round": 7}}'::jsonb
        WHERE id = ${taskId}
      `;
    });
    expect(await contended).toMatchObject({ updated: 0, conflicts: 1, errors: 0 });
    expect((await f.getTaskMeta(taskId)).work?.round).toBe(7);
    await sql`UPDATE entities SET metadata = metadata - 'work' WHERE id = ${taskId}`;
    await f.runReconciler(t0);

    // Advance to reviewing -> ready.
    const tReview = new Date(t0.getTime() + COLLECTING_WINDOW_MS + 1000);
    await f.runReconciler(tReview);
    await saveReview(taskId, c1, f.oauthCtx(clientB.client_id), {
      verdict: "pass",
    });
    await f.runReconciler(new Date(tReview.getTime() + 60_000));

    // Exact interaction_id replay on invoke_view_action is idempotent.
    const lobuCli = await createTestOAuthClient({ client_name: "Lobu CLI" });
    const staleDecision: TaskWorkDecision = {
      id: "dec-stale-r2",
      action: "accept",
      target_event_id: c1,
      expected_round: 2, // wrong round (current is 1)
    };
    const invokeArgs = {
      view: "task-work",
      action: "accept",
      value: { entity_id: taskId, set: { work_decision: staleDecision } },
      interaction_id: "idempotent-click-1",
    };
    const first = (await executeTool(
      "invoke_view_action",
      invokeArgs,
      TEST_ENV,
      f.oauthCtx(lobuCli.client_id)
    )) as { created: boolean; event_id: number };
    const replay = (await executeTool(
      "invoke_view_action",
      invokeArgs,
      TEST_ENV,
      f.oauthCtx(lobuCli.client_id)
    )) as { created: boolean; event_id: number };
    expect(first.created).toBe(true);
    expect(replay.created).toBe(false);
    expect(replay.event_id).toBe(first.event_id);

    // Reconciler acknowledges stale expected_round without advancing to accepted.
    await f.runReconciler(new Date(tReview.getTime() + 120_000));
    const meta = await f.getTaskMeta(taskId);
    expect(meta.work?.phase).toBe("ready");
    expect(meta.work?.acted_decision_id).toBe("dec-stale-r2");
    expect(meta.work?.accepted_event_id ?? null).toBeNull();
  }, 60_000);

  it("handles expiry sweeps, crash-after-CAS notify recovery, and closed/edited task invalidation", async () => {
    const f = await setupWorkspace();
    const taskNotify = await f.createTask("Needs decision expiry task");
    const taskEdited = await f.createTask("Edited invalidation task");
    const taskClosed = await f.createTask("Closed invalidation task");

    const clientA = await createTestOAuthClient({ client_name: "Claude Code" });
    const clientB = await createTestOAuthClient({ client_name: "Codex CLI" });

    const cNotify = await saveCandidate(
      taskNotify,
      f.oauthCtx(clientA.client_id)
    );
    await saveCandidate(taskEdited, f.oauthCtx(clientA.client_id));
    await saveCandidate(taskClosed, f.oauthCtx(clientA.client_id));

    const t0 = new Date("2026-04-01T10:00:00.000Z");
    await f.runReconciler(t0);

    // Move to reviewing via collecting expiry sweep.
    const tReview = new Date(t0.getTime() + COLLECTING_WINDOW_MS + 1000);
    await f.runReconciler(tReview);
    expect((await f.getTaskMeta(taskNotify)).work?.phase).toBe("reviewing");

    // Submit needs_decision review and simulate a crash AFTER CAS write (before notify).
    await saveReview(taskNotify, cNotify, f.oauthCtx(clientB.client_id), {
      verdict: "needs_decision",
      summary: "Requires product trade-off approval",
    });

    const crashingSdk = {
      ...f.reconcilerSdk,
      notifications: {
        ...f.reconcilerSdk.notifications,
        send: async () => {
          throw new Error("Simulated crash after CAS");
        },
      },
    };
    const tEscalate = new Date(tReview.getTime() + 60_000);
    const crashedRun = await f.runReconcilerWith(
      tEscalate,
      crashingSdk as unknown as typeof f.reconcilerSdk
    );
    expect(crashedRun.errors).toBe(1);
    const afterCrash = await f.getTaskMeta(taskNotify);
    expect(afterCrash.work?.phase).toBe("needs_decision");
    expect(afterCrash.work?.notified_round).toBeUndefined();

    // Next healthy run recovers notification and stamps notified_round = 1 (deduped via idempotency_key).
    const recoveredRun = await f.runReconciler(
      new Date(tEscalate.getTime() + 60_000)
    );
    expect(recoveredRun.notified).toBe(1);
    expect((await f.getTaskMeta(taskNotify)).work?.notified_round).toBe(1);

    const alerts = await f.ownerSdk.notifications.list({ limit: 20 });
    expect(alerts.notifications).toHaveLength(1);
    expect(JSON.stringify(alerts.notifications)).toContain(
      `/${f.org.slug}/task/needs-decision-expiry-task`
    );

    // A follow-up run does NOT duplicate the notification.
    const repeatRun = await f.runReconciler(
      new Date(tEscalate.getTime() + 120_000)
    );
    expect(repeatRun.notified).toBe(0);
    expect((await f.ownerSdk.notifications.list({ limit: 20 })).notifications).toHaveLength(1);

    // Expire needs_decision -> quiet paused (never auto-accept).
    const tExpired = new Date(
      tEscalate.getTime() + NEEDS_DECISION_WINDOW_MS + 1000
    );
    await f.runReconciler(tExpired);
    const pausedMeta = await f.getTaskMeta(taskNotify);
    expect(pausedMeta.work?.phase).toBe("paused");
    expect(pausedMeta.work?.accepted_event_id ?? null).toBeNull();

    // Edit task summary and close taskClosed -> both transition to stopped.
    await f.ownerSdk.entities.update({
      entity_id: taskEdited,
      metadata: { summary: "Scope changed completely" },
    });
    await f.ownerSdk.entities.update({
      entity_id: taskClosed,
      metadata: { status: "done" },
    });

    await f.runReconciler(
      new Date(tExpired.getTime() + REVIEWING_WINDOW_MS + 1000)
    );
    expect((await f.getTaskMeta(taskEdited)).work?.phase).toBe("stopped");
    expect((await f.getTaskMeta(taskClosed)).work?.phase).toBe("stopped");
  }, 60_000);

  it("drains a backlog larger than 15 tasks across consecutive runs well below 200 SDK calls", async () => {
    const f = await setupWorkspace();
    const clientA = await createTestOAuthClient({ client_name: "Claude Code" });
    const taskIds: number[] = [];

    for (let i = 0; i < 20; i++) {
      const id = await f.createTask(`Backlog task ${i + 1}`);
      taskIds.push(id);
      await saveCandidate(id, f.oauthCtx(clientA.client_id), {
        summary: `Candidate for backlog task ${i + 1}`,
      });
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

    const t0 = new Date("2026-04-01T10:00:00.000Z");
    const run1 = await f.runReconcilerWith(t0, countedSdk);
    expect(run1.selected).toBe(20);
    expect(run1.updated).toBe(15);
    expect(sdkCalls).toBeLessThan(25);

    const callsAfterRun1 = sdkCalls;
    const run2 = await f.runReconcilerWith(
      new Date(t0.getTime() + 1000),
      countedSdk
    );
    expect(run2.updated).toBe(5);
    expect(sdkCalls - callsAfterRun1).toBeLessThan(15);
    expect(sdkCalls).toBeLessThan(200);

    for (const id of taskIds) {
      expect((await f.getTaskMeta(id)).work?.phase).toBe("collecting");
    }
  }, 60_000);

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

  it("does not take a PAT caller for a person in Lobu Web", async () => {
    const f = await setupWorkspace();
    const taskId = await f.createTask("PAT self-accept task");
    const c1 = await saveCandidate(taskId, f.patCtx());
    await f.runReconciler(T0);

    await executeTool(
      "invoke_view_action",
      {
        view: "task-work",
        action: "accept",
        value: {
          entity_id: taskId,
          set: {
            work_decision: {
              id: "dec-pat",
              action: "accept",
              target_event_id: c1,
              expected_round: 1,
            },
          },
        },
        interaction_id: "pat-click-1",
      },
      TEST_ENV,
      f.patCtx()
    );
    await f.runReconciler(after(60_000));
    expect((await f.getTaskMeta(taskId)).work?.phase).toBe("collecting");
  }, 60_000);

  it("applies the decision the person made, not a task field edited afterwards, and never replays an old one", async () => {
    const f = await setupWorkspace();
    const taskId = await f.createTask("Tampered decision task");
    const clientA = await createTestOAuthClient({ client_name: "Claude Code" });
    const clientB = await createTestOAuthClient({ client_name: "Codex CLI" });
    const c1 = await saveCandidate(taskId, f.oauthCtx(clientA.client_id));
    const c2 = await saveCandidate(taskId, f.oauthCtx(clientB.client_id));
    await f.runReconciler(T0);

    const accept: TaskWorkDecision = {
      id: "dec-human",
      action: "accept",
      target_event_id: c1,
    };
    await clickInWeb(f, taskId, accept);
    const agentSdk = buildClientSDK(f.oauthCtx(clientB.client_id), TEST_ENV);
    await agentSdk.entities.update({
      entity_id: taskId,
      metadata: { work_decision: { ...accept, target_event_id: c2 } },
    });
    await f.runReconciler(after(60_000));
    expect((await f.getTaskMeta(taskId)).work).toMatchObject({
      phase: "accepted",
      accepted_event_id: c1,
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

  it("keeps serving new tasks when older ones can never progress", async () => {
    const f = await setupWorkspace();
    const client = await createTestOAuthClient({ client_name: "Claude Code" });
    const ctx = f.oauthCtx(client.client_id);
    for (let i = 0; i < 16; i++) {
      // Too short to be admitted, so the task never opens.
      await saveCandidate(await f.createTask(`Stuck task ${i + 1}`), ctx, {
        content: "Too short.",
      });
    }
    const taskId = await f.createTask("Healthy task");
    await saveCandidate(taskId, ctx);
    await f.runReconciler(T0);
    expect((await f.getTaskMeta(taskId)).work?.phase).toBe("collecting");
  }, 60_000);

  it("does not let one task's event history hide another task's candidates", async () => {
    const f = await setupWorkspace();
    const client = await createTestOAuthClient({ client_name: "Claude Code" });
    const ctx = f.oauthCtx(client.client_id);
    const noisy = await f.createTask("Noisy task");
    const flood = await saveCandidate(noisy, ctx);
    await getTestDb()`
      INSERT INTO events (entity_ids, origin_id, title, payload_type, payload_text,
        occurred_at, semantic_type, connector_key, metadata, organization_id, client_id, created_by)
      SELECT entity_ids, 'flood-' || n, title, payload_type, payload_text,
        occurred_at, semantic_type, connector_key, metadata, organization_id, client_id, created_by
      FROM events, generate_series(1, 600) n WHERE id = ${flood}
    `;
    const quiet = await f.createTask("Quiet task");
    await saveCandidate(quiet, ctx);
    const other = await createTestOAuthClient({ client_name: "Codex CLI" });
    const second = await saveCandidate(noisy, f.oauthCtx(other.client_id));
    await f.runReconciler(T0);
    expect((await f.getTaskMeta(quiet)).work?.phase).toBe("collecting");
    expect(
      (await f.getTaskMeta(noisy)).work?.candidates.map((c) => c.id)
    ).toEqual([flood, second]);
  }, 60_000);

  it("opens rounds only on critical or high tasks and gives unidentified callers one slot between them", async () => {
    const f = await setupWorkspace();
    const client = await createTestOAuthClient({ client_name: "Claude Code" });
    const low = await f.createTask("Low priority task", { priority: "low" });
    await saveCandidate(low, f.oauthCtx(client.client_id));
    const high = await f.createTask("High priority task");
    const anonymous = await saveCandidate(high, f.patCtx());
    await saveCandidate(high, f.patCtx(f.member.id));
    const named = await saveCandidate(high, f.oauthCtx(client.client_id));
    await f.runReconciler(T0);
    expect((await f.getTaskMeta(low)).work ?? null).toBeNull();
    expect(
      (await f.getTaskMeta(high)).work?.candidates.map((c) => c.id)
    ).toEqual([anonymous, named]);
  }, 60_000);
});
