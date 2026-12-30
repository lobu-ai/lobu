/**
 * `<EmbeddedView>` slots: the guest reports where each slot is, never renders
 * the child itself, shows the host's refusal or lack of support in place, and
 * passes keyboard focus into and back out of the host-mounted child.
 */
import { describe, expect, test } from "bun:test";
import { act, useState } from "react";
import { defineView, Provider } from "../api.js";
import { EmbeddedView } from "../embed.js";
import { fakeHost } from "./host-harness.js";

const DEF = defineView({ key: "dashboard", attach: [] });

const host = fakeHost({ animationFrames: true, settle: frames });
let setRegion: (region: string) => void = () => undefined;

async function frames(): Promise<void> {
  await new Promise((r) => setTimeout(r, 40));
}

function Dashboard() {
  const [region, set] = useState("emea");
  setRegion = set;
  return (
    <div>
      <button type="button">before</button>
      <EmbeddedView id="left" view="pipeline" params={{ region, page: 0 }} />
      <EmbeddedView id="right" view="pipeline" params={{ region: "amer" }} />
      <button type="button">after</button>
    </div>
  );
}

async function connect(): Promise<void> {
  await host.connect(
    <Provider def={DEF} bridge={host.bridge}>
      <Dashboard />
    </Provider>
  );
}

type Sync = {
  id: number;
  params: { embeds: Array<Record<string, unknown>> };
};
const syncs = () => host.sent("lobu/embeds/sync") as Sync[];

async function answer(request: { id: number }, result: unknown) {
  await act(async () => {
    host.send({ jsonrpc: "2.0", id: request.id, result });
    await frames();
  });
}

const slot = (id: string) =>
  host.container.querySelector(`[data-lobu-embed="${id}"]`) as HTMLElement;

describe("EmbeddedView", () => {
  test("reports every slot as its own instance and follows the host's answer", async () => {
    await connect();
    const first = syncs().at(-1)!;
    expect(first.params.embeds.map((e) => [e.id, e.view, e.params])).toEqual([
      ["left", "pipeline", { region: "emea", page: 0 }],
      ["right", "pipeline", { region: "amer" }],
    ]);
    expect(first.params.embeds[0].rect).toEqual({
      x: expect.any(Number),
      y: expect.any(Number),
      width: expect.any(Number),
      height: expect.any(Number),
    });
    // Nothing of the child renders in this frame.
    expect(host.container.querySelector("iframe")).toBeNull();

    await answer(first, {
      embeds: [
        { id: "left", status: "mounted" },
        { id: "right", status: "refused", reason: "cycle" },
      ],
    });
    expect(slot("left").dataset.state).toBe("mounted");
    expect(slot("right").textContent).toContain("already contains it");

    await act(async () => {
      host.send({
        jsonrpc: "2.0",
        method: "lobu/notifications/embed-size",
        params: { id: "left", height: 312 },
      });
      await frames();
    });
    expect(slot("left").style.height).toBe("312px");

    // A changed starting param re-reports that slot; the other is unchanged.
    await act(async () => {
      setRegion("apac");
    });
    // Effects flush when act ends; the sync goes out on the next frame.
    await act(frames);
    expect(
      syncs()
        .at(-1)!
        .params.embeds.map((e) => e.params)
    ).toEqual([{ region: "apac", page: 0 }, { region: "amer" }]);
  });

  test("says so in the slot when the host does not mount embedded views", async () => {
    await connect();
    const request = syncs().at(-1)!;
    await act(async () => {
      host.send({
        jsonrpc: "2.0",
        id: request.id,
        error: { code: -32601, message: "Method not found" },
      });
      await frames();
    });
    expect(slot("left").dataset.state).toBe("unsupported");
    expect(slot("left").textContent).toContain(
      "Open this page in the Lobu app"
    );
    // No further syncs to a host that cannot answer them.
    const count = syncs().length;
    await act(async () => {
      setRegion("apac");
    });
    // Effects flush when act ends; the sync goes out on the next frame.
    await act(frames);
    expect(syncs()).toHaveLength(count);
  });

  test("moves keyboard focus into the child and back out on either side", async () => {
    await connect();
    await answer(syncs().at(-1)!, {
      embeds: [
        { id: "left", status: "mounted" },
        { id: "right", status: "mounted" },
      ],
    });
    const enter = slot("left").querySelector("button") as HTMLElement;
    await act(async () => {
      enter.focus();
      await frames();
    });
    const focus = host.sent("lobu/embeds/focus");
    expect(focus.map((m) => m.params)).toEqual([
      { id: "left", direction: "forward" },
    ]);

    await act(async () => {
      host.send({
        jsonrpc: "2.0",
        method: "lobu/notifications/embed-focus",
        params: { id: "left", direction: "forward" },
      });
      await frames();
    });
    const doc = host.dom.window.document;
    expect(slot("left").contains(doc.activeElement)).toBe(true);
    expect(doc.activeElement?.getAttribute("tabindex")).toBe("-1");

    // Backward lands on the slot's entry without re-entering the child.
    await act(async () => {
      host.send({
        jsonrpc: "2.0",
        method: "lobu/notifications/embed-focus",
        params: { id: "left", direction: "backward" },
      });
      await frames();
    });
    expect(doc.activeElement).toBe(enter);
    expect(host.sent("lobu/embeds/focus")).toHaveLength(1);
  });
});
