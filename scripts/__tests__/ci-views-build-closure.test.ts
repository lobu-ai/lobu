import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

/**
 * The integration jobs once built an inline package list that had lost
 * `packages/views`, so every source-view compile failed in CI while local
 * checkouts passed on a stale dist. They use the shared build graph instead.
 */

const REPO_ROOT = join(import.meta.dir, "..", "..");
const CI_YML = join(REPO_ROOT, ".github", "workflows", "ci.yml");

describe("ci views build closure", () => {
  it("builds the shared package graph in both integration jobs", () => {
    const { jobs } = parse(readFileSync(CI_YML, "utf8"));
    const builds = Object.values(
      jobs as Record<string, { steps?: { name?: string; run?: string }[] }>
    )
      .flatMap((job) => job.steps ?? [])
      .filter((step) => step.name === "Build packages server depends on");
    expect(builds.map((step) => step.run)).toEqual([
      "node scripts/build-packages.mjs --skip-applications",
      "node scripts/build-packages.mjs --skip-applications",
    ]);
  });

  it("builds the server bundle before the repo-scripts artifact test", () => {
    // scripts/__tests__/server-views-vendor.test.ts throws "missing build
    // prerequisite packages/server/dist/server.bundle.mjs" unless the bundle
    // exists, but the unit job's graph build uses --skip-applications (PR
    // #3649 run 35402512013: green locally on a stale dist, red in CI on a
    // clean cache). The unit job must therefore build the server bundle
    // between the graph build and `bun test scripts`.
    const yml = readFileSync(CI_YML, "utf8");
    const graphAt = yml.indexOf(
      "node scripts/build-packages.mjs --skip-applications"
    );
    const scriptsAt = yml.indexOf("bun test scripts --coverage");
    expect(graphAt).toBeGreaterThanOrEqual(0);
    expect(scriptsAt).toBeGreaterThan(graphAt);
    const section = yml.slice(graphAt, scriptsAt);
    expect(section).toContain("build:server");
    expect(section).toContain("packages/server/dist/server.bundle.mjs");
  });

  it("runs the views guest suite in its own step and uploads its coverage", () => {
    // The suite was once built but selected by no `bun test` step. It runs
    // apart from core/cli so its DOM globals stay out of that process.
    const workflow = parse(readFileSync(CI_YML, "utf8"));
    const { unit } = workflow.jobs;
    const steps = unit.steps as Array<{
      name?: string;
      uses?: string;
      run?: string;
      with?: { files?: string };
    }>;
    const guest = steps.filter(
      (step) => step.name === "views guest runtime (bun:test)"
    );
    expect(guest).toHaveLength(1);
    // Only these keys: an `if`, `continue-on-error`, `shell` or
    // `working-directory`, here or as a default, could skip or hide a failure.
    expect(Object.keys(guest[0]).sort()).toEqual(["name", "run"]);
    expect(workflow.defaults).toBeUndefined();
    expect(unit.defaults).toBeUndefined();
    expect(guest[0].run?.trim().split("\n")).toEqual([
      "bun test packages/views/src --coverage --timeout 30000",
      "mv coverage/lcov.info coverage/views.lcov.info",
    ]);
    const upload = steps.find((step) => step.uses?.startsWith("codecov/"));
    expect(upload?.with?.files?.split(",")).toContain(
      "coverage/views.lcov.info"
    );
  });
});
