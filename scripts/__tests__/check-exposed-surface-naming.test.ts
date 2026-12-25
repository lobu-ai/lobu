/**
 * The naming guard is only worth having if it actually fails on a regression.
 *
 * These fixtures mutate a scratch copy of the real scanned files, run the guard
 * as a subprocess, and assert the exit code — the same signal `make pre-pr` and
 * CI act on.
 */

import { copyFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "bun:test";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const GUARD = join(REPO_ROOT, "scripts/check-exposed-surface-naming.ts");
const NAMESPACE_FILE = join(
  REPO_ROOT,
  "packages/server/src/sandbox/namespaces/automations.ts"
);
const CONTRACT_FILE = join(
  REPO_ROOT,
  "packages/core/src/contracts/tools/manage-entity.ts"
);
const PUBLIC_ACTIVITY_FILE = join(
  REPO_ROOT,
  "packages/server/src/tools/admin/manage_operations/activity-feed.ts"
);
const METHOD_METADATA_FILE = join(
  REPO_ROOT,
  "packages/server/src/sandbox/method-metadata.ts"
);
const GENERIC_BEHAVIOR_PROBE_FILE = join(
  REPO_ROOT,
  "packages/core/src/guard-probe.json"
);
/**
 * The AppKit exemption is content-shaped, not path-scoped, so a main-repo probe
 * exercises it. A probe under `packages/owletto` would instead pass vacuously on
 * a checkout without the submodule, which the guard skips.
 */
const APPKIT_BEHAVIOR_PROBE_FILE = join(
  REPO_ROOT,
  "packages/core/src/guard-probe.swift"
);
const RETIRED_PATH_PROBE_FILE = join(
  REPO_ROOT,
  "packages/core/src/watcher-probe.bin"
);
const ROOT_AGENT_FILE = join(REPO_ROOT, "AGENTS.md");

const touched: string[] = [];
const created: string[] = [];

function mutate(file: string, anchor: string, insert: string): void {
  // Back up only on first touch: a fixture that mutates the same file twice
  // would otherwise overwrite the pristine copy with an already-mutated one and
  // leave the repo dirty after the run.
  if (!touched.includes(file)) {
    copyFileSync(file, `${file}.guardbak`);
    touched.push(file);
  }
  const source = readFileSync(file, "utf8");
  const at = source.indexOf(anchor);
  if (at < 0) throw new Error(`anchor not found in ${file}: ${anchor}`);
  writeFileSync(file, source.slice(0, at) + insert + source.slice(at));
}

function create(file: string, contents: string): void {
  created.push(file);
  writeFileSync(file, contents);
}

function runGuard(): number {
  const result = Bun.spawnSync(["bun", GUARD], { cwd: REPO_ROOT });
  return result.exitCode;
}

afterEach(() => {
  for (const file of touched.splice(0)) {
    copyFileSync(`${file}.guardbak`, file);
    rmSync(`${file}.guardbak`, { force: true });
  }
  for (const file of created.splice(0)) {
    rmSync(file, { force: true });
  }
});

describe("check-exposed-surface-naming", () => {
  it("passes on the clean tree", () => {
    expect(runGuard()).toBe(0);
  });

  it("allows an exact external platform behavior option", () => {
    create(GENERIC_BEHAVIOR_PROBE_FILE, '{"behavior":"smooth"}\n');
    expect(runGuard()).toBe(0);
  });

  it.each([
    ['await page.unrouteAll({ behavior: "wait" });', 0],
    ["await context.unrouteAll({ behavior: 'wait' });", 0],
    ['const options = { behavior: "wait" };', 1],
    ['page.unrouteAllLater({ behavior: "wait" });', 1],
    ['page.unrouteAll({ behavior: "product" });', 1],
    ['page.unrouteAll({ behavior: "wait" }); // Behavior run', 1],
  ])("keeps the Playwright teardown exception narrow: %s", (source, code) => {
    create(GENERIC_BEHAVIOR_PROBE_FILE, `${source}\n`);
    expect(runGuard()).toBe(code);
  });

  it.each([
    ["html { scroll-behavior: smooth; }", 0],
    ["body { overscroll-behavior: none; }", 0],
    [".pane { overscroll-behavior-y: contain; }", 0],
    [".pane { overscroll-behavior-inline: auto; }", 0],
    ["const overscrollBehaviorRun = 1;", 1],
    ["body { overscroll-behavior: none; } /* Behavior run */", 1],
  ])("keeps the CSS scroll property exception exact: %s", (source, code) => {
    create(GENERIC_BEHAVIOR_PROBE_FILE, `${source}\n`);
    expect(runGuard()).toBe(code);
  });

  it("allows exact AppKit behavior property and type spellings", () => {
    create(
      APPKIT_BEHAVIOR_PROBE_FILE,
      "panel.collectionBehavior = NSWindow.CollectionBehavior.stationary\n" +
        "web.scrollView.contentInsetAdjustmentBehavior = .never\n" +
        "form.scrollBounceBehavior(.basedOnSize)\n" +
        "panel.animationBehavior = .none\n"
    );
    expect(runGuard()).toBe(0);
  });

  it("allows the exact Chrome sidePanel identifiers", () => {
    // The extension calls these as members and stubs them as bare property
    // keys, so both spellings have to survive the gate. Without this, keeping
    // the calling file scanned means renaming a Chrome API — which is how #863
    // broke the toolbar icon.
    create(
      GENERIC_BEHAVIOR_PROBE_FILE,
      "chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })\n" +
        "await chrome.sidePanel.getPanelBehavior()\n" +
        "const stub = { setPanelBehavior: fake }\n"
    );
    expect(runGuard()).toBe(0);
  });

  it("does not exempt an owned key that merely resembles the Chrome name", () => {
    create(GENERIC_BEHAVIOR_PROBE_FILE, '{"panelBehavior":"owned"}\n');
    expect(runGuard()).toBe(1);
  });

  it("does not exempt an owned AppKit-shaped behavior key", () => {
    create(GENERIC_BEHAVIOR_PROBE_FILE, '{"collectionBehavior":"owned"}\n');
    expect(runGuard()).toBe(1);
  });

  it("does not turn the generic-option exception into a product-term escape", () => {
    create(GENERIC_BEHAVIOR_PROBE_FILE, '{"behavior":"product"}\n');
    expect(runGuard()).toBe(1);
  });

  it.each([
    [
      "a public response type",
      PUBLIC_ACTIVITY_FILE,
      "\tautomation_id?: number;",
      "\tbehavior: 'merge' | 'replace';\n",
    ],
    [
      "SDK discovery prose",
      METHOD_METADATA_FILE,
      "export ",
      "export const guardProbe = \"Pass behavior: 'merge' to combine rows\";\n",
    ],
  ])("does not apply the platform option exception to %s", (_surface, file, anchor, insert) => {
    mutate(file, anchor, insert);
    expect(runGuard()).toBe(1);
  });

  it("fails on a retired term in a binary file path", () => {
    create(RETIRED_PATH_PROBE_FILE, "\0binary fixture");
    expect(runGuard()).toBe(1);
  });

  it("fails on retired British-spelling product prose", () => {
    create(
      GENERIC_BEHAVIOR_PROBE_FILE,
      '{"description":"Two Behaviour runs are racing"}\n'
    );
    expect(runGuard()).toBe(1);
  });

  it("fails on generic lowercase prose in owned live files", () => {
    create(
      GENERIC_BEHAVIOR_PROBE_FILE,
      '{"description":"Preserve the existing behavior"}\n'
    );
    expect(runGuard()).toBe(1);
  });

  it("scans live agent instructions for retired product prose", () => {
    mutate(
      ROOT_AGENT_FILE,
      "## Repo map",
      "A Behavior run is still documented here.\n\n"
    );
    expect(runGuard()).toBe(1);
  });

  it("fails on a snake_case wire key in a TypeBox tool contract", () => {
    mutate(
      CONTRACT_FILE,
      "  automation_source: Type.Optional(",
      "  watcher_source: Type.Optional(Type.Number()),\n"
    );
    expect(runGuard()).toBe(1);
  });

  it("fails on a camelCase key in a TypeBox tool contract", () => {
    mutate(
      CONTRACT_FILE,
      "  automation_source: Type.Optional(",
      "  watcherId: Type.Optional(Type.String()),\n"
    );
    expect(runGuard()).toBe(1);
  });

  it("fails on a banned key in a plain public response type", () => {
    mutate(
      PUBLIC_ACTIVITY_FILE,
      "\tautomation_id?: number;",
      "\twatcher_id?: number;"
    );
    expect(runGuard()).toBe(1);
  });

  it("fails on a banned key in an exported namespace input type", () => {
    mutate(
      NAMESPACE_FILE,
      "export interface",
      "export interface GuardFixtureDirect { watcher_id: number }\n\n"
    );
    expect(runGuard()).toBe(1);
  });
});
