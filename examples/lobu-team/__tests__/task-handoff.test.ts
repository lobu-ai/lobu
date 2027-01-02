import { describe, expect, test } from "bun:test";
import watchAutomations from "../automation-watchdog.reaction.ts";
import handOffTask from "../task-handoff.reaction.ts";
import { TASK_RUNNER } from "../task-runner.ts";

type HandoffArgs = Parameters<typeof handOffTask>;
type WatchdogArgs = Parameters<typeof watchAutomations>;
type Task = { metadata: Record<string, unknown>; updated_at: string };

const WINDOW_END = "2026-04-01T10:00:00.000Z";
const minutesAgo = (minutes: number) =>
  new Date(Date.now() - minutes * 60_000).toISOString();

/** One stored task. `held` keeps a write for approval, as a policy can. */
async function handOff(task: Task | null, held = false) {
  const writes: Array<{ expected: Record<string, unknown> }> = [];
  const result = await handOffTask(
    {
      extracted_data: {
        handoff: {
          task_id: 42,
          next_action: "Read the linked issue first.",
          acceptance: "A note names the cause and its proof.",
        },
      },
      window: { automation_id: 7, run_id: 9, window_end: WINDOW_END },
    } as unknown as HandoffArgs[0],
    {
      query: async () => (task ? [task] : []),
      entities: {
        update: async (write: {
          expected: Record<string, unknown>;
          metadata: Record<string, unknown>;
        }) => {
          writes.push(write);
          if (task && !held) Object.assign(task.metadata, write.metadata);
        },
      },
    } as unknown as HandoffArgs[1]
  );
  return { state: result.state, writes };
}

const openTask = (updated_at = "2026-04-01T09:00:00.000Z"): Task => ({
  metadata: { status: "open", priority: "high" },
  updated_at,
});

describe("task handoff", () => {
  test("offers the task, guarded by what it read", async () => {
    const task = openTask();
    const { state, writes } = await handOff(task);
    expect(state).toBe("handed_over");
    expect(task.metadata.home_target).toBe(TASK_RUNNER);
    expect(writes[0]?.expected).toMatchObject({
      status: "open",
      home_claimed_by: null,
    });
  });

  test("leaves a task alone that is taken or changed since the window closed", async () => {
    for (const task of [null, openTask("2026-04-01T10:00:01.000Z")]) {
      expect(await handOff(task)).toEqual({
        state: "not_eligible",
        writes: [],
      });
    }
  });

  test("does not claim success while the write waits for approval", async () => {
    expect((await handOff(openTask(), true)).state).toBe("unconfirmed");
  });
});

async function watch(
  offered: Record<string, unknown>[],
  connections: Record<string, unknown>[] = [],
  runs: Record<string, unknown>[] = []
) {
  const sent: string[] = [];
  const result = await watchAutomations(
    {
      window: { automation_id: 7, run_id: 9 },
    } as unknown as WatchdogArgs[0],
    {
      automations: { list: async () => ({ automations: [] }) },
      connections: {
        list: async ({
          limit = 50,
          offset = 0,
        }: {
          limit?: number;
          offset?: number;
        }) => ({
          connections: connections.slice(offset, offset + limit),
          total: connections.length,
          limit,
          offset,
        }),
      },
      feeds: { list: async () => ({ feeds: [] }) },
      operations: {
        listRuns: async ({
          limit = 20,
          offset = 0,
        }: {
          limit?: number;
          offset?: number;
        }) => ({
          runs: runs.slice(offset, offset + limit),
          has_more: offset + limit < runs.length,
          total: runs.length,
          limit,
          offset,
        }),
      },
      query: async () => offered,
      notifications: {
        send: async ({ title }: { title: string }) => sent.push(title),
      },
    } as unknown as WatchdogArgs[1]
  );
  return { runner: result.runner, problems: result.problems, sent };
}

describe("task runner outage", () => {
  const ready = (minutes: number) => ({
    id: 1,
    name: "Ready task",
    status: "open",
    has_step: true,
    updated_at: minutesAgo(minutes),
  });
  const running = (minutes: number) => ({
    ...ready(minutes),
    id: 2,
    status: "in_progress",
    claim: `${TASK_RUNNER}:run`,
  });

  test("warns once two hourly checks have missed a ready task", async () => {
    expect(await watch([ready(90)])).toEqual({
      runner: [],
      problems: [],
      sent: [],
    });
    const late = await watch([ready(130)]);
    expect(late.runner).toEqual([{ id: 1, state: "runner-waiting" }]);
    expect(late.sent).toHaveLength(1);
  });

  test("waits while the runner is busy, and warns when a task goes silent", async () => {
    expect((await watch([ready(130), running(20)])).runner).toEqual([]);
    expect((await watch([running(200)])).runner).toEqual([
      { id: 2, state: "runner-silent" },
    ]);
  });
});

describe("watchdog pagination", () => {
  test("reports an older connection that needs authentication", async () => {
    const connections = Array.from({ length: 101 }, (_, id) => ({
      id: id + 1,
      connector_key: "synthetic.collector",
      status: "active",
      attention: id === 100 ? "needs_auth" : "healthy",
    }));
    const result = await watch([], connections);
    expect(result.problems).toEqual([
      { id: 101, state: "connection:needs_auth" },
    ]);
    expect(result.sent).toHaveLength(1);
  });

  test("reports an older long-held Automation run", async () => {
    const runs = Array.from({ length: 201 }, (_, id) => ({
      id: id + 1,
      run_type: "automation",
      automation_id: 8,
      created_at: minutesAgo(id === 200 ? 240 : 20),
    }));
    const result = await watch([], [], runs);
    expect(result.problems).toEqual([{ id: 8, state: "held:201" }]);
    expect(result.sent).toHaveLength(1);
  });
});
