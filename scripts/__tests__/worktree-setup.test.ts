import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
