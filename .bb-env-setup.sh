#!/usr/bin/env bash
# Native BB Worktree bootstrap. BB runs this hook when it creates or refreshes
# a managed worktree environment; it shares setup with scripts/task-setup.sh.
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
worktree_dir="$(git -C "$script_dir" rev-parse --show-toplevel)"
repo="$(dirname "$(git -C "$script_dir" rev-parse --path-format=absolute --git-common-dir)")"
branch="$(git -C "$worktree_dir" symbolic-ref --quiet --short HEAD || true)"
if [[ -z "$branch" ]]; then
  # BB runs setup before it attaches the thread branch. Use the unique
  # environment directory name so the owletto branch stays per-worktree.
  worktree_slug="$(basename "$(dirname "$worktree_dir")")"
  branch="bb/${worktree_slug:-worktree}"
fi
task_name="${branch##*/}"

# shellcheck source=scripts/lib/worktree-setup.sh
. "$script_dir/scripts/lib/worktree-setup.sh"

lobu_prepare_owletto_submodule "$worktree_dir" "$branch"
lobu_install_and_build_packages "$worktree_dir"
lobu_copy_env "$repo" "$worktree_dir"
lobu_write_env_local "$repo" "$worktree_dir" "$task_name"
printf '%s\n' "$task_name" > "$worktree_dir/.task"

cat <<EOF

✓ BB worktree ready: $worktree_dir

  lobu branch:       $branch
  owletto branch:    $branch (real named branch, not detached HEAD)

  make dev              # in this worktree
  OPEN=1 make dev       # same, opens the app URL in your browser after ~5s
EOF
