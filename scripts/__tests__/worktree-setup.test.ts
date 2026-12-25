import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const helper = resolve(import.meta.dir, "../lib/worktree-setup.sh");
const roots: string[] = [];
const env = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "protocol.file.allow",
  GIT_CONFIG_VALUE_0: "always",
};

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function run(cwd: string, args: [string, ...string[]]) {
  const result = spawnSync(args[0], args.slice(1), {
    cwd,
    env,
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error(result.stderr || String(result.error));
  }
  return result.stdout.trim();
}

function commitFile(repo: string, path: string, contents: string) {
  writeFileSync(join(repo, path), contents);
  run(repo, ["git", "add", "--", path]);
  run(repo, ["git", "commit", "-qm", contents]);
  return run(repo, ["git", "rev-parse", "HEAD"]);
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "lobu-worktree-setup-"));
  roots.push(root);
  const source = join(root, "source");
  const repo = join(root, "repo");
  run(root, ["git", "init", "-q", "-b", "main", source]);
  commitFile(source, "version", "A");
  run(root, ["git", "init", "-q", "-b", "main", repo]);
  run(repo, ["git", "submodule", "add", "-q", source, "packages/owletto"]);
  run(repo, ["git", "commit", "-qm", "initial pin"]);
  return { root, source, repo, child: join(repo, "packages/owletto") };
}

function prepare(repo: string) {
  return run(repo, [
    "bash",
    "-euc",
    '. "$1"; lobu_prepare_owletto_submodule "$2" bb/native',
    "test",
    helper,
    repo,
  ]);
}

function advancePin(source: string, repo: string, child: string) {
  const pin = commitFile(source, "version", "B");
  run(child, ["git", "fetch", "-q", "origin"]);
  run(child, ["git", "checkout", "-q", "--detach", pin]);
  run(repo, ["git", "add", "--", "packages/owletto"]);
  run(repo, ["git", "commit", "-qm", "advance pin"]);
  return pin;
}

test("warm refresh advances the existing branch to the parent pin without losing work", () => {
  const { source, repo, child } = fixture();
  prepare(repo);
  const pin = advancePin(source, repo, child);
  run(child, ["git", "switch", "bb/native"]);
  prepare(repo);
  expect(run(child, ["git", "rev-parse", "HEAD"])).toBe(pin);
  expect(run(child, ["git", "branch", "--show-current"])).toBe("bb/native");
  expect(run(repo, ["git", "status", "--porcelain"])).toBe("");
  prepare(repo);
  expect(run(child, ["git", "rev-parse", "HEAD"])).toBe(pin);

  const localCommit = commitFile(child, "local", "local work");
  prepare(repo);
  expect(run(child, ["git", "rev-parse", "HEAD"])).toBe(localCommit);
  writeFileSync(join(child, "local"), "uncommitted work");
  expect(() => prepare(repo)).toThrow();
  expect(run(child, ["git", "rev-parse", "HEAD"])).toBe(localCommit);
  expect(run(child, ["git", "diff", "--", "local"])).toContain(
    "+uncommitted work"
  );
});

test("an existing remote branch behind the pin is advanced when first attached", () => {
  const { source, repo, child } = fixture();
  run(source, ["git", "branch", "bb/native"]);
  const pin = advancePin(source, repo, child);
  prepare(repo);
  expect(run(child, ["git", "rev-parse", "HEAD"])).toBe(pin);
  expect(run(child, ["git", "rev-parse", "--abbrev-ref", "@{upstream}"])).toBe(
    "origin/bb/native"
  );
  expect(run(repo, ["git", "status", "--porcelain"])).toBe("");
});

test("refresh refuses to overwrite a branch that diverged from the parent pin", () => {
  const { source, repo, child } = fixture();
  prepare(repo);
  const localCommit = commitFile(child, "local", "local work");
  advancePin(source, repo, child);
  expect(() => prepare(repo)).toThrow();
  expect(run(child, ["git", "rev-parse", "bb/native"])).toBe(localCommit);
});

