/**
 * A host that learns workspace data changed (an event write on any replica)
 * tells the frame with `lobu/notifications/data-changed`; mounted useQuery
 * hooks re-read without flashing their loading state unless live is false.
 *
 * Real hook/runtime coverage: actual Provider + ViewBridge + useQuery with a
 * controlled host.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { defineView, Provider, useAction, useQuery } from "../api.js";
import type { ActionResult } from "../api.js";
import { fakeHost, tick } from "./host-harness.js";

interface Seen {
  loading: boolean;
  data: unknown;
  error: unknown;
}

let latest: Seen | null = null;
let refetch: (() => void) | null = null;
let runAction: (() => Promise<ActionResult>) | null = null;
/** Test seam: shorten the live refresh window so a test does not sleep 15 s. */
let liveRefreshIntervalMs = 15_000;

function StringProbe({
  script,
  live,
}: {
  script: string | null;
  live?: boolean;
}) {
  const res = useQuery(script, { live });
  refetch = res.refetch;
  latest = { loading: res.loading, data: res.data, error: res.error };
  seen.push(latest);
  return null;
}

function ActionProbe() {
  const save = useAction("save");
  runAction = () => save({});
  return null;
}

const DEF = defineView({
  key: "liveprobe",
  attach: [],
  actions: { save: { emits: "probe.saved" } },
});
const seen: Seen[] = [];

const host = fakeHost();

function probe(script: string | null, live?: boolean) {
  return (
    <Provider
      def={DEF}
      bridge={host.bridge}
      liveRefreshIntervalMs={liveRefreshIntervalMs}
    >
      <StringProbe script={script} live={live} />
      <ActionProbe />
    </Provider>
  );
}

function renderProbe(script: string | null, live?: boolean): void {
  host.root.render(probe(script, live));
}

beforeEach(() => {
  latest = null;
  refetch = null;
  runAction = null;
  liveRefreshIntervalMs = 15_000;
  seen.length = 0;
});

async function ready(live?: boolean, script = "return 1"): Promise<void> {
  await host.connect(probe(script, live), { hostContext: { theme: "light" } });
  expect(host.toolCalls()).toHaveLength(0);
  await host.notify("ui/notifications/tool-input", {
    arguments: { scope: {}, params: {} },
  });
}

function answerValue(call: Record<string, unknown>, value: unknown): void {
  host.send({
    jsonrpc: "2.0",
    id: (call as { id: number }).id,
    result: {
      structuredContent: { success: true, return_value: value },
      content: [],
    },
  });
}

function answer(call: Record<string, unknown>, count: number): void {
  answerValue(call, { count });
}

const dataChanged = () => host.notify("lobu/notifications/data-changed", {});

