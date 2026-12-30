/**
 * The frame is sandboxed, so a view can only navigate by asking the host.
 * A relative href resolves against the workspace root the shell names, so
 * every host (the web app, Claude, any MCP Apps host) receives an absolute
 * URL; `Link` never lets the iframe follow the anchor itself.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { defineView, Provider, useHost } from "../api.js";
import { Link } from "../components.js";
import { fakeHost, tick } from "./host-harness.js";

let opened: Promise<unknown> | null = null;

function OpensProgrammatically() {
  const { openLink } = useHost();
  return (
    <button
      type="button"
      onClick={() => {
        opened = openLink("flat/moda-3").then(
          () => null,
          (error: unknown) => error
        );
      }}
    >
      open
    </button>
  );
}

function OpensRecord() {
  const { openRecord } = useHost();
  return (
    <button
      type="button"
      data-record
      onClick={() => {
        opened = openRecord({ entity_id: 42 }).catch((error) => error);
      }}
    >
      record
    </button>
  );
}

const DEF = defineView({ key: "link-probe", attach: [] });

const host = fakeHost({
  head: '<meta name="lobu-workspace" content="https://app.example/acme/">',
});

beforeEach(() => {
  opened = null;
});

async function connect(): Promise<void> {
  await host.connect(
    <Provider def={DEF} bridge={host.bridge}>
      <Link href="flat/moda-3">Moda 3+1</Link>
      <OpensProgrammatically />
      <OpensRecord />
    </Provider>
  );
}

function openRequests(): Array<{ id: number; params: { url: string } }> {
  return host.sent("ui/open-link") as Array<{
    id: number;
    params: { url: string };
  }>;
}

describe("links", () => {
  test("record opening uses native peek and preserves a host refusal", async () => {
    await connect();
    await act(async () => {
      host.container
        .querySelector("[data-record]")
        ?.dispatchEvent(
          new host.dom.window.MouseEvent("click", { bubbles: true })
        );
      await tick();
    });
    const request = host.sent("lobu/open-record")[0];
    await act(async () => {
      host.send({ jsonrpc: "2.0", id: request.id, result: { mode: "peek" } });
      await tick();
    });
    expect(await opened).toEqual({ mode: "peek" });
    await act(async () => {
      host.container
        .querySelector("[data-record]")
        ?.dispatchEvent(
          new host.dom.window.MouseEvent("click", { bubbles: true })
        );
      await tick();
    });
    const refused = host.sent("lobu/open-record").at(-1)!;
    await act(async () => {
      host.send({
        jsonrpc: "2.0",
        id: refused.id,
        error: { code: -32000, message: "Record access denied" },
      });
      await tick();
    });
    expect(await opened).toBeInstanceOf(Error);
    expect(((await opened) as Error).message).toBe("Record access denied");
    expect(openRequests()).toHaveLength(0);
  });

  test("an unsupported peek extension resolves the authorized record URL before opening a page", async () => {
    await connect();
    await act(async () => {
      host.container
        .querySelector("[data-record]")
        ?.dispatchEvent(
          new host.dom.window.MouseEvent("click", { bubbles: true })
        );
      await tick();
    });
    const request = host.sent("lobu/open-record")[0];
    await act(async () => {
      host.send({
        jsonrpc: "2.0",
        id: request.id,
        error: { code: -32601, message: "Unsupported method" },
      });
      await tick();
    });
    const read = host.sent("tools/call")[0];
    await act(async () => {
      host.send({
        jsonrpc: "2.0",
        id: read.id,
        result: {
          structuredContent: {
            action: "get",
            entity: { view_url: "https://app.example/acme/fixture/record" },
          },
        },
      });
      await tick();
    });
    const navigation = openRequests().at(-1)!;
    expect(navigation.params.url).toBe(
      "https://app.example/acme/fixture/record"
    );
    await act(async () => {
      host.send({ jsonrpc: "2.0", id: navigation.id, result: {} });
      await tick();
    });
    expect(await opened).toEqual({ mode: "page" });
  });

  test("a middle click opens through the host instead of navigating the sandbox", async () => {
    await connect();
    const click = new host.dom.window.MouseEvent("auxclick", {
      button: 1,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      host.container.querySelector("a")?.dispatchEvent(click);
      await tick();
    });
    expect(click.defaultPrevented).toBe(true);
    expect(openRequests().map((r) => r.params.url)).toEqual([
      "https://app.example/acme/flat/moda-3",
    ]);
    const [request] = openRequests();
    await act(async () => {
      host.send({ jsonrpc: "2.0", id: request?.id, result: {} });
      await tick();
    });
  });

  test("a Link click asks the host to open its workspace URL and stays in the frame", async () => {
    await connect();
    const anchor = host.container.querySelector("a");
    expect(anchor?.getAttribute("href")).toBe(
      "https://app.example/acme/flat/moda-3"
    );
    const click = new host.dom.window.MouseEvent("click", {
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      anchor?.dispatchEvent(click);
      await tick();
    });
    expect(click.defaultPrevented).toBe(true);
    expect(openRequests().map((r) => r.params.url)).toEqual([
      "https://app.example/acme/flat/moda-3",
    ]);
    const [request] = openRequests();
    await act(async () => {
      host.send({ jsonrpc: "2.0", id: request?.id, result: {} });
      await tick();
    });
  });

  test("openLink rejects with the host's reason when it declines", async () => {
    await connect();
    await act(async () => {
      host.container.querySelector("button")?.click();
      await tick();
    });
    const [request] = openRequests();
    expect(request?.params.url).toBe("https://app.example/acme/flat/moda-3");
    await act(async () => {
      host.send({
        jsonrpc: "2.0",
        id: request?.id,
        result: { isError: true, content: [{ type: "text", text: "blocked" }] },
      });
      await tick();
    });
    expect(((await opened) as Error).message).toBe("blocked");
  });
});