test.each([
  "fix(typo)",
  "fix$(>substitution-ran)",
  "fix`>backtick-ran`",
  "fix'quote",
  'fix"quote',
  "fix;>command-ran",
  "fix$TASK_LITERAL",
])("env.local safely round-trips the branch-derived task name %s", (task) => {
  const { repo } = fixture();
  run(repo, ["git", "check-ref-format", "--branch", `bb/${task}`]);
  run(repo, [
    "bash",
    "-euc",
    '. "$1"; lobu_write_env_local "$2" "$2" "$3"',
    "test",
    helper,
    repo,
    task,
  ]);
  run(repo, ["bash", "-n", ".env.local"]);
  const loaded = run(repo, [
    "bash",
    "-euc",
    '. ./.env.local; printf "%s" "$LOBU_TASK_NAME"',
  ]);
  expect(loaded).toBe(task);
  for (const marker of ["substitution-ran", "backtick-ran", "command-ran"]) {
    expect(existsSync(join(repo, marker))).toBe(false);
  }
});

/** A checkout with the real task scripts, both origins, and stubbed tools. */
function taskFixture() {
  const { root, source, repo } = fixture();
  const scripts = resolve(import.meta.dir, "..");
  mkdirSync(join(repo, "scripts/lib"), { recursive: true });
  for (const file of [
    "task-setup.sh",
    "task-clean.sh",
    "lib/worktree-setup.sh",
    "lib/db-name.sh",
  ]) {
    cpSync(join(scripts, file), join(repo, "scripts", file));
  }
  writeFileSync(join(repo, ".gitignore"), ".env*\n.task\n.claude\n");
  run(repo, ["git", "add", "--", "scripts", ".gitignore"]);
  run(repo, ["git", "commit", "-qm", "scripts"]);
  const origin = join(root, "origin.git");
  run(root, ["git", "init", "-q", "--bare", "-b", "main", origin]);
  run(repo, ["git", "remote", "add", "origin", origin]);
  run(repo, ["git", "push", "-q", "-u", "origin", "main"]);

  const bin = join(root, "bin");
  mkdirSync(bin);
  for (const tool of ["bun", "node", "lobu", "psql"]) {
    writeFileSync(
      join(bin, tool),
      `#!/bin/sh\necho "${tool} $*" >> "${root}/calls"\n[ ! -e "${root}/fail-${tool}" ]\n`,
      { mode: 0o755 }
    );
  }
  const task = (script: string, ...args: string[]) => {
    rmSync(join(root, "calls"), { force: true });
    const result = spawnSync("bash", [`scripts/${script}`, "demo", ...args], {
      cwd: repo,
      env: {
        ...env,
        HOME: root,
        USER: "test",
        PATH: `${bin}:${process.env.PATH}`,
        BB_ENVIRONMENT_ID: "",
      },
      encoding: "utf8",
    });
    return { code: result.status, output: result.stdout + result.stderr };
  };
  const worktree = join(repo, ".claude/worktrees/demo");
  return {
    root,
    source,
    repo,
    worktree,
    owletto: join(worktree, "packages/owletto"),
    task,
  };
}

test("task-setup resumes a worktree whose install failed", () => {
  const { root, worktree, task } = taskFixture();
  writeFileSync(join(root, "fail-bun"), "");
  expect(task("task-setup.sh").code).not.toBe(0);
  expect(existsSync(worktree)).toBe(true);

  rmSync(join(root, "fail-bun"));
  expect(task("task-setup.sh").code).toBe(0);
  const calls = () => run(root, ["cat", "calls"]);
  expect(calls()).toContain("bun install");
  expect(calls()).toContain("node scripts/build-packages.mjs");

  // A finished worktree only refreshes its env files.
  writeFileSync(join(root, "fail-bun"), "");
  expect(task("task-setup.sh").code).toBe(0);
});

test("task-clean keeps unpushed Owletto commits on a branch lobu does not have", () => {
  const { worktree, owletto, task } = taskFixture();
  expect(task("task-setup.sh").code).toBe(0);
  run(owletto, ["git", "switch", "-q", "-c", "feat/other"]);
  const work = commitFile(owletto, "local", "local work");
  // Moving HEAD away must not hide the branch either.
  run(owletto, ["git", "switch", "-q", "feat/demo"]);

  expect(task("task-clean.sh").code).toBe(1);
  expect(run(owletto, ["git", "rev-parse", "feat/other"])).toBe(work);

  run(owletto, ["git", "push", "-q", "origin", "feat/other"]);
  expect(task("task-clean.sh").code).toBe(0);
  expect(existsSync(worktree)).toBe(false);
});

test("task-clean removes a worktree whose Owletto was never checked out", () => {
  const { repo, worktree, task } = taskFixture();
  run(repo, ["git", "worktree", "add", "-q", "-b", "feat/demo", worktree]);
  expect(task("task-clean.sh").code).toBe(0);
  expect(existsSync(worktree)).toBe(false);
});
