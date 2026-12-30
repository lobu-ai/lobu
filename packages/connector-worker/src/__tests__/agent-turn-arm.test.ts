/**
 * The daemon arm for an agent turn.
 *
 * The run is ALREADY CLAIMED by the time this arm sees it, so the property
 * under test is that every outcome is submitted to `/complete-agent-turn`.
 * Delivery retries preserve that outcome; exhausting them must not turn a
 * completed turn into a failure or replace a failure's execution evidence.
 */
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { fileURLToPath } from "node:url";
import * as tracing from "@lobu/core";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node";
import {
  type AgentTurnPollPayload,
  type PollResponse,
  TURN_DELTA_MAX_CHARS,
  TURN_TOOL_EVENT_QUEUE_MAX,
} from "@lobu/core/contracts/worker/protocol";
import { executeAgentTurnRun } from "../daemon/agent-turn.js";
import { DEFAULT_CONFIG, executeRun, type ExecutorConfig } from "../daemon/executor.js";
import type {
  ExecutionHooks,
  ExecutorJob,
  ExecutorResult,
  SyncExecutor,
} from "../executor/interface.js";
import {
  type CompleteAgentTurnRequest,
  WorkerDecodeError,
  WorkerHttpError,
} from "../daemon/client.js";

const WORKER_ID = "fleet-test-worker";
const SESSION_JSONL = [
  { type: "session", version: 3, id: "native-session", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/workspace" },
  { type: "message", id: "user-1", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", message: { role: "user", content: "hello", timestamp: 1 } },
  { type: "message", id: "answer-1", parentId: "user-1", timestamp: "2026-01-01T00:00:01.000Z", message: { role: "assistant", content: [{ type: "text", text: "hi" }], timestamp: 2 } },
  { type: "custom", id: "flush-1", parentId: "answer-1", timestamp: "2026-01-01T00:00:02.000Z", customType: "lobu.memory_flush_state", data: { compactionCount: 0, outcome: "no_reply" } },
  { type: "compaction", id: "compact-1", parentId: "flush-1", timestamp: "2026-01-01T00:00:03.000Z", firstKeptEntryId: "user-1", summary: "Greeted the user.", tokensBefore: 10, details: { readFiles: ["a.txt"], modifiedFiles: [] } },
].map((entry) => JSON.stringify(entry)).join("\n") + "\n";

/**
 * The heartbeat interval a fleet worker actually runs with. Read from the
 * shipped default rather than restated, because the streaming regression this
 * pins was invisible precisely to tests that overrode it.
 */
const PRODUCTION_HEARTBEAT_MS = DEFAULT_CONFIG.heartbeatIntervalMs;

interface Reported {
  calls: CompleteAgentTurnRequest[];
}

/** One heartbeat the arm sent, and what it carried. */
interface HeartbeatCall {
  turnDelta?: { text: string; sequence: number };
  toolEvents?: Array<{ tool_call_id: string; name: string; is_error: boolean; output: string }>;
}

/**
 * How the fake gateway answers a delta batch.
 *
 * The arm retires a batch only on an ack naming ITS sequence, and retires
 * tool traces only on `turn_tool_ack`, so this is the knob every streaming
 * test turns: `ack` is the healthy gateway (acknowledging whatever the beat
 * carried), `silent` is one that published nothing it will admit to, `throw`
 * is one that is down.
 */
type DeltaAck = "ack" | "silent" | "throw";

/**
 * The narrow slice of `ExecutorClient` this arm touches. Typed through
 * `unknown` rather than stubbing the whole client: what matters is which
 * endpoint gets called with what, not the transport.
 */
function fakeClient(
  reported: Reported,
  beats?: HeartbeatCall[],
  ackMode: DeltaAck | ((beat: number) => DeltaAck) = "ack"
) {
  let beatCount = 0;
  return {
    id: WORKER_ID,
    heartbeat: async (
      _runId: number,
      _progress?: unknown,
      _agentSession?: unknown,
      turnDelta?: { text: string; sequence: number },
      toolEvents?: Array<{ tool_call_id: string; name: string; is_error: boolean; output: string }>
    ) => {
      beats?.push({ turnDelta, toolEvents });
      const mode = typeof ackMode === "function" ? ackMode(beatCount) : ackMode;
      beatCount += 1;
      if (mode === "throw") throw new Error("gateway unreachable");
      if (mode === "silent") return { continue: true };
      // The healthy gateway acknowledges whatever the beat carried: the
      // delta by sequence, the traces by count. A beat that carried neither
      // acknowledges nothing — liveness success never retires evidence.
      if (!turnDelta && !toolEvents) return { continue: true };
      return {
        continue: true,
        ...(turnDelta ? { turn_delta_ack: { sequence: turnDelta.sequence, published: true } } : {}),
        ...(toolEvents ? { turn_tool_ack: { received: toolEvents.length } } : {}),
      };
    },
    completeAgentTurn: async (req: CompleteAgentTurnRequest) => {
      reported.calls.push(req);
      return { ok: true as const, status: req.status };
    },
  };
}

/** Everything the client would have appended, in beat order. */
function reconstruct(beats: HeartbeatCall[]): string {
  return beats.map((beat) => beat.turnDelta?.text ?? "").join("");
}

function turnJob(overrides: Record<string, unknown> = {}): PollResponse {
  return {
    run_id: 4242,
    run_type: "agent_turn",
    credentials: { provider: "anthropic", accessToken: "lobu_secret_placeholder" },
    payload: {
      turn: {
        agent_id: "agent-under-test",
        conversation_id: "conv-1",
        message_id: "msg-1",
        message_text: "hello",
        system_prompt: "be brief",
        session_jsonl: SESSION_JSONL,
      consumed_inputs: [],
        provider: {
          api: "anthropic-messages",
          provider: "anthropic",
          model_id: "claude-test",
          base_url: "https://gateway.test.invalid/api/proxy/anthropic",
        },
        allowed_hosts: ["gateway.test.invalid"],
      },
    },
    ...overrides,
  } as unknown as PollResponse;
}

function cfgWith(executor: SyncExecutor | undefined): ExecutorConfig {
  return {
    // Long enough that no heartbeat fires inside a test.
    heartbeatIntervalMs: 60_000,
    generateEmbeddings: false,
    timeoutMs: 30_000,
    ...(executor ? { executor } : {}),
  };
}

function executorReturning(result: ExecutorResult): SyncExecutor {
  return {
    execute: async (_code: string, _job: ExecutorJob, _hooks?: ExecutionHooks) => result,
  };
}

describe("executeAgentTurnRun", () => {
  test("reports the native session the guest produced without reconstructing entries", async () => {
    const reported: Reported = { calls: [] };
    const executor = executorReturning({
      mode: "agent_turn",
      turn: {
        text: "hi",
        stopReason: "stop",
        usage: { input: 3, output: 1 },
        consumedInputs: [], sessionJsonl: SESSION_JSONL,
      },
    });

    const outcome = await executeAgentTurnRun(
      fakeClient(reported) as never,
      turnJob(),
      {},
      cfgWith(executor)
    );

    expect(outcome.error).toBeUndefined();
    expect(reported.calls).toHaveLength(1);
    expect(reported.calls[0]).toEqual({
      run_id: 4242,
      worker_id: WORKER_ID,
      turn_credential: "lobu_secret_placeholder",
      status: "completed",
      text: "hi",
      stop_reason: "stop",
      usage: { input: 3, output: 1 },
      exit_reason: "ok",
      session_jsonl: SESSION_JSONL,
      consumed_inputs: [],
    });
  });

  test("hands the guest the job the gateway described, and only its allowed hosts", async () => {
    const reported: Reported = { calls: [] };
    let seen: ExecutorJob | undefined;
    const executor: SyncExecutor = {
      execute: async (_code, job) => {
        seen = job;
        return {
          mode: "agent_turn",
          turn: { text: "", stopReason: "stop", usage: null, consumedInputs: [], sessionJsonl: SESSION_JSONL },
        };
      },
    };

    const job = turnJob();
    (job.payload as AgentTurnPollPayload).turn.effort = "medium";
    await executeAgentTurnRun(fakeClient(reported) as never, job, {}, cfgWith(executor));

    expect(seen?.mode).toBe("agent_turn");
    if (seen?.mode !== "agent_turn") throw new Error("expected an agent_turn job");
    expect(seen.turn.provider).toEqual({
      api: "anthropic-messages",
      provider: "anthropic",
      modelId: "claude-test",
      baseUrl: "https://gateway.test.invalid/api/proxy/anthropic",
    });
    expect(seen.turn.sessionJsonl).toBe(SESSION_JSONL);
    expect(seen.turn.systemPrompt).toBe("be brief");
    expect(seen.turn.effort).toBe("medium");
    expect(seen.turn.userMessage).toBe("hello");
    // A turn without tools reaches the guest without a manifest, not with an
    // empty one: the guest builds its tool list off the field's presence.
    expect(seen.turn.tools).toBeUndefined();
    // The provider key never appears on the turn: it rides `credentials`, and
    // the host swaps a vault placeholder over it before the guest sees it.
    expect(seen.turn.provider.apiKey).toBeUndefined();
    expect(seen.credentials?.accessToken).toBe("lobu_secret_placeholder");
  });

  // The guest cannot re-derive this: pi-ai infers upstream capabilities from
  // `baseUrl`, which on this lane is the proxy. The gateway resolved them, so
  // the arm has to carry them across unchanged.
  test("carries the gateway's provider compat through to the guest", async () => {
    const job = turnJob();
    const turn = (job.payload as { turn: { provider: Record<string, unknown> } }).turn;
    turn.provider.compat = { supportsStore: false };
    let seen: ExecutorJob | undefined;
    const executor: SyncExecutor = {
      execute: async (_code, input) => {
        seen = input;
        return {
          mode: "agent_turn",
          turn: { text: "", stopReason: "stop", usage: null, consumedInputs: [], sessionJsonl: SESSION_JSONL },
        };
      },
    };

    await executeAgentTurnRun(fakeClient({ calls: [] }) as never, job, {}, cfgWith(executor));

    if (seen?.mode !== "agent_turn") throw new Error("expected an agent_turn job");
    expect(seen.turn.provider.compat).toEqual({ supportsStore: false });
  });

  test("hands the guest the tool manifest in the guest's own shape", async () => {
    const reported: Reported = { calls: [] };
    let seen: ExecutorJob | undefined;
    const executor: SyncExecutor = {
      execute: async (_code, job) => {
        seen = job;
        return {
          mode: "agent_turn",
          turn: { text: "", stopReason: "stop", usage: null, consumedInputs: [], sessionJsonl: SESSION_JSONL },
        };
      },
    };
    const job = turnJob();
    (job.payload as { turn: Record<string, unknown> }).turn.tools = {
      gateway_url: "https://gateway.test.invalid/lobu",
      definitions: [
        {
          mcp_id: "lobu-memory",
          name: "query_sdk",
          description: "Read data",
          input_schema: { type: "object", properties: { code: { type: "string" } } },
        },
      ],
      builtin: ["bash", "read"],
    };

    await executeAgentTurnRun(fakeClient(reported) as never, job, {}, cfgWith(executor));

    if (seen?.mode !== "agent_turn") throw new Error("expected an agent_turn job");
    expect(seen.turn.tools).toEqual({
      gatewayUrl: "https://gateway.test.invalid/lobu",
      definitions: [
        {
          mcpId: "lobu-memory",
          name: "query_sdk",
          description: "Read data",
          inputSchema: { type: "object", properties: { code: { type: "string" } } },
        },
      ],
      builtin: ["bash", "read"],
    });
  });

  test("hands the guest the turn's attachments, and the model's own modalities, in the guest's shape", async () => {
    const reported: Reported = { calls: [] };
    let seen: ExecutorJob | undefined;
    const executor: SyncExecutor = {
      execute: async (_code, job) => {
        seen = job;
        return {
          mode: "agent_turn",
          turn: { text: "", stopReason: "stop", usage: null, consumedInputs: [], sessionJsonl: SESSION_JSONL },
        };
      },
    };
    const job = turnJob();
    const turn = (job.payload as { turn: Record<string, unknown> }).turn;
    turn.message_images = [{ mime_type: "image/png", data: "aGVsbG8=" }];
    turn.message_files = [{
      name: "report.zip",
      mime_type: "application/zip",
      size: 2048,
      data: "UEsDBA==",
    }];
    turn.skills = [{ name: "triage", content: "# Triage" }];
    (turn.provider as Record<string, unknown>).input = ["text", "image"];

    await executeAgentTurnRun(fakeClient(reported) as never, job, {}, cfgWith(executor));

    if (seen?.mode !== "agent_turn") throw new Error("expected an agent_turn job");
    expect(seen.turn.images).toEqual([{ mimeType: "image/png", data: "aGVsbG8=" }]);
    expect(seen.turn.files).toEqual([{
      name: "report.zip",
      mimeType: "application/zip",
      size: 2048,
      data: "UEsDBA==",
    }]);
    expect(seen.turn.skills).toEqual([{ name: "triage", content: "# Triage" }]);
    expect(seen.turn.provider.input).toEqual(["text", "image"]);
  });

  // isolated-vm loads under Node only, so this one runs there.
  test("gives the agent the text of its PDF attachments", async () => {
    const fixture = fileURLToPath(new URL("./fixtures/agent-pdf-isolate.fixture.ts", import.meta.url));
    const child = Bun.spawn(["node", "--import", "tsx", "--test", fixture], {
      env: { PATH: process.env.PATH, TSX_TSCONFIG_PATH: fileURLToPath(new URL("../../tsconfig.json", import.meta.url)) },
      stdout: "pipe", stderr: "pipe",
    });
    const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    expect({ exitCode, stdout: exitCode ? stdout : "" }).toEqual({ exitCode: 0, stdout: "" });
    expect(stdout).toContain("pass 4");
  }, 30_000);

  /**
   * The media tools and the memory hooks cross the same wire the gateway tools
   * do: names only for the tools, and two ids for the hooks. What is pinned
   * here is the MAPPING — snake_case envelope in, camelCase guest input out —
   * and the rule that the conversation travels with EITHER tool family, not
   * just the gateway one.
   */
  test("maps the media tools and the memory hooks onto the guest input", async () => {
    const reported: Reported = { calls: [] };
    let seen: ExecutorJob | undefined;
    const executor: SyncExecutor = {
      execute: async (_code, job) => {
        seen = job;
        return {
          mode: "agent_turn",
          turn: { text: "", stopReason: "stop", usage: null, consumedInputs: [], sessionJsonl: SESSION_JSONL },
        };
      },
    };
    const job = turnJob();
    const turn = (job.payload as { turn: Record<string, unknown> }).turn;
    turn.message_images = [{ mime_type: "image/png", data: "aGVsbG8=" }];
    turn.message_files = [{
      name: "report.zip",
      mime_type: "application/zip",
      size: 2048,
      data: "UEsDBA==",
    }];
    (turn.provider as Record<string, unknown>).input = ["text", "image"];
    turn.tools = {
      gateway_url: "https://gateway.test.invalid/lobu",
      definitions: [],
      builtin: ["bash"],
      media: ["upload_file", "generate_image", "generate_audio"],
      conversation: { channel_id: "C1", conversation_id: "conv-1", platform: "slack" },
    };
    turn.memory = { mcp_id: "lobu", agent_id: "agent-under-test" };

    await executeAgentTurnRun(fakeClient(reported) as never, job, {}, cfgWith(executor));

    if (seen?.mode !== "agent_turn") throw new Error("expected an agent_turn job");
    expect(seen.turn.images).toEqual([{ mimeType: "image/png", data: "aGVsbG8=" }]);
    expect(seen.turn.files).toEqual([{
      name: "report.zip",
      mimeType: "application/zip",
      size: 2048,
      data: "UEsDBA==",
    }]);
    expect(seen.turn.provider.input).toEqual(["text", "image"]);
    expect(seen.turn.tools).toEqual({
      gatewayUrl: "https://gateway.test.invalid/lobu",
      definitions: [],
      builtin: ["bash"],
      media: ["upload_file", "generate_image", "generate_audio"],
      // Carried even though this turn has no GATEWAY tools: the media tools
      // address a conversation too, and the guest must never infer routing.
      conversation: { channelId: "C1", conversationId: "conv-1", platform: "slack" },
    });
    expect(seen.turn.memory).toEqual({ mcpId: "lobu", agentId: "agent-under-test" });
  });

  test("drops the media names when the envelope carries no conversation to post into", async () => {
    const reported: Reported = { calls: [] };
    let seen: ExecutorJob | undefined;
    const executor: SyncExecutor = {
      execute: async (_code, job) => {
        seen = job;
        return {
          mode: "agent_turn",
          turn: { text: "", stopReason: "stop", usage: null, consumedInputs: [], sessionJsonl: SESSION_JSONL },
        };
      },
    };

    await executeAgentTurnRun(fakeClient(reported) as never, turnJob(), {}, cfgWith(executor));

    if (seen?.mode !== "agent_turn") throw new Error("expected an agent_turn job");
    // Absent, not empty: the guest's own default for `input` is text-only, and
    // an empty images array would read as "resolved to nothing" rather than
    // "there were none".
    expect("images" in seen.turn).toBe(false);
    expect("files" in seen.turn).toBe(false);
    expect("input" in seen.turn.provider).toBe(false);
    const job = turnJob();
    (job.payload as { turn: Record<string, unknown> }).turn.tools = {
      gateway_url: "https://gateway.test.invalid/lobu",
      definitions: [],
      media: ["upload_file"],
    };

    await executeAgentTurnRun(fakeClient(reported) as never, job, {}, cfgWith(executor));

    if (seen?.mode !== "agent_turn") throw new Error("expected an agent_turn job");
    expect(seen.turn.tools).toEqual({
      gatewayUrl: "https://gateway.test.invalid/lobu",
      definitions: [],
    });
  });

  test("a turn with no memory field reaches the guest without one", async () => {
    const reported: Reported = { calls: [] };
    let seen: ExecutorJob | undefined;
    const executor: SyncExecutor = {
      execute: async (_code, job) => {
        seen = job;
        return {
          mode: "agent_turn",
          turn: { text: "", stopReason: "stop", usage: null, consumedInputs: [], sessionJsonl: SESSION_JSONL },
        };
      },
    };
    await executeAgentTurnRun(fakeClient(reported) as never, turnJob(), {}, cfgWith(executor));
    if (seen?.mode !== "agent_turn") throw new Error("expected an agent_turn job");
    expect("memory" in seen.turn).toBe(false);
  });

  test("reports a guest failure instead of returning it, because the run is claimed", async () => {
    const reported: Reported = { calls: [] };
    const executor: SyncExecutor = {
      execute: async () => {
        throw new Error("the isolate ran out of memory");
      },
    };

    const outcome = await executeAgentTurnRun(
      fakeClient(reported) as never,
      turnJob(),
      {},
      cfgWith(executor)
    );

    expect(outcome.error).toBe("the isolate ran out of memory");
    expect(reported.calls).toEqual([
      {
        run_id: 4242,
        worker_id: WORKER_ID,
        turn_credential: "lobu_secret_placeholder",
        status: "failed",
        error: "the isolate ran out of memory",
        exit_reason: "error_message",
      },
    ]);
  });

  test("reports a turn that arrived without its provider credential", async () => {
    const reported: Reported = { calls: [] };
    const outcome = await executeAgentTurnRun(
      fakeClient(reported) as never,
      turnJob({ credentials: null }),
      {},
      cfgWith(executorReturning({ mode: "webhook_unregister" }))
    );

    expect(outcome.error).toBe("agent turn run arrived without its provider credential");
    expect(reported.calls).toHaveLength(1);
    expect(reported.calls[0]?.status).toBe("failed");
  });

  test("reports a payload that is not a turn", async () => {
    const reported: Reported = { calls: [] };
    const outcome = await executeAgentTurnRun(
      fakeClient(reported) as never,
      turnJob({ payload: { chat: {} } }),
      {},
      cfgWith(executorReturning({ mode: "webhook_unregister" }))
    );

    expect(outcome.error).toBe("agent turn run received a non-turn payload envelope");
    expect(reported.calls).toHaveLength(1);
    expect(reported.calls[0]?.status).toBe("failed");
  });

  test("reports a result of the wrong mode rather than completing the turn", async () => {
    const reported: Reported = { calls: [] };
    const outcome = await executeAgentTurnRun(
      fakeClient(reported) as never,
      turnJob(),
      {},
      cfgWith(executorReturning({ mode: "action", output: {} }))
    );

    expect(outcome.error).toBe("agent turn produced a action result");
    expect(reported.calls[0]?.status).toBe("failed");
  });

  test("beats while the turn runs so the stale-run reaper leaves it alone", async () => {
    const reported: Reported = { calls: [] };
    const beats: number[] = [];
    const client = {
      ...fakeClient(reported),
      heartbeat: async (runId: number) => {
        beats.push(runId);
      },
    };
    let release: (() => void) | undefined;
    const executor: SyncExecutor = {
      execute: async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return {
          mode: "agent_turn",
          turn: { text: "", stopReason: "stop", usage: null, consumedInputs: [], sessionJsonl: SESSION_JSONL },
        };
      },
    };

    const running = executeAgentTurnRun(client as never, turnJob(), {}, {
      ...cfgWith(executor),
      heartbeatIntervalMs: 5,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(beats.length).toBeGreaterThan(0);
    expect(beats.every((id) => id === 4242)).toBe(true);

    release?.();
    await running;
    // The interval is cleared on the way out, so a finished turn stops beating
    // and a crashed worker's row really does go stale.
    const settled = beats.length;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(beats.length).toBe(settled);
  });
});

describe("executeAgentTurnRun cancellation", () => {
  /**
   * The gateway's heartbeat answer is its only way to reach a turn in flight.
   * `continue: false` means a human cancelled: the arm aborts the executor's
   * signal so the guest is torn down and the model stops mid-turn, instead of
   * spending the rest of the wall clock on an answer nobody will read.
   */
  test("stops the guest when the heartbeat says the human cancelled", async () => {
    const reported: Reported = { calls: [] };
    const client = {
      ...fakeClient(reported),
      heartbeat: async () => ({ continue: false, stop_reason: "cancelled" as const }),
    };
    let aborted = false;
    const executor: SyncExecutor = {
      execute: async (_code, _job, hooks) => {
        // The real executor terminates the guest on this signal and rejects.
        await new Promise<void>((resolve, reject) => {
          const signal = hooks?.signal;
          if (!signal) return reject(new Error("the arm passed no abort signal"));
          signal.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("the run was cancelled"));
          });
          setTimeout(resolve, 2_000);
        });
        return { mode: "agent_turn", turn: { text: "never", stopReason: "stop", usage: null, consumedInputs: [], sessionJsonl: SESSION_JSONL } };
      },
    };

    const started = Date.now();
    const outcome = await executeAgentTurnRun(client as never, turnJob(), {}, {
      ...cfgWith(executor),
      heartbeatIntervalMs: 5,
    });
    expect(aborted).toBe(true);
    // Well inside the executor's own 2s: the cancel, not the timer, ended it.
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(outcome.itemsCollected).toBe(0);
    // The arm reports the failure it saw; the server has already written the
    // run as cancelled, so this completion is fenced out there.
    expect(reported.calls[0]?.status).toBe("failed");
  });

  test("stops the guest when a beat is refused because this attempt no longer owns the run", async () => {
    const reported: Reported = { calls: [] };
    const sentCredentials: Array<string | undefined> = [];
    const client = {
      ...fakeClient(reported),
      heartbeat: async (...args: unknown[]) => {
        sentCredentials.push(args[5] as string | undefined);
        throw new WorkerHttpError(409, "/api/workers/heartbeat", "This agent turn attempt no longer owns the run");
      },
    };
    let aborted = false;
    const executor: SyncExecutor = {
      execute: async (_code, _job, hooks) => {
        await new Promise<void>((resolve, reject) => {
          const signal = hooks?.signal;
          if (!signal) return reject(new Error("the arm passed no abort signal"));
          signal.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("the run was superseded"));
          });
          setTimeout(resolve, 2_000);
        });
        return { mode: "agent_turn", turn: { text: "never", stopReason: "stop", usage: null, consumedInputs: [], sessionJsonl: SESSION_JSONL } };
      },
    };

    const started = Date.now();
    await executeAgentTurnRun(client as never, turnJob(), {}, { ...cfgWith(executor), heartbeatIntervalMs: 5 });
    expect(aborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(1_500);
    // Every beat names the attempt it speaks for: the credential it was claimed with.
    expect(sentCredentials.length).toBeGreaterThan(0);
    expect(sentCredentials.every((credential) => credential === "lobu_secret_placeholder")).toBe(true);
    expect(reported.calls[0]).toMatchObject({ status: "failed", turn_credential: "lobu_secret_placeholder" });
  });

  test("leaves a healthy turn alone", async () => {
    const reported: Reported = { calls: [] };
    let sawSignal: AbortSignal | undefined;
    const executor: SyncExecutor = {
      execute: async (_code, _job, hooks) => {
        sawSignal = hooks?.signal;
        await new Promise((resolve) => setTimeout(resolve, 30));
        return { mode: "agent_turn", turn: { text: "done", stopReason: "stop", usage: null, consumedInputs: [], sessionJsonl: SESSION_JSONL } };
      },
    };
    await executeAgentTurnRun(fakeClient(reported) as never, turnJob(), {}, {
      ...cfgWith(executor),
      heartbeatIntervalMs: 5,
    });
    expect(sawSignal?.aborted).toBe(false);
    expect(reported.calls[0]?.status).toBe("completed");
  });
});

