import { beforeEach, expect, test } from "bun:test";
import { defineView, Provider, useAction } from "../api.js";
import { fakeHost, tick } from "./host-harness.js";

let submit: ReturnType<typeof useAction>;
function Probe() {
  submit = useAction("vote");
  return <input aria-label="Event response" defaultValue="" />;
}
const def = defineView({
  key: "event-vote",
  attach: [{ event: "test.poll", type: "test_record" }],
  actions: { vote: { emits: "test.vote" } },
});
const host = fakeHost({ requestTimeoutMs: 100 });

beforeEach(async () => {
  await host.connect(
    <Provider def={def} bridge={host.bridge}>
      <Probe />
    </Provider>
  );
});

test("does not submit before the host supplies the subject", async () => {
  const result = await submit({ choice: "yes" });
  expect(result.ok).toBe(false);
  expect(host.toolCalls()).toHaveLength(0);
});

test("explicit retry keeps the accepted intent, while another submission gets a new id", async () => {
  await host.notify("ui/notifications/tool-input", {
    arguments: { scope: { event: 41 }, params: {} },
  });
  await host.notify("ui/notifications/tool-result", {
    structuredContent: { view: "event-vote", scope: { event: 42 } },
  });
  const value = { choice: "yes" };
  const expected = { choice: null as string | null };
  // The server accepted this request, but its acknowledgement never reaches the guest.
  const failed = await submit(value, { expected });
  expect(failed.ok).toBe(false);
  const first = host.toolCalls()[0];
  expect(first.params.arguments.scope).toEqual({ event: 42 });
  expect(first.params.arguments.expected).toEqual({ choice: null });
  value.choice = "no";
  expected.choice = "no";
  expect(typeof failed.retry).toBe("function");
  if (!failed.retry)
    throw new Error("Expected a retry after the lost acknowledgement");
  const retry = failed.retry();
  await tick();
  const second = host.toolCalls()[1];
  expect(second.params.arguments).toEqual(first.params.arguments);
  expect(second.params.arguments.value).toEqual({ choice: "yes" });
  expect(second.params.arguments.expected).toEqual({ choice: null });
  host.send({
    jsonrpc: "2.0",
    id: second.id,
    result: {
      structuredContent: { created: false, event_id: 99 },
      content: [],
    },
  });
  expect((await retry).ok).toBe(true);
  const next = submit({ choice: "yes" });
  await tick();
  const third = host.toolCalls()[2];
  expect(third.params.arguments.interaction_id).not.toBe(
    first.params.arguments.interaction_id
  );
  host.send({
    jsonrpc: "2.0",
    id: third.id,
    result: {
      structuredContent: { created: true, event_id: 100 },
      content: [],
    },
  });
  expect((await next).ok).toBe(true);
});

test("resolving a replacement event discards the previous subject's form", async () => {
  await host.notify("ui/notifications/tool-input", {
    arguments: { scope: { event: 41 }, params: {} },
  });
  const original = host.dom.window.document.querySelector("input");
  if (!original) throw new Error("Expected the event form");
  original.value = "Answer to the old event";
  await host.notify("ui/notifications/tool-result", {
    structuredContent: { view: "event-vote", scope: { event: 42 } },
  });
  expect(host.dom.window.document.querySelector("input")?.value).toBe("");
});
