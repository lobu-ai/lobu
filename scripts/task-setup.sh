#!/usr/bin/env bash
# task-setup.sh — prepare a paired-branch worktree for a new task.
#
# Usage:
#   make task-setup NAME=<name> [CONTEXT=1]   (recommended, team-friendly)
#   scripts/task-setup.sh <name> [--context]  (direct invocation)
#
#   CONTEXT=1 / --context — register a Lobu CLI context so the Mac menubar
#   picker can spawn this worktree's server. Off by default: most tasks only
#   need `cd` + `make dev`; opt in when you want Owletto menubar control.
#
#   <name>  kebab-case task slug (e.g. fix-sse-leak)
#
# Companion: `make task-clean NAME=<name> [FORCE=1]` removes the worktree,
# its branches in both repos, and the Lobu CLI context.
#
# Automation (idempotent — re-running on a finished worktree refreshes .env
# and .env.local only, and re-running after a failure resumes the setup):
#   1. Creates a lobu worktree at .claude/worktrees/<name> on branch feat/<name>.
#      Inside a BB-managed worktree, keeps the current worktree instead of
#      nesting another hidden worktree under the main checkout.
#   2. Initializes packages/owletto submodule on a real named branch feat/<name>
#      (never detached HEAD — fixes the "we keep losing changes" bug).
#   3. Runs `bun install` after submodule init (avoids the bun.lock prune bug),
#      then builds the package graph so the server unit suite can actually run.
#   4. Copies .env from the main repo (gitignored secrets don't auto-carry into
#      a fresh worktree, so `make dev` / `lobu run` would otherwise fail at boot).
#   5. Writes .env.local with PORT / WORKER_PROXY_PORT picked to avoid collisions
#      with other worktrees and the main repo (which defaults to 8787 / 8118).
#   6. Drops a .task marker file at the worktree root so `git worktree list`
#      can distinguish human task-worktrees from agent-* isolation worktrees.
#      Written last, so a worktree without it did not finish setup.
#
# Native BB Worktree environments run .bb-env-setup.sh, which shares these
# package, submodule, .env, and port steps through scripts/lib/worktree-setup.sh.
#
# Optional shell-function sugar — `make task-setup` does the setup, then you
# still have to `cd <path> && claude` by hand. If you want one command that
# also moves your shell and launches a tool, add this to ~/.zshrc:
#
#   task-start() {
#     local name="$1"; shift
#     local repo="$HOME/Code/lobu"
#     "$repo/scripts/task-setup.sh" "$name" || return $?
#     cd "$repo/.claude/worktrees/$name" && exec "${@:-claude}"
#   }
#   task-resume() {
#     local name="$1"; shift
#     local repo="$HOME/Code/lobu"
#     [[ -d "$repo/.claude/worktrees/$name" ]] \
#       || { echo "no such worktree: $name"; return 1; }
#     cd "$repo/.claude/worktrees/$name" && exec "${@:-claude}"
#   }
#
# Usage: `task-start fix-sse-leak` (defaults to claude), or
#        `task-start fix-sse-leak codex` / `task-start fix-sse-leak zsh`.
#
# The cd + exec must live in the shell function (not a Makefile target or this
# script) so that the parent terminal actually moves and Warp/iTerm detect the
# new working directory.

set -euo pipefail

usage() {
  echo "usage: $0 <name> [--context]" >&2
  echo "  <name>       kebab-case task slug (lowercase letters/digits, hyphens)" >&2
  echo "  --context    Register a Lobu CLI context for the Mac menubar picker" >&2
  exit 1
}

register_context=0
name=""
for arg in "$@"; do
  case "$arg" in
    --context|-c) register_context=1 ;;
    -*) echo "error: unknown flag '$arg'" >&2; usage ;;
    *)
      if [[ -n "$name" ]]; then
        usage
      fi
      name="$arg"
      ;;
  esac
done
[[ -n "$name" ]] || usage
[[ "${CONTEXT:-}" == "1" || "${CONTEXT:-}" == "true" ]] && register_context=1
[[ "${REGISTER_CONTEXT:-}" == "1" || "${REGISTER_CONTEXT:-}" == "true" ]] && register_context=1

if ! [[ "$name" =~ ^[a-z0-9]+(-[a-z0-9]+)*$ ]]; then
  echo "error: name must be kebab-case: '$name'" >&2
  exit 1
fi

# Reserve names that match the built-in Lobu CLI contexts so `task-setup` never
# clobbers a global context (it calls `lobu context add <name>`, which would
# overwrite the entry — and `lobu context rm` refuses the default, so cleanup
# wouldn't recover). Keep this list in sync with the contexts most users have.
case "$name" in
  lobu|dev|local)
    echo "error: '$name' is a reserved CLI context name; pick a feature slug" >&2
    exit 1
    ;;