describe("useQuery live refresh", () => {
  test("a host data-changed notification re-reads in the background", async () => {
    await ready();
    expect(host.toolCalls()).toHaveLength(1);
    await act(async () => {
      answer(host.toolCalls()[0], 1);
      await tick();
    });
    expect(latest).toEqual({ loading: false, data: { count: 1 }, error: null });

    const before = seen.length;
    await dataChanged();
    expect(host.toolCalls()).toHaveLength(2);
    // The previous rows stay on screen while the re-read is in flight.
    expect(seen.slice(before).every((s) => !s.loading)).toBe(true);
    expect(latest?.data).toEqual({ count: 1 });

    await act(async () => {
      answer(host.toolCalls()[1], 2);
      await tick();
    });
    expect(latest).toEqual({ loading: false, data: { count: 2 }, error: null });
  });

  test("a burst of data changes during a re-read costs one follow-up read", async () => {
    // Zero window isolates the in-flight coalescing this test covers; the
    // time floor itself is covered by the window tests below.
    liveRefreshIntervalMs = 0;
    await ready();
    await act(async () => {
      answer(host.toolCalls()[0], 1);
      await tick();
    });
    await dataChanged();
    await dataChanged();
    await dataChanged();
    // The re-read is still answering: later changes wait for it.
    expect(host.toolCalls()).toHaveLength(2);
    await act(async () => {
      answer(host.toolCalls()[1], 2);
      await tick();
      await tick();
    });
    // That answer lands, and one more read covers the changes it may predate.
    expect(latest?.data).toEqual({ count: 2 });
    expect(host.toolCalls()).toHaveLength(3);
    expect(seen.every((s) => s.data === null || !s.loading)).toBe(true);
    await act(async () => {
      answer(host.toolCalls()[2], 3);
      await tick();
      await tick();
    });
    expect(latest).toEqual({ loading: false, data: { count: 3 }, error: null });
    expect(host.toolCalls()).toHaveLength(3);
  });

  test("an older read answering last does not replace a newer one", async () => {
    await ready();
    await act(async () => {
      answer(host.toolCalls()[0], 1);
      await tick();
    });
    await dataChanged();
    await act(async () => {
      refetch?.();
      await tick();
    });
    expect(host.toolCalls()).toHaveLength(3);
    await act(async () => {
      answer(host.toolCalls()[2], 3);
      await tick();
    });
    await act(async () => {
      answer(host.toolCalls()[1], 2);
      await tick();
      await tick();
    });
    expect(latest?.data).toEqual({ count: 3 });
    expect(host.toolCalls()).toHaveLength(3);
  });

  test("unrelated host notifications do not re-read", async () => {
    await ready();
    await act(async () => {
      answer(host.toolCalls()[0], 1);
      await tick();
    });
    await host.notify("lobu/notifications/other", {});
    expect(host.toolCalls()).toHaveLength(1);
  });

  test("a non-live read ignores data changes but still refetches", async () => {
    await ready(false);
    await dataChanged();
    expect(host.toolCalls()).toHaveLength(1);
    expect(latest?.loading).toBe(true);
    await act(async () => {
      answer(host.toolCalls()[0], 1);
      await tick();
    });
    await dataChanged();
    expect(host.toolCalls()).toHaveLength(1);
    expect(latest).toEqual({ loading: false, data: { count: 1 }, error: null });

    await act(async () => {
      refetch?.();
      await tick();
    });
    expect(host.toolCalls()).toHaveLength(2);
    expect(latest?.loading).toBe(true);
    await act(async () => {
      answer(host.toolCalls()[1], 2);
      await tick();
    });
    expect(latest?.data).toEqual({ count: 2 });
  });

  test("a non-live read follows query changes and can be skipped and resumed", async () => {
    await ready(false);
    await act(async () => {
      renderProbe("return 2", false);
      await tick();
    });
    expect(host.toolCalls()).toHaveLength(2);
    expect(host.toolCalls()[1].params).toEqual({
      name: "query_sdk",
      arguments: { script: "return 2" },
    });
    await act(async () => {
      answer(host.toolCalls()[0], 1);
      await tick();
    });
    expect(latest).toEqual({ loading: true, data: null, error: null });

    await act(async () => {
      renderProbe(null, false);
      await tick();
    });
    await act(async () => {
      answer(host.toolCalls()[1], 2);
      await tick();
    });
    expect(host.toolCalls()).toHaveLength(2);
    expect(latest).toEqual({ loading: false, data: null, error: null });

    await act(async () => {
      renderProbe("return 2", false);
      await tick();
    });
    expect(host.toolCalls()).toHaveLength(3);
    expect(latest?.loading).toBe(true);
    await act(async () => {
      answer(host.toolCalls()[2], 3);
      await tick();
    });
    expect(latest).toEqual({ loading: false, data: { count: 3 }, error: null });
  });

  test("changes inside the refresh window collapse into one trailing read", async () => {
    liveRefreshIntervalMs = 200;
    await ready();
    await act(async () => {
      answer(host.toolCalls()[0], 1);
      await tick();
    });
    await dataChanged();
    expect(host.toolCalls()).toHaveLength(2);
    await act(async () => {
      answer(host.toolCalls()[1], 2);
      await tick();
    });
    await dataChanged();
    await dataChanged();
    // Both changes are inside the window: the trailing read waits for it.
    expect(host.toolCalls()).toHaveLength(2);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(host.toolCalls()).toHaveLength(3);
    await act(async () => {
      answer(host.toolCalls()[2], 3);
      await tick();
    });
    expect(latest).toEqual({ loading: false, data: { count: 3 }, error: null });
  });

  test("a hidden frame defers its reads until it is visible", async () => {
    // Zero window isolates visibility from the time floor.
    liveRefreshIntervalMs = 0;
    await ready();
    await act(async () => {
      answer(host.toolCalls()[0], 1);
      await tick();
    });
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    await dataChanged();
    await dataChanged();
    expect(host.toolCalls()).toHaveLength(1);
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    await act(async () => {
      document.dispatchEvent(new host.dom.window.Event("visibilitychange"));
      await tick();
      await tick();
    });
    expect(host.toolCalls()).toHaveLength(2);
    await act(async () => {
      answer(host.toolCalls()[1], 2);
      await tick();
    });
  });

  test("a committed action reads immediately inside the refresh window", async () => {
    liveRefreshIntervalMs = 60_000;
    await ready();
    await act(async () => {
      answer(host.toolCalls()[0], 1);
      await tick();
    });
    // A data change opens the window with a leading read.
    await dataChanged();
    expect(host.toolCalls()).toHaveLength(2);
    await act(async () => {
      answer(host.toolCalls()[1], 2);
      await tick();
    });

    const action = runAction;
    expect(action).not.toBeNull();
    let pending!: Promise<ActionResult>;
    await act(async () => {
      pending = action!();
      await tick();
    });
    const actionCall = host.toolCalls().find((call) => {
      const params = call.params as { name?: string } | undefined;
      return params?.name === "invoke_view_action";
    });
    expect(actionCall).toBeDefined();

    let result: ActionResult | null = null;
    await act(async () => {
      host.send({
        jsonrpc: "2.0",
        id: (actionCall as { id: number }).id,
        result: { structuredContent: { success: true }, content: [] },
      });
      result = await pending;
      await tick();
      await tick();
    });
    expect(result?.ok).toBe(true);
    // The action's refresh bypasses the 60 s window.
    const reads = host.toolCalls().filter((call) => {
      const params = call.params as { name?: string } | undefined;
      return params?.name === "query_sdk";
    });
    expect(reads).toHaveLength(3);
    await act(async () => {
      answer(reads[2], 3);
      await tick();
    });
  });

  test("an owed follow-up waits for a visible frame", async () => {
    // Zero window: the data change bumps immediately while the first read is
    // still in flight, which leaves one follow-up owed.
    liveRefreshIntervalMs = 0;
    await ready();
    await dataChanged();
    expect(host.toolCalls()).toHaveLength(1);

    // Hide before the in-flight read settles; its settle must not start the
    // owed read into a hidden frame.
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    await act(async () => {
      document.dispatchEvent(new host.dom.window.Event("visibilitychange"));
      await tick();
    });
    await act(async () => {
      answer(host.toolCalls()[0], 1);
      await tick();
      await tick();
    });
    expect(host.toolCalls()).toHaveLength(1);

    // Visible: the preserved follow-up runs.
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    await act(async () => {
      document.dispatchEvent(new host.dom.window.Event("visibilitychange"));
      await tick();
      await tick();
    });
    expect(host.toolCalls()).toHaveLength(2);
    await act(async () => {
      answer(host.toolCalls()[1], 2);
      await tick();
    });
    expect(latest?.data).toEqual({ count: 2 });
  });

  test("a key change while hidden drops the superseded in-flight result", async () => {
    liveRefreshIntervalMs = 0;
    await ready(undefined, "return 2");
    await act(async () => {
      answerValue(host.toolCalls()[0], { count: 2, query: "return 2" });
      await tick();
    });
    expect(latest).toEqual({
      loading: false,
      data: { count: 2, query: "return 2" },
      error: null,
    });

    // Switch to "return 1" while visible; its read stays in flight.
    await act(async () => {
      renderProbe("return 1");
      await tick();
    });
    expect(host.toolCalls()).toHaveLength(2);
    const inFlight = host.toolCalls()[1];

    // Hide, then switch back to "return 2" before the "return 1" read settles.
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    await act(async () => {
      document.dispatchEvent(new host.dom.window.Event("visibilitychange"));
      await tick();
    });
    await act(async () => {
      renderProbe("return 2");
      await tick();
    });
    expect(host.toolCalls()).toHaveLength(2);

    // The superseded "return 1" answer must not paint onto "return 2".
    await act(async () => {
      answerValue(inFlight, { count: 1, query: "return 1" });
      await tick();
      await tick();
    });
    expect(latest?.loading).toBe(true);
    expect(latest?.data).not.toEqual({ count: 1, query: "return 1" });

    // Visible: the current key reads and paints.
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    await act(async () => {
      document.dispatchEvent(new host.dom.window.Event("visibilitychange"));
      await tick();
      await tick();
    });
    expect(host.toolCalls()).toHaveLength(3);
    await act(async () => {
      answerValue(host.toolCalls()[2], { count: 2, query: "return 2" });
      await tick();
    });
    expect(latest).toEqual({
      loading: false,
      data: { count: 2, query: "return 2" },
      error: null,
    });
  });

  test("a visible frame before the old key read settles still reads the new key", async () => {
    liveRefreshIntervalMs = 0;
    await ready(undefined, "return 2");
    await act(async () => {
      answerValue(host.toolCalls()[0], { count: 2, query: "return 2" });
      await tick();
    });
    await act(async () => {
      renderProbe("return 1");
      await tick();
    });
    expect(host.toolCalls()).toHaveLength(2);
    const oldRead = host.toolCalls()[1];

    // Hide, switch back to "return 2", then show before the old read settles.
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    await act(async () => {
      document.dispatchEvent(new host.dom.window.Event("visibilitychange"));
      await tick();
    });
    await act(async () => {
      renderProbe("return 2");
      await tick();
    });
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    await act(async () => {
      document.dispatchEvent(new host.dom.window.Event("visibilitychange"));
      await tick();
      await tick();
    });
    // The visibility flush cannot start while the old read is in flight.
    expect(host.toolCalls()).toHaveLength(2);

    // The old read settles visible: the owed current-key read must start.
    await act(async () => {
      answerValue(oldRead, { count: 1, query: "return 1" });
      await tick();
      await tick();
    });
    expect(host.toolCalls()).toHaveLength(3);
    const currentRead = host.toolCalls()[2];
    expect(
      (currentRead.params as { arguments?: { script?: string } }).arguments
        ?.script
    ).toBe("return 2");
    await act(async () => {
      answerValue(currentRead, { count: 2, query: "return 2" });
      await tick();
    });
    expect(latest).toEqual({
      loading: false,
      data: { count: 2, query: "return 2" },
      error: null,
    });
  });
});
