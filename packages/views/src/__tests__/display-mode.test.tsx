/**
 * One view renders a summary as a card and the full view on its own surface.
 * The host says which through the standard MCP Apps `displayMode` and
 * `containerDimensions`, and the view asks for fullscreen with
 * `ui/request-display-mode` ("See all"), keeping its mode when declined.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { type DisplayMode, defineView, Provider, useHost } from "../api.js";
import { fakeHost, tick } from "./host-harness.js";

let seen: { displayMode: DisplayMode; maxHeight?: number } | null = null;
let granted: Promise<unknown> | null = null;

function Probe() {
  const { displayMode, container, requestDisplayMode } = useHost();
  seen = { displayMode, maxHeight: container.maxHeight };
  return (
    <button
      type="button"
      onClick={() => {
        granted = requestDisplayMode("fullscreen");
      }}
    >
      See all
    </button>
  );
}

const DEF = defineView({ key: "display-probe", attach: [] });

const host = fakeHost();

async function connect(hostContext: Record<string, unknown>): Promise<void> {
  const init = await host.connect(
    <Provider def={DEF} bridge={host.bridge}>
      <Probe />
    </Provider>,
    { hostContext }
  );
  expect(init.params.appCapabilities).toEqual({
    availableDisplayModes: ["inline", "fullscreen"],
  });
}

async function answerModeRequest(mode: string): Promise<unknown> {
  await act(async () => {
    host.container.querySelector("button")?.click();
    await tick();
  });
  const request = host.sent("ui/request-display-mode")[0] as
    | { id: number; params: { mode: string } }
    | undefined;
  expect(request?.params).toEqual({ mode: "fullscreen" });
  await act(async () => {
    host.send({ jsonrpc: "2.0", id: request?.id, result: { mode } });
    await tick();
  });
  return granted;
}

describe("display modes", () => {
  beforeEach(() => {
    seen = null;
    granted = null;
  });

  test("a card reads inline and its height budget from the host", async () => {
    await connect({
      displayMode: "inline",
      containerDimensions: { maxWidth: 850, maxHeight: 320 },
    });
    expect(seen).toEqual({ displayMode: "inline", maxHeight: 320 });
  });

  test("a host that names no mode is a card", async () => {
    await connect({});
    expect(seen?.displayMode).toBe("inline");
  });

  test("See all asks for fullscreen and follows the host's change", async () => {
    await connect({ displayMode: "inline" });
    expect(await answerModeRequest("fullscreen")).toBe("fullscreen");
    await act(async () => {
      host.send({
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: {
          displayMode: "fullscreen",
          containerDimensions: { width: 460 },
        },
      });
      await tick();
    });
    expect(seen).toEqual({ displayMode: "fullscreen", maxHeight: undefined });
  });

  test("a declined request keeps the current mode", async () => {
    await connect({ displayMode: "inline" });
    expect(await answerModeRequest("inline")).toBe("inline");
    expect(seen?.displayMode).toBe("inline");
  });
});

describe("size reporting", () => {
  // The server's bootstrap mounts Provider directly (not mountView), so the
  // provider itself must tell the host how tall the view is; otherwise every
  // frame stays at the host's minimum height and a card never clips.
  test("a provider mounted directly reports its document size", async () => {
    await connect({ displayMode: "inline" });
    const sizes = host.sent("ui/notifications/size-changed") as Array<{
      params: { width: number; height: number };
    }>;
    expect(sizes.length).toBeGreaterThan(0);
    expect(typeof sizes[0]?.params.height).toBe("number");
  });
});

describe("error reports", () => {
  // React keeps a render error its boundary caught from the window's error
  // event; the provider still tells a host that takes logs.
  test("a view that fails to render reports it to the host", async () => {
    function Broken(): never {
      throw new TypeError("synthetic render failure");
    }
    await host.connect(
      <Provider def={DEF} bridge={host.bridge}>
        <Broken />
      </Provider>,
      { hostContext: {}, hostCapabilities: { logging: {} } }
    );
    expect(
      host.container.querySelector("[data-lobu-render-error]")?.textContent
    ).toContain("synthetic render failure");
    const reports = host
      .sent("notifications/message")
      .map((m) => (m.params as { data: unknown }).data);
    expect(reports[0]).toEqual({
      name: "TypeError",
      message: "synthetic render failure",
    });
  });
});
