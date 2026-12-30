/**
 * A host's MCP Apps style variables (`hostContext.styles.variables`) reach the
 * view's document root, so the shell tokens derived from them take the host's
 * look. Only standard keys are written; anything else a host sends is ignored.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { act } from "react";
import { defineView, Provider } from "../api.js";
import { fakeHost, tick } from "./host-harness.js";

const DEF = defineView({ key: "host-styles-probe", attach: [] });

const host = fakeHost();

function rootVar(name: string): string {
  return host.dom.window.document.documentElement.style.getPropertyValue(name);
}

async function connect(hostContext: Record<string, unknown>): Promise<void> {
  await host.connect(
    <Provider def={DEF} bridge={host.bridge}>
      <p>view</p>
    </Provider>,
    { hostContext }
  );
}

/** The spec's own key list, read from the installed ext-apps types so the
 *  guest's copy cannot drift from the protocol it claims to speak. */
function specStyleKeys(): string[] {
  const entry = Bun.resolveSync(
    "@modelcontextprotocol/ext-apps",
    import.meta.dir
  );
  const types = readFileSync(join(dirname(entry), "spec.types.d.ts"), "utf8");
  const marker = "export type McpUiStyleVariableKey =";
  const start = types.indexOf(marker) + marker.length;
  const union = types.slice(start, types.indexOf(";", start));
  return union.split("|").map((part) => part.trim().slice(1, -1));
}

describe("host style variables", () => {
  test("applies standard keys on connect and ignores anything else", async () => {
    await connect({
      theme: "dark",
      styles: {
        variables: {
          "--color-text-primary": "oklch(0.95 0.02 88)",
          "--color-border-primary": "oklch(0.29 0.01 89)",
          "--font-sans": '"DM Sans", system-ui',
          "--fg": "red",
          "--evil": "url(https://attacker.invalid/x)",
          color: "red",
        },
      },
    });
    expect(rootVar("--color-text-primary")).toBe("oklch(0.95 0.02 88)");
    expect(rootVar("--color-border-primary")).toBe("oklch(0.29 0.01 89)");
    expect(rootVar("--font-sans")).toBe('"DM Sans", system-ui');
    expect(rootVar("--fg")).toBe("");
    expect(rootVar("--evil")).toBe("");
    expect(host.dom.window.document.documentElement.style.color).toBe("");
    expect(
      host.dom.window.document.documentElement.classList.contains("dark")
    ).toBe(true);
  });

  test("a host-context change updates the variables and clears dropped ones", async () => {
    await connect({
      theme: "light",
      styles: {
        variables: {
          "--color-text-primary": "#141414",
          "--color-text-info": "#2f63e8",
        },
      },
    });
    expect(rootVar("--color-text-info")).toBe("#2f63e8");
    await act(async () => {
      host.send({
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: {
          theme: "dark",
          styles: { variables: { "--color-text-primary": "#f3eee2" } },
        },
      });
      await tick();
    });
    expect(rootVar("--color-text-primary")).toBe("#f3eee2");
    expect(rootVar("--color-text-info")).toBe("");
  });

  test("covers every key the MCP Apps spec standardizes", async () => {
    const keys = specStyleKeys();
    expect(keys.length).toBeGreaterThan(70);
    const variables = Object.fromEntries(keys.map((k) => [k, "1px"]));
    await connect({ styles: { variables } });
    const missing = keys.filter((k) => rootVar(k) !== "1px");
    expect(missing).toEqual([]);
  });
});
