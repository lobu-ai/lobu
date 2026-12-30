import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../land.sh", import.meta.url));
interface Scenario {
  protection?: Array<string[] | null>;
  checks?: Record<string, string>;
  statuses?: Record<string, string>;
  runs?: Array<[name: string, conclusion: string, suite: number]>;
  fillerRuns?: number;
  pages?: number;
  rulesetChecks?: string[];
  mergeState?: string[];
  private?: boolean;
  rule?: object | null;
  rulesets?: number;
  graphqlError?: boolean;
  missingRef?: boolean;
  changedHead?: boolean;
  changedLocalAndRemote?: boolean;
  changedBase?: boolean;
  mergePending?: boolean;
  mergeReadError?: boolean;
  branch?: string;
  openPrs?: number[] | null;
  headReadError?: boolean;
}

function run(
  scenario: Scenario = {},
  options: {
    required?: string;
    merge?: boolean;
    number?: string;
    submodule?: string;
    child?: boolean;
    uninitializedChild?: boolean;
  } = {}
) {
  const root = mkdtempSync(join(tmpdir(), "land-command-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const git = (cwd: string, args: string[]) => {
    const r = spawnSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd, encoding: "utf8" }
    );
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout.trim();
  };
  const init = (cwd: string, content: string) => {
    mkdirSync(cwd, { recursive: true });
    git(cwd, ["init", "-q", "-b", "main"]);
    git(cwd, ["config", "core.hooksPath", join(root, "empty-hooks")]);
    writeFileSync(join(cwd, "fixture"), content);
    git(cwd, ["add", "--", "fixture"]);
    git(cwd, ["commit", "-qm", "fixture"]);
  };
  try {
    const repo = join(root, "repo");
    init(repo, "parent");
    let target = repo;
    if (options.child) {
      const source = join(root, "child-source");
      init(source, "child");
      git(repo, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        "-q",
        source,
        "packages/frontend",
      ]);
      target = join(repo, "packages/frontend");
      if (options.uninitializedChild) {
        git(repo, ["submodule", "deinit", "-f", "--", "packages/frontend"]);
      }
    }
    const head = git(target, ["rev-parse", "HEAD"]);
    const settings = {
      head,
      protection: [["unit", "review"]],
      checks: { unit: "success" },
      statuses: { review: "success" },
      ...scenario,
    };
    const state = join(root, "state.json");
    writeFileSync(
      state,
      JSON.stringify({
        calls: [],
        views: 0,
        mergeReads: 0,
        protection: 0,
        clock: 0,
      })
    );
    const gh = join(bin, "gh");
    writeFileSync(
      gh,
      `#!/usr/bin/env bun
const fs = require("node:fs");
const s = JSON.parse(process.env.LAND_SCENARIO);
const file = process.env.LAND_STATE;
const state = JSON.parse(fs.readFileSync(file, "utf8"));
const args = process.argv.slice(2);
state.calls.push({ args, cwd: process.cwd() });
function finish(value, code = 0) { fs.writeFileSync(file, JSON.stringify(state)); if (value) console.log(value); process.exit(code); }
if (args[0] === "repo" && s.private !== undefined) finish("example/project");
if (args[0] === "api" && args[1] === "graphql" && s.private !== undefined) {
  if (s.graphqlError) finish("", 1);
  finish(JSON.stringify({ data: { repository: { isPrivate: s.private, ref: s.missingRef ? null : { branchProtectionRule: s.rule ?? null }, rulesets: { totalCount: s.rulesets ?? 0 } } } }));
}
// Everything else must work where GraphQL is refused, as in cloud sessions.
if (args[0] !== "api" || args[1] === "graphql") finish("GraphQL is not available", 1);
const filter = args.includes("--jq") ? args[args.indexOf("--jq") + 1] : ".";
function reply(value) {
  const { execFileSync } = require("node:child_process");
  finish(execFileSync("jq", ["-rc", filter], { input: JSON.stringify(value), encoding: "utf8" }).trim());
}
if (args[1] === "-X") {
  if (args[2] !== "PUT" || !args[3].endsWith("/pulls/7/merge")) finish("unexpected write", 2);
  if (s.mergeReadError) finish("", 1);
  reply({ merged: !s.mergePending, sha: "c".repeat(40) });
}
const url = new URL(args[1], "https://api.example.invalid/");
const path = decodeURI(url.pathname);
const page = (key, items) => {
  const number = Number(url.searchParams.get("page"));
  const size = Number(url.searchParams.get("per_page"));
  reply({ total_count: items.length, [key]: number > (s.pages ?? Infinity) ? [] : items.slice((number - 1) * size, number * size) });
};
if (path.endsWith("/pulls")) {
  if (s.openPrs === null) finish("", 1);
  reply(url.searchParams.get("state") === "open" ? s.openPrs.map((number) => ({ number })) : []);
}
if (path.endsWith("/pulls/7")) {
  if (filter.includes("head.sha")) {
    if (s.headReadError) finish("", 1);
    const count = state.views++;
    reply({ head: { sha: count && s.changedHead ? "b".repeat(40) : (state.head ?? s.head) }, base: { ref: count && s.changedBase ? "other" : (s.branch ?? "main") } });
  }
  reply({ head: { ref: "feature" }, mergeable_state: s.mergeState?.[Math.min(state.mergeReads++, s.mergeState.length - 1)] ?? "clean" });
}
if (path.includes("/rules/branches/")) reply([{ type: "deletion" }, { type: "required_status_checks", parameters: { required_status_checks: (s.rulesetChecks ?? []).map((context) => ({ context })) } }]);
if (path.includes("/branches/")) {
  const contexts = s.protection[Math.min(state.protection++, s.protection.length - 1)];
  if (contexts === null) finish("", 1);
  reply({ protection: { required_status_checks: { contexts, checks: [] } } });
}
if (path.endsWith("/check-runs")) {
  if (s.changedLocalAndRemote && !state.head) {
    const { execFileSync } = require("node:child_process");
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "--no-verify", "-qm", "changed"]);
    state.head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  }
  const filler = Array.from({ length: s.fillerRuns ?? 0 }, (_, i) => ["filler-" + i, "success", 1]);
  const runs = [...filler, ...(s.runs ?? Object.entries(s.checks).map(([name, conclusion]) => [name, conclusion, 1]))];
  page("check_runs", runs.map(([name, conclusion, suite], id) => ({
    id, name, app: { slug: "actions" }, check_suite: { id: suite }, html_url: "https://example.invalid/check",
    status: conclusion === "pending" ? "in_progress" : "completed", conclusion: conclusion === "pending" ? null : conclusion,
  })));
}
// Suites 1 and 2 are two runs of one workflow; suite 3 is another workflow.
if (path.endsWith("/actions/runs")) page("workflow_runs", [1, 2, 3].map((id) => ({ check_suite_id: id, workflow_id: id === 3 ? 20 : 10, event: "pull_request" })));
if (path.endsWith("/status")) page("statuses", Object.entries(s.statuses).map(([context, state]) => ({ context, state, target_url: null })));
finish("unexpected mock gh command: " + args.join(" "), 2);
`
    );
    chmodSync(gh, 0o755);
    writeFileSync(join(bin, "sleep"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(bin, "sleep"), 0o755);
    writeFileSync(
      join(bin, "date"),
      `#!/usr/bin/env bun
const fs = require("node:fs");
const file = process.env.LAND_STATE;
const state = JSON.parse(fs.readFileSync(file, "utf8"));
console.log(1000 + 120 * state.clock++);
fs.writeFileSync(file, JSON.stringify(state));
`
    );
    chmodSync(join(bin, "date"), 0o755);
    const result = spawnSync("bash", [script], {
      cwd: repo,
      encoding: "utf8",
      timeout: 10000,
      env: {
        ...process.env,
        N: options.number ?? "7",
        CHECK_ONLY: options.merge ? "0" : "1",
        TIMEOUT_MIN: "1",
        REQUIRED_CHECKS: options.required ?? "",
        SUBMODULE: options.submodule ?? "",
        LAND_SCENARIO: JSON.stringify(settings),
        LAND_STATE: state,
        PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      },
    });
    const calls = JSON.parse(readFileSync(state, "utf8")).calls as Array<{
      args: string[];
      cwd: string;
    }>;
    return { ...result, calls, head, target: realpathSync(target) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const merged = (r: ReturnType<typeof run>) =>
  r.calls.some((c) => c.args.includes("PUT"));

describe("land command policy", () => {
  it("accepts passing and skipped required checks", () => {
    expect(run().status).toBe(0);
    expect(run({ checks: { unit: "skipped" } }).status).toBe(0);
  });
  it("finds the open pull request of the current branch", () => {
    const found = run({ openPrs: [7] }, { number: "" });
    expect(found.status, found.stderr).toBe(0);
    expect(found.stdout).toContain("resolved PR #7");
    expect(run({ openPrs: [] }, { number: "" }).stderr).toContain("no open PR");
    expect(run({ openPrs: null }, { number: "" }).stderr).toContain(
      "could not query GitHub"
    );
  });
  it("refuses when GitHub cannot return the pull request head", () => {
    const r = run({ headReadError: true }, { merge: true });
    expect(r.status).not.toBe(0);
    expect(merged(r)).toBe(false);
  });
  for (const [name, checks] of Object.entries({
    failed: { unit: "success", security: "failure" },
    unreported: { unit: "success" },
  })) {
    it(`refuses a ${name} check required only through a ruleset`, () => {
      const r = run(
        { checks, rulesetChecks: ["security"] },
        { required: "unit", merge: true }
      );
      expect(r.status).not.toBe(0);
      expect(merged(r)).toBe(false);
    });
  }
  it("reads commit statuses as well as check runs", () => {
    for (const review of ["failure", "error", "pending"]) {
      const r = run({ statuses: { review } }, { merge: true });
      expect(r.status).not.toBe(0);
      expect(merged(r)).toBe(false);
    }
  });
  it("finds a failed required check beyond the first page", () => {
    const late = { fillerRuns: 150, checks: { unit: "failure" } };
    const r = run(late, { merge: true });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("FAILING checks");
    expect(merged(r)).toBe(false);
    expect(run({ ...late, checks: { unit: "success" } }).status).toBe(0);
  });
  it("does not merge from a check list that ended early", () => {
    const r = run(
      { runs: [["unit", "success", 1]], fillerRuns: 150, pages: 1 },
      { merge: true }
    );
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("TIMED OUT");
    expect(merged(r)).toBe(false);
  });
  it("lets a rerun replace only the same workflow's result", () => {
    const replaced = run({
      runs: [
        ["unit", "cancelled", 1],
        ["unit", "success", 2],
      ],
    });
    expect(replaced.status, replaced.stderr).toBe(0);
    const reruns: Scenario["runs"][] = [
      [
        ["unit", "success", 1],
        ["unit", "failure", 2],
      ],
      [
        ["unit", "failure", 1],
        ["unit", "success", 3],
      ],
    ];
    for (const runs of reruns) {
      const r = run({ runs }, { merge: true });
      expect(r.status).not.toBe(0);
      expect(merged(r)).toBe(false);
    }
  });
  it("does not merge a pull request GitHub reports as blocked", () => {
    for (const mergeState of [["blocked"], ["behind"], ["unknown"]]) {
      const r = run({ mergeState }, { merge: true });
      expect(r.status).not.toBe(0);
      expect(merged(r)).toBe(false);
    }
    expect(
      run({ mergeState: ["unknown", "clean"] }, { merge: true }).status
    ).toBe(0);
  });
  it("permits explicit checks only after confirming an unprotected private repo", () => {
    const r = run(
      { protection: [null], private: true },
      { required: "unit,review" }
    );
    expect(r.status, r.stderr).toBe(0);
    expect(merged(r)).toBe(false);
  });
  it("also handles an empty protection list with explicit checks", () => {
    expect(
      run({ protection: [[]], private: true }, { required: "unit,review" })
        .status
    ).toBe(0);
  });
  for (const [name, policy] of Object.entries({
    public: { private: false },
    protected: { rule: { id: "synthetic-rule" } },
    inheritedRuleset: { rulesets: 1 },
    missingBranch: { missingRef: true },
    unavailable: { graphqlError: true },
  })) {
    it(`refuses explicit fallback when policy is ${name}`, () => {
      const r = run(
        { protection: [null], private: true, ...policy },
        { required: "unit,review", merge: true }
      );
      expect(r.status).not.toBe(0);
      expect(merged(r)).toBe(false);
    });
  }
  it("does not infer requirements when the caller supplied none", () => {
    expect(run({ protection: [null] }).status).not.toBe(0);
  });
  for (const conclusion of ["failure", "cancelled", "pending", "unknown"]) {
    it(`does not merge a required ${conclusion} check`, () => {
      const r = run({ checks: { unit: conclusion } }, { merge: true });
      expect(r.status).not.toBe(0);
      expect(merged(r)).toBe(false);
    });
  }
  it("refuses a required check which has never reported", () => {
    for (const scenario of [{ checks: {} }, { statuses: {} }]) {
      const r = run(scenario, { merge: true });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("never reported");
      expect(merged(r)).toBe(false);
    }
  });
  it("unions explicit checks with GitHub requirements instead of replacing them", () => {
    expect(run({ statuses: {} }, { required: "unit" }).status).not.toBe(0);
    expect(run({}, { required: "security" }).status).not.toBe(0);
  });
  it("refuses newly added protection requirements before merging", () => {
    const r = run(
      { protection: [null, ["security"]], private: true },
      { required: "unit,review", merge: true }
    );
    expect(r.status).not.toBe(0);
    expect(merged(r)).toBe(false);
  });
  for (const change of [
    "changedHead",
    "changedBase",
    "changedLocalAndRemote",
  ] as const) {
    it(`refuses ${change} during the wait`, () => {
      const r = run({ [change]: true }, { merge: true });
      expect(r.status).not.toBe(0);
      expect(merged(r)).toBe(false);
    });
  }
  it("merges normally, locks the exact SHA and never requests admin bypass", () => {
    const r = run({}, { merge: true });
    expect(r.status, r.stderr).toBe(0);
    const args = r.calls.find((c) => c.args.includes("PUT"))?.args;
    expect(args).toContain("merge_method=squash");
    expect(args).toContain(`sha=${r.head}`);
    expect(r.stdout).toContain(`squash commit: ${"c".repeat(40)}`);
  });
  for (const state of ["mergePending", "mergeReadError"] as const) {
    it(`does not report a completed merge when ${state}`, () => {
      const r = run({ [state]: true }, { merge: true });
      expect(r.status).not.toBe(0);
      expect(r.stdout).not.toContain("merged. squash commit:");
      expect(r.stdout).not.toContain("Prod-visible?");
    });
  }
  it("reads the PR target branch rather than assuming main", () => {
    const r = run({ branch: "release/next" });
    expect(r.status, r.stderr).toBe(0);
    expect(
      r.calls.some((c) => c.args[1].includes("/branches/release%2Fnext"))
    ).toBe(true);
  });
  it("runs the parent helper against a registered submodule", () => {
    const r = run({}, { submodule: "packages/frontend", child: true });
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls.every((c) => c.cwd === r.target)).toBe(true);
  });
  it("refuses an arbitrary unregistered submodule path", () => {
    const r = run({}, { submodule: "../other", merge: true });
    expect(r.status).not.toBe(0);
    expect(merged(r)).toBe(false);
  });
  it("refuses an uninitialized submodule before querying the parent repository", () => {
    const r = run(
      {},
      {
        submodule: "packages/frontend",
        child: true,
        uninitializedChild: true,
        merge: true,
      }
    );
    expect(r.status).not.toBe(0);
    expect(r.calls).toEqual([]);
  });
  it("rejects an incomplete explicit check list", () => {
    expect(
      run({ protection: [null] }, { required: "unit,,review" }).status
    ).not.toBe(0);
  });
});