esac

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Always resolve `repo` to the main checkout, not the cwd we were invoked
# from. Worktrees share the full working tree (scripts/ included), so a naive
# `$script_dir/..` resolves to whatever worktree the user happened to be
# inside when they ran `make task-setup`. That landed new worktrees at
# <calling-worktree>/.claude/worktrees/<name>/ — nested instead of flat,
# and `make task-clean` of the outer one would then refuse on (or rm -rf
# through) the inner ones.
#
# `git rev-parse --git-common-dir` returns the SHARED .git directory (the
# main repo's .git path) regardless of which worktree the call is made from.
# Its parent is the main checkout — exactly what we want for both the
# `git worktree add` target and the `.env` source.
#
# `--path-format=absolute` is load-bearing. Without it, `--git-common-dir`
# returns a path relative to git's cwd (".git" from the main checkout), and
# `dirname` of that resolves against whatever directory the caller happens to
# be in — landing the worktree under the caller's cwd instead of the repo
# root. The absolute form makes the resolution invariant.
repo="$(dirname "$(git -C "$script_dir" rev-parse --path-format=absolute --git-common-dir)")"
# shellcheck source=scripts/lib/worktree-setup.sh
. "$script_dir/lib/worktree-setup.sh"

current_top="$(git -C "$script_dir" rev-parse --show-toplevel)"
worktree_dir="$repo/.claude/worktrees/$name"
branch="feat/$name"
task_name="$name"

refresh_only=0
if lobu_is_bb_managed_worktree "$current_top" "$repo"; then
  worktree_dir="$current_top"
  branch="$(git -C "$worktree_dir" symbolic-ref --quiet --short HEAD || true)"
  task_name="${branch##*/}"
  [[ -n "$task_name" ]] || task_name="$name"
  echo "→ already inside a BB-managed worktree: $worktree_dir (keeping it; not creating a nested worktree)"
  refresh_only=1
elif [[ -f "$worktree_dir/.task" ]]; then
  echo "→ worktree exists; refreshing .env + .env.local only"
  refresh_only=1
elif [[ -d "$worktree_dir" ]]; then
  # .task is written last, so an earlier run stopped part-way.
  echo "→ worktree exists but its setup did not finish; resuming"
fi

if [[ ! -d "$worktree_dir" ]]; then
  echo "→ creating lobu worktree: $worktree_dir on $branch"
  (cd "$repo" && git fetch origin --quiet)
  # Same three-way resolution the submodule block below already uses: a local
  # branch, else the remote one, else fresh off main. Without the middle case,
  # picking up an existing PR whose branch lives only on origin silently starts
  # the worktree at origin/main — the branch name matches, so it looks correct
  # right up until the PR's commits are missing.
  if (cd "$repo" && git show-ref --verify --quiet "refs/heads/$branch"); then
    (cd "$repo" && git worktree add "$worktree_dir" "$branch")
  elif (cd "$repo" && git show-ref --verify --quiet "refs/remotes/origin/$branch"); then
    echo "→ tracking existing remote branch origin/$branch"
    (cd "$repo" && git worktree add --track -b "$branch" "$worktree_dir" "origin/$branch")
  else
    (cd "$repo" && git worktree add "$worktree_dir" -b "$branch" origin/main)
  fi
fi

if [[ $refresh_only -eq 0 ]]; then
  lobu_prepare_owletto_submodule "$worktree_dir" "$branch"
  lobu_install_and_build_packages "$worktree_dir"
fi

lobu_copy_env "$repo" "$worktree_dir"
lobu_write_env_local "$repo" "$worktree_dir" "$task_name"
port="$(awk -F= '/^PORT=/{print $2; exit}' "$worktree_dir/.env.local" | tr -d '[:space:]')"
proxy="$(awk -F= '/^WORKER_PROXY_PORT=/{print $2; exit}' "$worktree_dir/.env.local" | tr -d '[:space:]')"

printf '%s\n' "$task_name" > "$worktree_dir/.task"

# Optionally register the worktree as a Lobu CLI context so the Mac menubar can
# spawn `lobu run` for it (lifecycle: managed) against the worktree's source.
# Off by default — pass CONTEXT=1 or --context to opt in.
if [[ $register_context -eq 1 ]]; then
  if command -v lobu >/dev/null 2>&1; then
    if lobu context add "$name" \
         --url "http://localhost:$port" \
         --cwd "$worktree_dir" \
         --lifecycle managed >/dev/null; then
      echo "→ registered Lobu context '$name' (menubar can spawn its server)"
    else
      echo "warning: failed to register Lobu context '$name'" >&2
    fi
  else
    echo "warning: 'lobu' CLI not on PATH; skipping context registration" >&2
  fi
else
  echo "→ skipped Lobu context registration (pass CONTEXT=1 or --context to register)"
fi

cat <<EOF

✓ Worktree ready: $worktree_dir

  lobu branch:       $branch
  owletto branch:    $branch (real named branch, not detached HEAD)
  PORT:              $port
  WORKER_PROXY_PORT: $proxy
  App (browser):     http://127.0.0.1:$port
  Agent API:         http://127.0.0.1:$port/lobu

  make dev              # in this worktree
  OPEN=1 make dev       # same, opens the app URL in your browser after ~5s

When pushing owletto changes:
  1. Push owletto FIRST so the SHA is reachable on origin:
       git -C $worktree_dir/packages/owletto push -u origin $branch
  2. THEN bump the submodule pointer in lobu:
       git -C $worktree_dir add packages/owletto
       git -C $worktree_dir commit -m "chore: bump owletto pointer"
       git -C $worktree_dir push -u origin $branch

Launch via the task-start shell function (recommended; see script header),
or manually: cd $worktree_dir && claude
EOF
