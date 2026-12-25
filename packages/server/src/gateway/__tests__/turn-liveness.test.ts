/**
 * Integration tests for turn-liveness (#946) against a real Postgres (embedded
 * PG18 in CI). Exercises the durable election marker end to end: arm, discharge,
 * the first-writer-wins election (failTurnIfPending), the deadline sweep +
 * exactly-once, and the
 * globally-unique (deploymentName:messageId) marker key.
 */

import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import {
  AgentErrorCode,
  generateWorkerToken,
  verifyWorkerToken,
} from "@lobu/core";
import { intervals } from "../../config/intervals.js";
import { getDb } from "../../db/client.js";
import { RunsQueue } from "../infrastructure/queue/runs-queue.js";
import {
  armTurnTimeout,
  clearTurnProviderFailed,
  dischargeTurnMarkers,
  extendTurnDeadlines,
  failTurnIfPending,
  markTurnProviderFailed,
  sweepExpiredTurns,
  type TurnRouting,
} from "../orchestration/turn-liveness.js";
import {
  attachFreshRunJobToken,
  listPendingAgentRunInputs,
  recordAgentRunInput,
} from "../orchestration/agent-run-input.js";
import {
  ensureDbForGatewayTests,
  resetTestDatabase,
} from "./helpers/db-setup.js";

const TURN_TIMEOUT_QUEUE = "internal:turn_timeout";

let queue: RunsQueue;

beforeAll(async () => {
  await ensureDbForGatewayTests();
});

beforeEach(async () => {
  await resetTestDatabase();
  queue = new RunsQueue();
  await queue.start();
});

afterEach(async () => {
  await queue.stop();
});

function routing(deploymentName: string, messageId: string): TurnRouting {
  return {
    messageId,
    channelId: "chan",
    conversationId: `conv-${deploymentName}`,
    userId: "user-1",
    platform: "api",
    deploymentName,
  };
}

async function markerCount(deploymentName?: string): Promise<number> {
  const sql = getDb();
  const rows = deploymentName
    ? await sql<{ n: number }>`
        SELECT count(*)::int AS n FROM public.runs
        WHERE queue_name = ${TURN_TIMEOUT_QUEUE}
          AND action_input->>'deploymentName' = ${deploymentName}`
    : await sql<{ n: number }>`
        SELECT count(*)::int AS n FROM public.runs
        WHERE queue_name = ${TURN_TIMEOUT_QUEUE}`;
  return Number(rows[0]?.n ?? 0);
}

async function errorRowCount(): Promise<number> {
  const rows = await getDb()<{ n: number }>`
    SELECT count(*)::int AS n FROM public.runs
    WHERE queue_name = 'thread_response' AND action_input->>'error' IS NOT NULL`;
  return Number(rows[0]?.n ?? 0);
}

/** The `errorCode` on the most recently enqueued terminal error row, if any. */
async function latestErrorCode(): Promise<string | null> {
  const rows = await getDb()<{ code: string | null }>`
    SELECT action_input->>'errorCode' AS code FROM public.runs
    WHERE queue_name = 'thread_response' AND action_input->>'error' IS NOT NULL
    ORDER BY id DESC LIMIT 1`;
  return rows[0]?.code ?? null;
}

async function expireAllMarkers(): Promise<void> {
  await getDb()`
    UPDATE public.runs SET run_at = now() - interval '1 minute'
    WHERE queue_name = ${TURN_TIMEOUT_QUEUE}`;
}

/** Retire one marker the way terminal delivery does. */
function discharge(
  deploymentName: string,
  messageId: string,
  organizationId: string | null = null,
): Promise<number> {
  return getDb().begin((tx) =>
    dischargeTurnMarkers(tx, deploymentName, [messageId], organizationId),
  );
}

async function durableInput(
  deploymentName: string,
  messageId: string,
  organizationId = `org-${deploymentName}`,
) {
  const sql = getDb();
  await sql`
    INSERT INTO public.organization (id, name, slug)
    VALUES (${organizationId}, ${organizationId}, ${organizationId})
    ON CONFLICT (id) DO NOTHING
  `;
  const runs = await sql<{ id: number }>`
    INSERT INTO public.runs (
      organization_id, run_type, status, queue_name, action_input
    ) VALUES (
      ${organizationId}, 'chat_message', 'completed', 'message_queue',
      ${sql.json({ messageId })}
    ) RETURNING id
  `;
  const runId = Number(runs[0]!.id);
  const payload = {
    userId: "user-1",
    conversationId: `conv-${deploymentName}`,
    messageId,
    channelId: "chan",
    agentId: "agent-1",
    organizationId,
    botId: "bot",
    platform: "api",
    messageText: `input-${messageId}`,
    platformMetadata: {},
    agentOptions: {},
    runId,
    runJobToken: generateWorkerToken(
      "user-1",
      `conv-${deploymentName}`,
      deploymentName,
      {
        channelId: "chan",
        agentId: "agent-1",
        organizationId,
        platform: "api",
        responseThreadId: "api:chan:thread-1",
        runId,
        messageId,
        allowedDomains: ["api.example.com"],
        deniedDomains: ["evil.example.com"],
      },
    ),
  };
  await recordAgentRunInput(payload, deploymentName);
  const storedPayload = { ...payload };
  delete storedPayload.runJobToken;
  return { organizationId, payload, storedPayload };
}

