import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const REPO_ROOT = resolve(dirname(import.meta.path), "../..");
const CTX_SCRIPT = join(REPO_ROOT, "scripts/ctx.sh");

let fixtureRoot: string;
let binDir: string;

function git(...args: string[]) {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: fixtureRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.toString());
  }
  return result.stdout.toString().trim();
}

function runCtx(env: Record<string, string> = {}) {
  return Bun.spawnSync(["bash", CTX_SCRIPT], {
    cwd: fixtureRoot,
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
}

beforeEach(() => {
  fixtureRoot = mkdtempSync(join(tmpdir(), "lobu-dev-loop-"));
  binDir = join(fixtureRoot, "bin");
  mkdirSync(binDir);

  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test User");
  writeFileSync(join(fixtureRoot, ".gitignore"), "bin/\n");
  writeFileSync(join(fixtureRoot, "tracked.txt"), "base\n");
  git("add", ".gitignore", "tracked.txt");
  git("commit", "-qm", "base");

  // REST only: GraphQL-backed commands fail, as they do in cloud sessions.
  const gh = `#!/usr/bin/env bash
[ "$1" = api ] || exit 1
case "$2" in
  */pulls\\?*) body="\${MOCK_PRS:-[]}" ;;
  */rules/branches/main*) body='[]' ;;
  */branches/main) body='{"protection":{"required_status_checks":{"contexts":["integration","pi-review"]}}}' ;;
  */commits/abc/check-runs*) body='{"total_count":1,"check_runs":[{"id":1,"name":"integration","app":{"slug":"actions"},"check_suite":{"id":1},"status":"completed","conclusion":"success"}]}' ;;
  */actions/runs*) body='{"total_count":0,"workflow_runs":[]}' ;;
  */commits/abc/status*) body='{"total_count":0,"statuses":[]}' ;;
  *) exit 1 ;;
esac
jq -rc "\${4:-.}" <<<"$body"
`;
  writeFileSync(join(binDir, "gh"), gh);
  chmodSync(join(binDir, "gh"), 0o755);
});

afterEach(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
});

describe("ctx.sh", () => {
  test("includes unstaged and untracked files", () => {
    writeFileSync(join(fixtureRoot, "tracked.txt"), "changed\n");
    writeFileSync(join(fixtureRoot, "untracked.txt"), "new\n");

    const result = runCtx({ BASE: "HEAD", NOFETCH: "1" });
    const stdout = result.stdout.toString();

    expect(result.exitCode).toBe(0);
    expect(stdout).toContain("tracked.txt");
    expect(stdout).toContain("untracked.txt");
    expect(stdout).toContain("2 file(s) listed");
    expect(stdout).toContain("(none)");
  });

  test("names the required checks a pull request still lacks", () => {
    const result = runCtx({
      BASE: "HEAD",
      NOFETCH: "1",
      MOCK_PRS: JSON.stringify([
        {
          number: 42,
          state: "open",
          draft: false,
          title: "Example",
          html_url: "https://example.invalid/pull/42",
          head: { sha: "abc" },
          base: { ref: "main" },
        },
      ]),
    });
    const stdout = result.stdout.toString();

    expect(result.exitCode).toBe(0);
    expect(stdout).toContain("#42  OPEN  Example");
    expect(stdout).toMatch(/integration +pass/);
    expect(stdout.split("NOT MERGE-SATISFYING")[1]).toContain("pi-review");
    expect(stdout.split("NOT MERGE-SATISFYING")[1]).not.toContain(
      "integration"
    );
  });

  test("fails when the default origin refresh fails", () => {
    git("remote", "add", "origin", join(fixtureRoot, "missing-origin"));

    const result = runCtx({ BASE: "HEAD" });

    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("stale refs are acceptable");
  });
});