describe("executeAgentTurnRun steering", () => {
  test("bounds unique input offers across changing heartbeat batches", async () => {
    const reported: Reported = { calls: [] };
    let batch = 0;
    let taken: unknown[] = [];
    const client = { ...fakeClient(reported), heartbeat: async () => ({ continue: true,
      steer: Array.from({ length: 32 }, (_, index) => ({ run_id: ++batch * 100 + index, message_id: `input-${batch}`, text: 'queued text' })),
    }) };
    const executor: SyncExecutor = { execute: async (_code, _job, hooks) => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      taken = [...hooks!.takeSteering!()];
      return { mode: 'agent_turn', turn: { text: '', stopReason: 'stop', usage: null, sessionJsonl: SESSION_JSONL, consumedInputs: [] } };
    } };
    await executeAgentTurnRun(client as never, turnJob(), {}, { ...cfgWith(executor), heartbeatIntervalMs: 5 });
    expect(batch).toBeGreaterThan(32);
    expect(taken).toHaveLength(32);
    expect(reported.calls[0].consumed_inputs).toEqual([]);
  });

  test("queues what the heartbeat carries and hands it to the guest once, in order", async () => {
    const reported: Reported = { calls: [] };
    let beat = 0;
    const client = {
      ...fakeClient(reported),
      heartbeat: async () => {
        beat += 1;
        // The server repeats pending inputs, including ones the guest already took.
        if (beat === 1) return { continue: true, steer: [{ run_id: 2, message_id: "m-2", text: "also check companies" }] };
        if (beat >= 2) return { continue: true, steer: [{ run_id: 2, message_id: "m-2", text: "also check companies" }, { run_id: 3, message_id: "m-3", text: "and people" }] };
        return { continue: true };
      },
    };
    const taken: unknown[] = [];
    const executor: SyncExecutor = {
      execute: async (_code, _job, hooks) => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        taken.push(hooks?.takeSteering?.() ?? null);
        taken.push(hooks?.takeSteering?.() ?? null);
        return { mode: "agent_turn", turn: { text: "done", stopReason: "stop", usage: null, consumedInputs: [], sessionJsonl: SESSION_JSONL } };
      },
    };
    await executeAgentTurnRun(client as never, turnJob(), {}, { ...cfgWith(executor), heartbeatIntervalMs: 5 });
    expect(taken[0]).toEqual([
      { runId: 2, messageId: "m-2", text: "also check companies" },
      { runId: 3, messageId: "m-3", text: "and people" },
    ]);
    // Taken means taken: a second ask is empty.
    expect(taken[1]).toEqual([]);
    expect(reported.calls[0]?.status).toBe("completed");
  });
});