describe("turn-liveness", () => {
  test("a queued turn remains live throughout worker admission, then uses the heartbeat deadline", async () => {
    await armTurnTimeout(queue, routing("dep-queued", "m-queued"));
    // A busy worker may claim later than the 60s execution deadline and still
    // be inside the 120s claim horizon the reaper grants a pending
    // agent_turn — and nothing can heartbeat a turn that is not claimed yet,
    // so the marker must survive this age on the arming deadline alone.
    await getDb()`
      UPDATE public.runs SET run_at = run_at - interval '90 seconds'
      WHERE queue_name = ${TURN_TIMEOUT_QUEUE}
    `;
    expect(await sweepExpiredTurns()).toBe(0);
    expect(await markerCount("dep-queued")).toBe(1);

    // The first worker-driven signal collapses the marker to the execution
    // deadline, so the same 90s of silence now lapses it — exactly once.
    await extendTurnDeadlines("dep-queued");
    await getDb()`
      UPDATE public.runs SET run_at = run_at - interval '90 seconds'
      WHERE queue_name = ${TURN_TIMEOUT_QUEUE}
    `;
    expect(await sweepExpiredTurns()).toBe(1);
    expect(await sweepExpiredTurns()).toBe(0);
  });

  test("durable inputs replay while live and complete atomically with the terminal reply", async () => {
    await armTurnTimeout(queue, routing("dep-durable", "m-durable"));
    const { organizationId, storedPayload } = await durableInput(
      "dep-durable",
      "m-durable",
    );

    expect(
      (await listPendingAgentRunInputs("dep-durable")).map(
        (input) => input.payload,
      ),
    ).toEqual([storedPayload]);
    const durableRows = await getDb()<{
      stores_token: boolean;
      stores_timestamp: boolean;
    }>`
      SELECT
        payload ? 'runJobToken' AS stores_token,
        token_claims ? 'timestamp' AS stores_timestamp
      FROM public.agent_run_input
      WHERE organization_id = ${organizationId}
        AND deployment_name = 'dep-durable'
        AND message_id = 'm-durable'
    `;
    expect(durableRows[0]).toEqual({
      stores_token: false,
      stores_timestamp: false,
    });

    // Replay re-mints from the persisted claims — BOTH egress lists must
    // survive the durable round trip, or a replayed run executes with the
    // allowlist but without its deny subtraction.
    const [pending] = await listPendingAgentRunInputs("dep-durable");
    const replayed = attachFreshRunJobToken(pending!);
    const replayedToken = verifyWorkerToken(replayed.runJobToken!);
    expect(replayedToken!.allowedDomains).toEqual(["api.example.com"]);
    expect(replayedToken!.deniedDomains).toEqual(["evil.example.com"]);
    expect(replayedToken!.responseThreadId).toBe("api:chan:thread-1");

    await discharge("dep-durable", "m-durable", organizationId);

    expect(await listPendingAgentRunInputs("dep-durable")).toEqual([]);
    const rows = await getDb()<{
      status: string;
      completed_at: Date | null;
    }>`
      SELECT status, completed_at
      FROM public.agent_run_input
      WHERE organization_id = ${organizationId}
        AND deployment_name = 'dep-durable'
        AND message_id = 'm-durable'
    `;
    expect(rows[0]?.status).toBe("completed");
    expect(rows[0]?.completed_at).toBeTruthy();
  });

  test("scopes identical platform message ids to their deployments", async () => {
    const organizationId = "org-shared-message-id";
    await armTurnTimeout(queue, routing("dep-scope-a", "same-id"));
    await armTurnTimeout(queue, routing("dep-scope-b", "same-id"));
    const a = await durableInput("dep-scope-a", "same-id", organizationId);
    const b = await durableInput("dep-scope-b", "same-id", organizationId);

    expect(
      (await listPendingAgentRunInputs("dep-scope-a")).map(
        (input) => input.payload,
      ),
    ).toEqual([a.storedPayload]);
    expect(
      (await listPendingAgentRunInputs("dep-scope-b")).map(
        (input) => input.payload,
      ),
    ).toEqual([b.storedPayload]);

    await discharge("dep-scope-a", "same-id", organizationId);

    expect(await listPendingAgentRunInputs("dep-scope-a")).toEqual([]);
    expect(
      (await listPendingAgentRunInputs("dep-scope-b")).map(
        (input) => input.payload,
      ),
    ).toEqual([b.storedPayload]);
  });

  test("does not replay an input after its liveness marker terminalizes as an error", async () => {
    await armTurnTimeout(queue, routing("dep-failed-input", "m-failed"));
    await durableInput("dep-failed-input", "m-failed");
    expect(await listPendingAgentRunInputs("dep-failed-input")).toHaveLength(1);

    await failTurnIfPending(
      "dep-failed-input",
      "m-failed",
      AgentErrorCode.WORKER_DIED,
    );

    expect(await listPendingAgentRunInputs("dep-failed-input")).toEqual([]);
  });

  test("arm then discharge: a real reply leaves no marker and no error", async () => {
    await armTurnTimeout(queue, routing("dep-1", "m1"));
    expect(await markerCount("dep-1")).toBe(1);

    await discharge("dep-1", "m1");
    expect(await markerCount("dep-1")).toBe(0);
    expect(await errorRowCount()).toBe(0);
  });

  test("failTurnIfPending emits once when the turn is still owed", async () => {
    await armTurnTimeout(queue, routing("dep-3", "m"));

    expect(await failTurnIfPending("dep-3", "m", AgentErrorCode.WORKER_STARTUP_FAILED)).toBe(true);
    expect(await errorRowCount()).toBe(1);

    // Marker is gone — a second call must not double-signal.
    expect(await failTurnIfPending("dep-3", "m", AgentErrorCode.WORKER_STARTUP_FAILED)).toBe(false);
    expect(await errorRowCount()).toBe(1);
  });

  test("failTurnIfPending does NOT double-signal when a worker already replied", async () => {
    await armTurnTimeout(queue, routing("dep-4", "m"));
    // Worker raced a real terminal reply → marker discharged.
    await discharge("dep-4", "m");

    expect(await failTurnIfPending("dep-4", "m", AgentErrorCode.WORKER_STARTUP_FAILED)).toBe(false);
    expect(await errorRowCount()).toBe(0);
  });

  test("sweep tags its terminal error WORKER_UNRESPONSIVE so it renders via the catalog", async () => {
    await armTurnTimeout(queue, routing("dep-code", "m"));
    await expireAllMarkers();

    expect(await sweepExpiredTurns()).toBe(1);
    expect(await errorRowCount()).toBe(1);
    // The whole point: instead of a hardcoded "stopped responding" string with
    // no code, the sweep now carries a code the gateway renderers turn into a
    // proper message (and, where resolvable, a CTA).
    expect(await latestErrorCode()).toBe("WORKER_UNRESPONSIVE");
  });

  test("sweep fails lapsed turns (hung/pod-death) exactly once", async () => {
    await armTurnTimeout(queue, routing("dep-6", "m"));
    await expireAllMarkers();

    expect(await sweepExpiredTurns()).toBe(1);
    expect(await markerCount("dep-6")).toBe(0);
    expect(await errorRowCount()).toBe(1);

    expect(await sweepExpiredTurns()).toBe(0);
    expect(await errorRowCount()).toBe(1);
  });

  test("a live worker's heartbeat extends the deadline (sweep does not fire)", async () => {
    await armTurnTimeout(queue, routing("dep-7", "m"));
    await expireAllMarkers(); // simulate the deadline having lapsed

    await extendTurnDeadlines("dep-7"); // heartbeat pushes it forward

    expect(await sweepExpiredTurns()).toBe(0);
    expect(await markerCount("dep-7")).toBe(1);
    expect(await errorRowCount()).toBe(0);
  });

  test("PF1: after a terminal provider answer the heartbeat NO LONGER extends, so the sweep fires", async () => {
    // The prod hang, in one test. A turn wedged after a 429 keeps emitting its
    // 20s status_update (an unconditional setInterval — alive, not progressing),
    // and that heartbeat used to renew the deadline forever, so the backstop for
    // "alive, never replies" could never fire. Reproduced live: 240s and 12
    // heartbeats after a single 429, still no terminal event.
    await armTurnTimeout(queue, routing("dep-pf1", "m"));
    await markTurnProviderFailed(
      "dep-pf1",
      AgentErrorCode.PROVIDER_QUOTA_EXHAUSTED,
      "qwen: HTTP 429 — PROVIDER_QUOTA_EXHAUSTED",
      429
    );
    await expireAllMarkers();

    await extendTurnDeadlines("dep-pf1"); // the wedged worker's heartbeat

    // Contrast with "a live worker's heartbeat extends the deadline" above,
    // which is byte-identical except for the mark — there the sweep returns 0.
    expect(await sweepExpiredTurns()).toBe(1);
    expect(await markerCount("dep-pf1")).toBe(0);
    expect(await errorRowCount()).toBe(1);
    // And the client is told the PROVIDER failed — not the generic
    // WORKER_UNRESPONSIVE, which would point the operator at the wrong system.
    expect(await latestErrorCode()).toBe("PROVIDER_QUOTA_EXHAUSTED");
  });

  test("PF2: a provider recovery clears the flag and extension resumes", async () => {
    // Why the fix withdraws the EXTENSION instead of killing the turn: the SDK
    // retries (maxRetries 2, honouring Retry-After), so a 429 followed by a
    // successful retry must leave the turn alive.
    await armTurnTimeout(queue, routing("dep-pf2", "m"));
    await markTurnProviderFailed(
      "dep-pf2",
      AgentErrorCode.PROVIDER_QUOTA_EXHAUSTED,
      "qwen: HTTP 429 — PROVIDER_QUOTA_EXHAUSTED",
      429
    );
    await clearTurnProviderFailed("dep-pf2"); // next proxied 2xx
    await expireAllMarkers();

    await extendTurnDeadlines("dep-pf2");

    expect(await sweepExpiredTurns()).toBe(0);
    expect(await markerCount("dep-pf2")).toBe(1);
    expect(await errorRowCount()).toBe(0);
  });

  test("PF3: the flag is scoped to its own deployment", async () => {
    await armTurnTimeout(queue, routing("dep-pf3a", "m"));
    await armTurnTimeout(queue, routing("dep-pf3b", "m"));
    await markTurnProviderFailed(
      "dep-pf3a",
      AgentErrorCode.PROVIDER_QUOTA_EXHAUSTED,
      "qwen: HTTP 429 — PROVIDER_QUOTA_EXHAUSTED",
      429
    );
    await expireAllMarkers();

    await extendTurnDeadlines("dep-pf3a");
    await extendTurnDeadlines("dep-pf3b");

    // Only the flagged deployment lapses; the healthy neighbour keeps running.
    expect(await sweepExpiredTurns()).toBe(1);
    expect(await markerCount("dep-pf3a")).toBe(0);
    expect(await markerCount("dep-pf3b")).toBe(1);
  });

  test("PF4: the reason is recorded on the marker for diagnosis", async () => {
    await armTurnTimeout(queue, routing("dep-pf4", "m"));
    await markTurnProviderFailed(
      "dep-pf4",
      AgentErrorCode.PROVIDER_QUOTA_EXHAUSTED,
      "qwen: HTTP 429 — PROVIDER_QUOTA_EXHAUSTED",
      429
    );

    const rows = (await getDb()`
      SELECT action_input->>'providerFailedReason' AS reason,
             action_input->>'providerFailedCode' AS code,
             action_input->>'providerFailed' AS flag
      FROM public.runs
      WHERE queue_name = ${TURN_TIMEOUT_QUEUE}
        AND action_input->>'deploymentName' = 'dep-pf4'
    `) as Array<{ reason: string | null; code: string | null; flag: string | null }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.flag).toBe("true");
    expect(rows[0]?.code).toBe("PROVIDER_QUOTA_EXHAUSTED");
    expect(rows[0]?.reason).toBe("qwen: HTTP 429 — PROVIDER_QUOTA_EXHAUSTED");
  });

  test("PF5: a provider failure caps a longer backstop deadline at the execution window", async () => {
    // The isolate lane's heartbeat keeps its marker on the long reaper-backstop
    // deadline (`extendHeartbeatedTurnMarker`). A wedged provider-failed turn
    // must still be told within one execution window, not that whole horizon.
    await armTurnTimeout(queue, routing("dep-pf5", "m"));
    await markTurnProviderFailed(
      "dep-pf5",
      AgentErrorCode.PROVIDER_QUOTA_EXHAUSTED,
      "qwen: HTTP 429 — PROVIDER_QUOTA_EXHAUSTED",
      429
    );
    const rows = (await getDb()`
      SELECT EXTRACT(EPOCH FROM (run_at - now()))::int AS left
      FROM public.runs
      WHERE queue_name = ${TURN_TIMEOUT_QUEUE}
        AND action_input->>'deploymentName' = 'dep-pf5'
    `) as Array<{ left: number }>;
    expect(Number(rows[0]?.left)).toBeLessThanOrEqual(
      Math.ceil(intervals.turnDefaultDeadlineMs / 1000)
    );
  });

  test("marker key is globally unique: same messageId in two deployments is isolated", async () => {
    await armTurnTimeout(queue, routing("dep-A", "same"));
    await armTurnTimeout(queue, routing("dep-B", "same"));
    expect(await markerCount()).toBe(2);

    // Discharging one conversation must not touch the other's marker.
    await discharge("dep-A", "same");
    expect(await markerCount("dep-A")).toBe(0);
    expect(await markerCount("dep-B")).toBe(1);
  });
});
