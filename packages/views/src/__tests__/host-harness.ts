import { afterEach, beforeEach } from "bun:test";
import { JSDOM } from "jsdom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ViewBridge } from "../bridge.js";

type Message = Record<string, any>;

export async function tick(): Promise<void> {
  await new Promise((r) => setTimeout(r, 0));
}

/**
 * A React root in jsdom whose bridge talks to a fake host, set up and torn
 * down around every test in the file that calls this. `posted` holds what the
 * view sent; `send` delivers a message from the host.
 */
export function fakeHost({
  head = "",
  requestTimeoutMs = 10_000,
  animationFrames = false,
  settle = tick,
} = {}) {
  const host = {
    dom: undefined as unknown as JSDOM,
    root: undefined as unknown as Root,
    bridge: undefined as unknown as ViewBridge,
    container: undefined as unknown as HTMLElement,
    posted: [] as Message[],
    sent: (method: string) => host.posted.filter((m) => m.method === method),
    toolCalls: () => host.sent("tools/call"),
    send(data: unknown): void {
      const event = new host.dom.window.MessageEvent("message", { data });
      Object.defineProperty(event, "source", { value: host.dom.window });
      host.dom.window.dispatchEvent(event);
    },
    /** Render `view` and answer its `ui/initialize`, which is returned. */
    async connect(view: ReactNode, result: object = { hostContext: {} }) {
      await act(async () => {
        host.root.render(view);
        await settle();
      });
      const [init] = host.sent("ui/initialize");
      if (!init) throw new Error("the view did not send ui/initialize");
      await act(async () => {
        host.send({ jsonrpc: "2.0", id: init.id, result });
        await settle();
      });
      return init;
    },
    async notify(method: string, params: object): Promise<void> {
      await act(async () => {
        host.send({ jsonrpc: "2.0", method, params });
        await settle();
        await settle();
      });
    },
  };
  let globals: string[] = [];

  beforeEach(() => {
    host.dom = new JSDOM(
      `<!doctype html><html><head>${head}</head><body></body></html>`,
      { url: "https://views.test/", pretendToBeVisual: true }
    );
    const { window } = host.dom;
    const values = {
      window,
      document: window.document,
      navigator: window.navigator,
      MessageEvent: window.MessageEvent,
      IS_REACT_ACT_ENVIRONMENT: true,
      ...(animationFrames && {
        requestAnimationFrame: window.requestAnimationFrame.bind(window),
        cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
      }),
    };
    globals = Object.keys(values);
    Object.assign(globalThis, values);
    host.posted = [];
    const parent = { postMessage: (m: Message) => host.posted.push(m) };
    host.bridge = new ViewBridge(parent as unknown as Window, null, {
      requestTimeoutMs,
    });
    host.container = window.document.createElement("div");
    window.document.body.appendChild(host.container);
    host.root = createRoot(host.container);
  });

  afterEach(async () => {
    await act(async () => host.root.unmount());
    host.bridge.close();
    for (const key of globals) delete (globalThis as Message)[key];
    host.dom.window.close();
  });

  return host;
}