describe("executeAgentTurnRun remote runtime", () => {
  test.each(["", "/", "///"])("posts a guest bash command with the turn token (gateway suffix %j)", async (suffix) => {
    const reported: Reported = { calls: [] };
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify({ stdout: "ok\n", exitCode: 0, sandbox: { packages: { failed: [] } } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    try {
      let result: unknown;
      const executor: SyncExecutor = {
        execute: async (_code, _job, hooks) => {
          result = await hooks?.onRuntimeExec?.({ command: "uname -a", timeoutMs: 5_000 });
          return { mode: "agent_turn", turn: { text: "done", stopReason: "stop", usage: null, consumedInputs: [], sessionJsonl: SESSION_JSONL } };
        },
      };
      const job = turnJob();
      const turn = (job.payload as { turn: Record<string, unknown> }).turn;
      turn.tools = { gateway_url: `http://gateway.test/lobu${suffix}`, definitions: [], remote_runtime: { provider_id: "vercel" } };
      await executeAgentTurnRun(fakeClient(reported) as never, job, {}, cfgWith(executor));
      expect(seen).toHaveLength(1);
      expect(seen[0]?.url).toBe("http://gateway.test/lobu/internal/runtime/exec");
      const headers = seen[0]?.init.headers as Record<string, string>;
      expect(headers.authorization).toBe(`Bearer ${job.credentials?.accessToken}`);
      expect(JSON.parse(String(seen[0]?.init.body))).toEqual({ command: "uname -a", timeoutMs: 5_000 });
      expect(result).toEqual({ status: 200, stdout: "ok\n", exitCode: 0, sandbox: { packages: { failed: [] } } });
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("offers no remote exec to a turn that is not sandbox-pinned", async () => {
    const reported: Reported = { calls: [] };
    let offered: boolean | undefined;
    const executor: SyncExecutor = {
      execute: async (_code, _job, hooks) => {
        offered = typeof hooks?.onRuntimeExec === "function";
        return { mode: "agent_turn", turn: { text: "done", stopReason: "stop", usage: null, consumedInputs: [], sessionJsonl: SESSION_JSONL } };
      },
    };
    await executeAgentTurnRun(fakeClient(reported) as never, turnJob(), {}, cfgWith(executor));
    expect(offered).toBe(false);
  });
});

describe("executeAgentTurnRun streaming", () => {
  /**
   * The guest streams; the arm has to get that text out of the worker while
   * the turn is still open, or the user watches a blank screen for the length
   * of the turn. It rides the heartbeat the arm already sends.
   */
  test("beats the reply INCREMENTALLY, so appending reconstructs it exactly", async () => {
    const reported: Reported = { calls: [] };
    const beats: HeartbeatCall[] = [];
    // The executor drives the guest's events and the clock: it emits, waits
    // for a beat, emits again, then finishes.
    const executor: SyncExecutor = {
      execute: async (_code, _job, hooks) => {
        const settle = () => new Promise((resolve) => setTimeout(resolve, 25));
        hooks?.onTurnEvent?.({ type: "text_delta", delta: "the isolate" });
        await settle();
        hooks?.onTurnEvent?.({ type: "text_delta", delta: " lane answered" });
        await settle();
        // No new text: this beat must carry no delta rather than republish.
        await settle();
        return {
          mode: "agent_turn",
          turn: {
            text: "the isolate lane answered",
            stopReason: "stop",
            usage: null,
            consumedInputs: [], sessionJsonl: SESSION_JSONL,
          },
        };
      },
    };

    await executeAgentTurnRun(
      fakeClient(reported, beats) as never,
      turnJob(),
      {},
      { ...cfgWith(executor), heartbeatIntervalMs: 10 }
    );

    const sent = beats.filter((beat) => beat.turnDelta).map((beat) => beat.turnDelta);
    expect(sent.length).toBeGreaterThanOrEqual(2);
    // INCREMENTAL, which is what every renderer of a delta does with it: the
    // API renderer broadcasts the span and the SPA appends. A cumulative
    // snapshot down the same path renders as the reply repeated back to
    // itself, so the property under test is that appending reconstructs the
    // reply EXACTLY — no repeated span, no hole.
    expect(reconstruct(beats)).toBe("the isolate lane answered");
    expect(sent[0]?.text).toBe("the isolate");
    // Monotonic, so the server can fence out a reordered or retried beat.
    const sequences = sent.map((delta) => delta?.sequence ?? 0);
    expect(sequences).toEqual([...sequences].sort((a, b) => a - b));
    expect(new Set(sequences).size).toBe(sequences.length);
    // And the turn still reports normally.
    expect(reported.calls[0]).toMatchObject({ status: "completed", text: "the isolate lane answered" });
  });

  test("sends no delta for a turn that streams nothing", async () => {
    const reported: Reported = { calls: [] };
    const beats: HeartbeatCall[] = [];
    const executor: SyncExecutor = {
      execute: async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return {
          mode: "agent_turn",
          turn: { text: "", stopReason: "stop", usage: null, consumedInputs: [], sessionJsonl: SESSION_JSONL },
        };
      },
    };

    await executeAgentTurnRun(
      fakeClient(reported, beats) as never,
      turnJob(),
      {},
      { ...cfgWith(executor), heartbeatIntervalMs: 10 }
    );

    // Beats still happen — liveness is their real job — but they carry nothing.
    expect(beats.length).toBeGreaterThan(0);
    expect(beats.every((beat) => beat.turnDelta === undefined)).toBe(true);
  });

  /**
   * The regression that made this feature worse than not streaming: the delta
   * timer WAS the liveness timer, so at the shipped production default the
   * first token landed up to 30s late and the reply arrived in 30s clumps.
   *
   * Asserted against the PRODUCTION default rather than an overridden one,
   * because an overridden interval is exactly what hid it.
   */
  test("streams on its own cadence under the production heartbeat default", async () => {
    const reported: Reported = { calls: [] };
    const beats: HeartbeatCall[] = [];
    const executor: SyncExecutor = {
      execute: async (_code, _job, hooks) => {
        hooks?.onTurnEvent?.({ type: "text_delta", delta: "first" });
        await new Promise((resolve) => setTimeout(resolve, 1_200));
        hooks?.onTurnEvent?.({ type: "text_delta", delta: " second" });
        await new Promise((resolve) => setTimeout(resolve, 1_200));
        return {
          mode: "agent_turn",
          turn: { text: "first second", stopReason: "stop", usage: null, consumedInputs: [], sessionJsonl: SESSION_JSONL },
        };
      },
    };

    const started = Date.now();
    await executeAgentTurnRun(
      fakeClient(reported, beats) as never,
      turnJob(),
      {},
      // PRODUCTION_HEARTBEAT_MS, as `DEFAULT_CONFIG` ships it and as the fleet
      // entrypoint (embedded-connector-worker.ts) leaves it: no override.
      { ...cfgWith(executor), heartbeatIntervalMs: PRODUCTION_HEARTBEAT_MS }
    );
    const elapsed = Date.now() - started;

    const sent = beats.filter((beat) => beat.turnDelta);
    // Both spans reached the client DURING a turn far shorter than one
    // liveness beat. Under the old shared timer nothing would have been sent
    // at all: the first beat was still 27s away when the turn ended.
    expect(elapsed).toBeLessThan(PRODUCTION_HEARTBEAT_MS);
    expect(sent.length).toBeGreaterThanOrEqual(2);
    expect(reconstruct(beats)).toBe("first second");
  });

  /**
   * A reply longer than one batch. The old code kept the TAIL of a cumulative
   * accumulator, so past the cap the beginning of the answer the user had
   * already read was replaced by a headless tail.
   */
  test("reconstructs a reply longer than the batch cap, head first and whole", async () => {
    const reported: Reported = { calls: [] };
    const beats: HeartbeatCall[] = [];
    // Distinguishable per chunk, so a lost or reordered span is visible in the
    // reconstruction rather than hiding inside a run of identical characters.
    const chunks = Array.from({ length: 40 }, (_, i) =>
      String.fromCharCode(97 + (i % 26)).repeat(1_000)
    );
    const whole = chunks.join("");
    expect(whole.length).toBeGreaterThan(TURN_DELTA_MAX_CHARS);

    const executor: SyncExecutor = {
      execute: async (_code, _job, hooks) => {
        for (const chunk of chunks) {
          hooks?.onTurnEvent?.({ type: "text_delta", delta: chunk });
        }
        await new Promise((resolve) => setTimeout(resolve, 400));
        return {
          mode: "agent_turn",
          turn: { text: whole, stopReason: "stop", usage: null, consumedInputs: [], sessionJsonl: SESSION_JSONL },
        };
      },
    };

    await executeAgentTurnRun(
      fakeClient(reported, beats) as never,
      turnJob(),
      {},
      { ...cfgWith(executor), heartbeatIntervalMs: 10 }
    );

    const sent = beats.filter((beat) => beat.turnDelta).map((beat) => beat.turnDelta);
    // More than one batch, and no batch over the cap.
    expect(sent.length).toBeGreaterThan(1);
    for (const delta of sent) {
      expect((delta?.text ?? "").length).toBeLessThanOrEqual(TURN_DELTA_MAX_CHARS);
    }
    // The cap holds text BACK, it never discards it: what the client appends
    // is the reply from its first character, in order, complete.
    expect(reconstruct(beats)).toBe(whole);
  });

  /**
   * The cursor is ack-gated. A beat whose publish failed must re-send the SAME
   * span under the SAME sequence — a new sequence for the same text would be a
   * second span the server's fence has no reason to refuse, and dropping it
   * would leave a hole the client never repairs mid-turn.
   */
  test("re-sends an unacknowledged batch under its own sequence, exactly once", async () => {
    const reported: Reported = { calls: [] };
    const beats: HeartbeatCall[] = [];
    const executor: SyncExecutor = {
      execute: async (_code, _job, hooks) => {
        hooks?.onTurnEvent?.({ type: "text_delta", delta: "alpha" });
        await new Promise((resolve) => setTimeout(resolve, 120));
        hooks?.onTurnEvent?.({ type: "text_delta", delta: "beta" });
        await new Promise((resolve) => setTimeout(resolve, 120));
        return {
          mode: "agent_turn",
          turn: { text: "alphabeta", stopReason: "stop", usage: null, consumedInputs: [], sessionJsonl: SESSION_JSONL },
        };
      },
    };

    // The first two beats fail outright, then the gateway recovers: the
    // ambiguous case (the request threw, so the worker cannot know whether the
    // row landed) resolves to a retry, and the server's sequence fence is what
    // makes that retry a no-op rather than a duplicate.
    await executeAgentTurnRun(
      fakeClient(reported, beats, (beat) => (beat < 2 ? "throw" : "ack")) as never,
      turnJob(),
      {},
      { ...cfgWith(executor), heartbeatIntervalMs: 10 }
    );

    const sent = beats.filter((beat) => beat.turnDelta).map((beat) => beat.turnDelta as { text: string; sequence: number });
    // "alpha" was sent more than once — that is the retry — and every send of
    // it carried the same sequence, so the server fences all but the first.
    const alphas = sent.filter((delta) => delta.text === "alpha");
    expect(alphas.length).toBeGreaterThan(1);
    expect(new Set(alphas.map((delta) => delta.sequence)).size).toBe(1);
    // A sequence is never reused for DIFFERENT text: that would make the fence
    // drop real text as a duplicate.
    const bySequence = new Map<number, Set<string>>();
    for (const delta of sent) {
      const texts = bySequence.get(delta.sequence) ?? new Set<string>();
      texts.add(delta.text);
      bySequence.set(delta.sequence, texts);
    }
    for (const texts of bySequence.values()) expect(texts.size).toBe(1);
    // What the server ACCEPTS (first win per sequence) reconstructs the reply
    // exactly: no duplicated span, no missing one.
    const accepted = new Map<number, string>();
    for (const delta of sent) {
      if (!accepted.has(delta.sequence)) accepted.set(delta.sequence, delta.text);
    }
    const rebuilt = [...accepted.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, text]) => text)
      .join("");
    expect(rebuilt).toBe("alphabeta");
  });

  /**
   * A gateway that answers without an ack (older build, or a publish that
   * threw inside the route) must not have its text retired: no ack, no
   * progress, and the turn still completes with the authoritative reply.
   */
  test("keeps text queued when the gateway acknowledges nothing", async () => {
    const reported: Reported = { calls: [] };
    const beats: HeartbeatCall[] = [];
    const executor: SyncExecutor = {
      execute: async (_code, _job, hooks) => {
        hooks?.onTurnEvent?.({ type: "text_delta", delta: "unacked" });
        await new Promise((resolve) => setTimeout(resolve, 120));
        return {
          mode: "agent_turn",
          turn: { text: "unacked", stopReason: "stop", usage: null, consumedInputs: [], sessionJsonl: SESSION_JSONL },
        };
      },
    };

    await executeAgentTurnRun(
      fakeClient(reported, beats, "silent") as never,
      turnJob(),
      {},
      { ...cfgWith(executor), heartbeatIntervalMs: 10 }
    );

    const sent = beats.filter((beat) => beat.turnDelta).map((beat) => beat.turnDelta as { text: string; sequence: number });
    // Re-sent rather than advanced past: every attempt is the same span under
    // the same sequence.
    expect(sent.length).toBeGreaterThan(1);
    expect(new Set(sent.map((delta) => delta.text))).toEqual(new Set(["unacked"]));
    expect(new Set(sent.map((delta) => delta.sequence)).size).toBe(1);
    // And the turn still finishes: the terminal reply is authoritative and
    // never waits on the cosmetic path.
    expect(reported.calls[0]).toMatchObject({ status: "completed", text: "unacked" });
  });

  /**
   * Tool visibility. `tool_call_end` used to be discarded, so nothing would
   * have failed if tool events stopped arriving entirely.
   */
  test("carries a finished tool call on the beat", async () => {
    const reported: Reported = { calls: [] };
    const beats: HeartbeatCall[] = [];
    const executor: SyncExecutor = {
      execute: async (_code, _job, hooks) => {
        hooks?.onTurnEvent?.({
          type: "tool_call_start",
          toolCallId: "call-1",
          name: "search_memory",
          args: {},
        });
        hooks?.onTurnEvent?.({
          type: "tool_call_end",
          toolCallId: "call-1",
          name: "search_memory",
          isError: false,
          output: "3 results",
        });
        await new Promise((resolve) => setTimeout(resolve, 120));
        return {
          mode: "agent_turn",
          turn: { text: "done", stopReason: "stop", usage: null, consumedInputs: [], sessionJsonl: SESSION_JSONL },
        };
      },
    };

    await executeAgentTurnRun(
      fakeClient(reported, beats) as never,
      turnJob(),
      {},
      { ...cfgWith(executor), heartbeatIntervalMs: 10 }
    );

    const traces = beats.flatMap((beat) => beat.toolEvents ?? []);
    expect(traces).toHaveLength(1);
    expect(traces[0]).toMatchObject({
      tool_call_id: "call-1",
      name: "search_memory",
      is_error: false,
      output: "3 results",
    });
  });

  /**
   * Unacknowledged traces are evidence, not exhaust. A gateway that answers
   * beats without `turn_tool_ack` (older build, or a publish that threw
   * server-side) must see the traces again on the next beat — and on the
   * completion, which is the write that cannot lose the lease fence to
   * itself — rather than have them silently dropped.
   */
  test("serializes an explicit empty tool ledger for a steered input", async () => {
    const reported: Reported = { calls: [] };
    const executor: SyncExecutor = {
      execute: async () => ({
        mode: "agent_turn",
        turn: {
          text: "owner",
          stopReason: "stop",
          usage: null,
          sessionJsonl: SESSION_JSONL,
          toolsUsed: [],
          consumedInputs: [{ runId: 77, sessionEntryId: "entry-77", responseText: "steered", toolsUsed: [] }],
        },
      }),
    };
    await executeAgentTurnRun(fakeClient(reported, []) as never, turnJob(), {}, cfgWith(executor));
    expect(reported.calls[0]?.consumed_inputs?.[0]).toMatchObject({
      run_id: 77,
      tools_used: [],
    });
  });

  test("re-sends unacknowledged tool traces instead of dropping them", async () => {
    const reported: Reported = { calls: [] };
    const beats: HeartbeatCall[] = [];
    const executor: SyncExecutor = {
      execute: async (_code, _job, hooks) => {
        hooks?.onTurnEvent?.({
          type: "tool_call_start",
          toolCallId: "call-9",
          name: "send_message",
          args: {},
        });
        hooks?.onTurnEvent?.({
          type: "tool_call_end",
          toolCallId: "call-9",
          name: "send_message",
          isError: true,
          output: "Error: Not authorized for this conversation",
        });
        await new Promise((resolve) => setTimeout(resolve, 120));
        return {
          mode: "agent_turn",
          turn: { text: "done", stopReason: "stop", usage: null, consumedInputs: [], sessionJsonl: SESSION_JSONL },
        };
      },
    };

    await executeAgentTurnRun(
      fakeClient(reported, beats, "silent") as never,
      turnJob(),
      {},
      { ...cfgWith(executor), heartbeatIntervalMs: 10 }
    );

    // Re-sent on beat after beat, never retired without an ack.
    const traces = beats.flatMap((beat) => beat.toolEvents ?? []);
    expect(traces.length).toBeGreaterThan(1);
    for (const trace of traces) {
      expect(trace).toMatchObject({ tool_call_id: "call-9", is_error: true });
    }
    // And nothing is lost at the end: whatever the beats could not place
    // rides the completion.
    expect(reported.calls[0]?.turn_tool_events).toHaveLength(1);
    expect(reported.calls[0]?.turn_tool_events?.[0]).toMatchObject({
      tool_call_id: "call-9",
      is_error: true,
      output: "Error: Not authorized for this conversation",
    });
  });

  /**
   * A turn that outgrows its retained receipt capacity fails honestly instead
   * of silently dropping the oldest (or newest) traces. The retained oldest
   * prefix rides the FAILED completion as the evidence, and the error states
   * that external effects past it are unknown — never a completed turn with a
   * hole in it.
   */
  test("fails honestly when tool traces exceed the retained receipt capacity instead of dropping them", async () => {
    const reported: Reported = { calls: [] };
    const beats: HeartbeatCall[] = [];
    let beatsDuringTurn = 0;
    const executor: SyncExecutor = {
      execute: async (_code, _job, hooks) => {
        for (let i = 0; i < TURN_TOOL_EVENT_QUEUE_MAX + 5; i += 1) {
          hooks?.onTurnEvent?.({
            type: "tool_call_start",
            toolCallId: `call-${i}`,
            name: "bash",
            args: {},
          });
          hooks?.onTurnEvent?.({
            type: "tool_call_end",
            toolCallId: `call-${i}`,
            name: "bash",
            isError: false,
            output: `out-${i}`,
          });
        }
        beatsDuringTurn = beats.length;
        return {
          mode: "agent_turn",
          turn: { text: "done", stopReason: "stop", usage: null, consumedInputs: [], sessionJsonl: SESSION_JSONL },
        };
      },
    };

    // Silent beats, so nothing drains: the queue itself must hold the line.
    const outcome = await executeAgentTurnRun(
      fakeClient(reported, beats, "silent") as never,
      turnJob(),
      {},
      cfgWith(executor)
    );

    // One drain beat that retires nothing is enough: each more would hold the
    // completion for up to another heartbeat timeout.
    expect(beats.length - beatsDuringTurn).toBe(1);
    expect(outcome.error).toMatch(/retained tool receipt capacity/);
    expect(reported.calls).toHaveLength(1);
    const completion = reported.calls[0]!;
    expect(completion.status).toBe("failed");
    expect(completion.error).toMatch(/5 trace\(s\) could not be retained/);
    expect(completion.error).toContain(`starting with call-${TURN_TOOL_EVENT_QUEUE_MAX} (bash)`);
    expect(completion.error).toMatch(/external effects past the retained prefix are unknown/);
    // The oldest prefix is retained as the evidence — nothing silently lost.
    expect(completion.turn_tool_events).toHaveLength(TURN_TOOL_EVENT_QUEUE_MAX);
    expect(completion.turn_tool_events?.[0]).toMatchObject({ tool_call_id: "call-0", output: "out-0" });
    expect(completion.turn_tool_events?.at(-1)).toMatchObject({
      tool_call_id: `call-${TURN_TOOL_EVENT_QUEUE_MAX - 1}`,
    });
  });

  /**
   * The trace nobody owned. A beat is fired from the delta timer without being
   * awaited, so one can still be in flight when the turn finishes. The server
   * publishes traces only while the run is `running`, and the completion is
   * what ends that — so a trace handed to a beat that had not answered yet was
   * delivered by neither the beat nor the completion.
   *
   * Made deterministic by a heartbeat that does not answer until released:
   * the trace is provably in flight at the moment the turn completes.
   */
  test("delivers a trace still in flight when the turn completes", async () => {
    const reported: Reported = { calls: [] };
    const beats: HeartbeatCall[] = [];
    let releaseBeat: (() => void) | null = null;
    const beatReached = new Promise<void>((resolve) => {
      releaseBeat = resolve;
    });
    let held = false;

    const client = {
      id: WORKER_ID,
      heartbeat: async (
        _runId: number,
        _progress?: unknown,
        _agentSession?: unknown,
        turnDelta?: { text: string; sequence: number },
        toolEvents?: Array<{ tool_call_id: string; name: string; is_error: boolean; output: string }>
      ) => {
        beats.push({ turnDelta, toolEvents });
        // EVERY beat carrying a trace fails, so a beat can never be the
        // carrier. The trace reaches the gateway only if the failed beat
        // returns it to the queue and the completion then takes it — which is
        // precisely the retirement contract under test.
        if (toolEvents?.length) {
          if (!held) {
            held = true;
            await beatReached;
          }
          throw new Error("gateway did not take the beat");
        }
        return { continue: true };
      },
      completeAgentTurn: async (req: CompleteAgentTurnRequest) => {
        reported.calls.push(req);
        return { ok: true as const, status: req.status };
      },
    };

    const executor: SyncExecutor = {
      execute: async (_code, _job, hooks) => {
        hooks?.onTurnEvent?.({
          type: "tool_call_start",
          toolCallId: "call-held",
          name: "save_memory",
          args: {},
        });
        hooks?.onTurnEvent?.({
          type: "tool_call_end",
          toolCallId: "call-held",
          name: "save_memory",
          isError: false,
          output: "saved",
        });
        // Long enough for the delta timer to pick the trace up and block.
        await new Promise((resolve) => setTimeout(resolve, 60));
        releaseBeat?.();
        return {
          mode: "agent_turn",
          turn: { text: "done", stopReason: "stop", usage: null, consumedInputs: [], sessionJsonl: SESSION_JSONL },
        };
      },
    };

    await executeAgentTurnRun(client as never, turnJob(), {}, { ...cfgWith(executor), heartbeatIntervalMs: 10 });

    // The trace SURVIVES the beat that could not take it. Which carrier
    // delivers it is not the contract — a later beat may, or the completion —
    // but it must reach the gateway, and before this it reached neither: the
    // failed beat had already emptied the queue.
    const onBeats = beats.flatMap((beat) => beat.toolEvents ?? []);
    const onCompletion = reported.calls.flatMap((call) => call.turn_tool_events ?? []);
    expect(held).toBe(true);
    // No beat can have carried it: every trace-bearing beat threw.
    expect(onCompletion.map((t) => t.tool_call_id)).toContain("call-held");
    void onBeats;
    // The turn still reports success; a trace is a view of it, never its answer.
    expect(reported.calls.at(-1)).toMatchObject({ status: "completed" });
  });

  /**
   * The in-band reply. An agent that posts into the conversation it is
   * answering has already given the user the answer; the terminal reply would
   * be that same answer a second time, which is what `repliedInBand`
   * suppresses at the renderer.
   */
  test("reports an in-band reply so the terminal delivery can be suppressed", async () => {
    const reported: Reported = { calls: [] };
    const executor = executorReturning({
      mode: "agent_turn",
      turn: {
        text: "I posted it above.",
        stopReason: "stop",
        usage: null,
        consumedInputs: [], sessionJsonl: SESSION_JSONL,
        repliedInBand: true,
      },
    });

    await executeAgentTurnRun(
      fakeClient(reported) as never,
      turnJob(),
      {},
      cfgWith(executor)
    );

    expect(reported.calls[0]).toMatchObject({
      status: "completed",
      replied_in_band: true,
    });
  });

  test("omits the in-band flag for an ordinary turn", async () => {
    const reported: Reported = { calls: [] };
    const executor = executorReturning({
      mode: "agent_turn",
      turn: { text: "hi", stopReason: "stop", usage: null, consumedInputs: [], sessionJsonl: SESSION_JSONL },
    });

    await executeAgentTurnRun(
      fakeClient(reported) as never,
      turnJob(),
      {},
      cfgWith(executor)
    );

    // Absent, not false: the server suppresses only on a positive signal.
    expect(reported.calls[0]?.replied_in_band).toBeUndefined();
  });
});

/**
 * Completion delivery across a gateway blip. A deploy rolls the app pods while
 * a fleet worker finishes a turn, so the one `/complete-agent-turn` POST can
 * meet a dropped connection or a 503 from a pod going away. The server dedupes
 * an exact retry by its completion hash, so re-sending the same payload is
 * safe; turning the transport error into a `failed` completion is not — it
 * discards a finished answer, and 409s if the first attempt had landed.
 */
describe("executeAgentTurnRun completion delivery", () => {
  let timer: { mockRestore: () => void };

  // The 1s, 2s and 4s pauses between delivery attempts fire at once.
  beforeEach(() => {
    const realSetTimeout = globalThis.setTimeout;
    timer = spyOn(globalThis, "setTimeout").mockImplementation(((handler, delay, ...args) =>
      realSetTimeout(handler, [1000, 2000, 4000].includes(delay ?? 0) ? 0 : delay, ...args)) as typeof setTimeout);
  });

  afterEach(() => timer.mockRestore());

  const finished = () =>
    executorReturning({
      mode: "agent_turn",
      turn: { text: "hi", stopReason: "stop", usage: null, consumedInputs: [], sessionJsonl: SESSION_JSONL },
    });

  function flakyClient(reported: Reported, failures: unknown[]) {
    const base = fakeClient(reported);
    return {
      ...base,
      completeAgentTurn: async (req: CompleteAgentTurnRequest) => {
        reported.calls.push(req);
        const failure = failures.shift();
        if (failure) throw failure;
        return { ok: true as const, status: req.status };
      },
    };
  }

  test("re-sends the SAME completed payload after a transport error, never a failure", async () => {
    const reported: Reported = { calls: [] };
    const outcome = await executeAgentTurnRun(
      flakyClient(reported, [new TypeError("fetch failed")]) as never,
      turnJob(),
      {},
      cfgWith(finished())
    );

    expect(outcome.error).toBeUndefined();
    expect(reported.calls.map((call) => call.status)).toEqual(["completed", "completed"]);
    expect(reported.calls[1]).toEqual(reported.calls[0]);
  });

  test("re-sends after a 5xx from a pod going away", async () => {
    const reported: Reported = { calls: [] };
    const outcome = await executeAgentTurnRun(
      flakyClient(reported, [
        new WorkerHttpError(503, "/api/workers/complete-agent-turn", "Service Unavailable"),
      ]) as never,
      turnJob(),
      {},
      cfgWith(finished())
    );

    expect(outcome.error).toBeUndefined();
    expect(reported.calls.map((call) => call.status)).toEqual(["completed", "completed"]);
  });

  test("does NOT replace a completion the gateway answered with a 409", async () => {
    const reported: Reported = { calls: [] };
    const conflict = new WorkerHttpError(409, "/api/workers/complete-agent-turn", "conflict");
    const outcome = await executeRun(
      flakyClient(reported, [conflict]) as never,
      turnJob(),
      {},
      cfgWith(finished())
    );

    expect(outcome.error).toContain("409");
    expect(reported.calls.map((call) => call.status)).toEqual(["completed"]);
  });

  test("does NOT replace a completion after a decode error", async () => {
    const reported: Reported = { calls: [] };
    const outcome = await executeRun(
      flakyClient(reported, [new WorkerDecodeError("bad body")]) as never,
      turnJob(),
      {},
      cfgWith(finished())
    );

    expect(outcome.error).toContain("bad body");
    expect(reported.calls.map((call) => call.status)).toEqual(["completed"]);
  });

  test.each(["completed", "failed"] as const)("preserves the %s payload after exhausting retries", async (status) => {
    const reported: Reported = { calls: [] };
    const executor = status === "completed" ? finished() : {
      execute: async () => { throw new Error("provider failed"); },
    };
    const outcome = await executeRun(
      flakyClient(reported, Array.from({ length: 4 }, () => new TypeError("fetch failed"))) as never,
      turnJob(),
      {},
      cfgWith(executor)
    );

    expect(outcome.error).toBeDefined();
    expect(reported.calls.map((call) => call.status)).toEqual(Array(4).fill(status));
    for (const call of reported.calls) expect(call).toEqual(reported.calls[0]);
  });
});

describe("agent turn tracing outcomes", () => {
  let exporter: InMemorySpanExporter;
  let previousEndpoint: string | undefined;

  beforeEach(async () => {
    previousEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    await tracing.shutdownTracing();
    exporter = new InMemorySpanExporter();
    tracing.initTracing({
      serviceName: "worker-outcome-test",
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
  });

  afterEach(async () => {
    mock.restore();
    await tracing.shutdownTracing();
    if (previousEndpoint === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = previousEndpoint;
  });

  function tracedJob(overrides: Record<string, unknown> = {}): PollResponse {
    return turnJob({ traceparent: `00-${"ab".repeat(16)}-${"cd".repeat(8)}-01`, ...overrides });
  }

  function successfulExecutor(): SyncExecutor {
    return executorReturning({
      mode: "agent_turn",
      turn: { text: "hi", stopReason: "stop", usage: null, consumedInputs: [], sessionJsonl: SESSION_JSONL },
    });
  }

  test("keeps a valid turn running when tracing cannot initialize", async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://127.0.0.1:4317";
    spyOn(tracing, "initTracing").mockImplementation(() => {
      throw new Error("optional tracing exporter could not load");
    });
    const reported: Reported = { calls: [] };

    const result = await executeAgentTurnRun(
      fakeClient(reported) as never, tracedJob(), {}, cfgWith(successfulExecutor())
    );

    expect(result).toEqual({ itemsCollected: 0 });
    expect(reported.calls[0]).toMatchObject({ status: "completed", text: "hi" });
  });

  test("marks a returned provider failure on its span", async () => {
    const reported: Reported = { calls: [] };
    const result = await executeAgentTurnRun(
      fakeClient(reported) as never, tracedJob(), {},
      cfgWith({ execute: async () => { throw new Error("provider unavailable"); } })
    );
    await tracing.flushTracing();

    expect(result.error).toBe("provider unavailable");
    expect(reported.calls[0]).toMatchObject({ status: "failed", error: "provider unavailable" });
    const span = exporter.getFinishedSpans().find((entry) => entry.name === "agent_turn");
    expect(span?.status.code).toBe(tracing.SpanStatusCode.ERROR);
    expect(span?.attributes["lobu.run_status"]).toBe("failed");
  });

  test("marks a completed turn without changing its public result", async () => {
    const reported: Reported = { calls: [] };
    const result = await executeAgentTurnRun(
      fakeClient(reported) as never, tracedJob(), {}, cfgWith(successfulExecutor())
    );
    await tracing.flushTracing();

    expect(result).toEqual({ itemsCollected: 0 });
    const span = exporter.getFinishedSpans().find((entry) => entry.name === "agent_turn");
    expect(span?.status.code).toBe(tracing.SpanStatusCode.OK);
    expect(span?.attributes["lobu.run_status"]).toBe("completed");
  });

  test("distinguishes an authoritative cancellation from an execution failure", async () => {
    const reported: Reported = { calls: [] };
    const client = {
      ...fakeClient(reported),
      completeAgentTurn: async (request: CompleteAgentTurnRequest) => {
        reported.calls.push(request);
        return { ok: true, status: "cancelled" as const };
      },
    };
    const result = await executeAgentTurnRun(
      client as never, tracedJob(), {}, cfgWith(successfulExecutor())
    );
    await tracing.flushTracing();

    expect(result).toEqual({ itemsCollected: 0, error: "agent turn cancelled" });
    const span = exporter.getFinishedSpans().find((entry) => entry.name === "agent_turn");
    expect(span?.status.code).toBe(tracing.SpanStatusCode.UNSET);
    expect(span?.attributes["lobu.run_status"]).toBe("cancelled");
  });

  test("records a thrown host failure and preserves the thrown error", async () => {
    const failure = new Error("turn envelope could not be read");
    const job = tracedJob();
    Object.defineProperty(job, "payload", { get() { throw failure; } });

    await expect(executeAgentTurnRun(
      {} as never, job, {}, cfgWith(successfulExecutor())
    )).rejects.toBe(failure);
    await tracing.flushTracing();

    const span = exporter.getFinishedSpans().find((entry) => entry.name === "agent_turn");
    expect(span?.status.code).toBe(tracing.SpanStatusCode.ERROR);
    expect(span?.events.some((event) => event.name === "exception"
      && event.attributes?.["exception.message"] === failure.message)).toBe(true);
  });
});
