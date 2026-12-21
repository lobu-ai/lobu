# shellcheck shell=bash
# Shared worktree setup for scripts/task-setup.sh and .bb-env-setup.sh.

lobu_is_bb_managed_worktree() {
  local top="$1" repo="$2" cli show path provider top_real
  [[ "$top" != "$repo" ]] || return 1
  top_real="$(cd "$top" && pwd -P)"
  if [[ -n "${BB_ENVIRONMENT_ID:-}" ]]; then
    cli="${BB_CLI:-bb}"
    if command -v "$cli" >/dev/null 2>&1 && command -v jq >/dev/null 2>&1; then
      show="$("$cli" environment show "$BB_ENVIRONMENT_ID" --json 2>/dev/null || true)"
      path="$(printf '%s\n' "$show" | jq -r '.path // empty' 2>/dev/null || true)"
      provider="$(printf '%s\n' "$show" | jq -r '.environmentProviderId // empty' 2>/dev/null || true)"
      if [[ "$provider" == "git-worktree" && -n "$path" && -d "$path" ]] \
         && [[ "$(cd "$path" && pwd -P)" == "$top_real" ]]; then
        return 0
      fi
    fi
  fi
  case "$top_real" in
    "${BB_DATA_DIR:-$HOME/.bb}/plugins/environment-git-worktree/host-data/worktrees/"*) return 0 ;;
  esac
  return 1
}

lobu_prepare_owletto_submodule() {
  local worktree_dir="$1" branch="$2" pinned
  pinned="$(git -C "$worktree_dir" rev-parse HEAD:packages/owletto)"
  echo "→ preparing packages/owletto submodule on $branch (real branch, not detached)"
  (cd "$worktree_dir" && git submodule update --init packages/owletto)
  # Branch from the submodule HEAD (the SHA the parent pins), NOT origin/main —
  # the pin and origin/main can differ, and using origin/main here would
  # silently bump the submodule pointer in the new worktree.
  (
    cd "$worktree_dir/packages/owletto" || exit 1
    git fetch origin --quiet
    if git show-ref --verify --quiet "refs/heads/$branch"; then
      git switch "$branch"
      # A warm BB worktree reuses the submodule branch created at the previous
      # pin. Fast-forward it to the parent's updated gitlink when it has no
      # commits beyond that pin; otherwise keep the branch's commits.
      if [[ "$(git rev-parse HEAD)" != "$pinned" ]] && git merge-base --is-ancestor HEAD "$pinned"; then
        git merge --ff-only "$pinned"
      fi
    elif git rev-parse --verify "origin/$branch" >/dev/null 2>&1; then
      git switch -c "$branch" --track "origin/$branch"
    else
      git switch -c "$branch" HEAD
    fi
  )
}

lobu_install_and_build_packages() {
  local worktree_dir="$1"
  echo "→ bun install"
  (cd "$worktree_dir" && bun install)

  # Server unit modules import `@lobu/connector-worker/compile`, whose workspace
  # export points at generated `dist/compile/index.js`. A fresh worktree has no
  # dist, so `bun install` alone leaves the suite unrunnable — and it fails as
  # "Cannot find module '@lobu/connector-worker/compile'", which reads like a
  # missing DEPENDENCY rather than a missing BUILD. That misdirection is the
  # whole cost: CI runs this same command before its own `bun test` ("Build
  # package graph for unit-test runtime resolution"), so CI stayed green while
  # every new worktree did not. ~10s, so it rides along rather than hiding
  # behind a flag.
  echo "→ building package graph (needed by the server unit suite)"
  (cd "$worktree_dir" && node scripts/build-packages.mjs --skip-applications)
}

lobu_copy_env() {
  local repo="$1" worktree_dir="$2"
  if [[ -f "$repo/.env" ]]; then
    cp "$repo/.env" "$worktree_dir/.env"
    echo "→ copied .env from main repo"
  elif [[ -f "$worktree_dir/.env" ]]; then
    echo "→ using .env already in worktree"
  else
    echo "warning: no .env in $repo — worktree will lack secrets" >&2
  fi
}

lobu_write_env_local() {
  local repo="$1" worktree_dir="$2"
  local task_name="${3:-$(basename "$worktree_dir")}"
  local highest_port=8787 highest_proxy=8118
  local env_local dir worktree_real line candidate p q port proxy existing_port escaped_task_name
  local -a env_locals=("$repo/.env.local")

  while IFS= read -r line; do
    case "$line" in
      worktree\ *)
        candidate="${line#worktree }"
        env_locals+=("$candidate/.env.local")
        ;;
    esac
  done < <(git -C "$repo" worktree list --porcelain 2>/dev/null || true)
  shopt -s nullglob
  env_locals+=("$repo"/.claude/worktrees/*/.env.local)
  shopt -u nullglob

  worktree_real="$(cd "$worktree_dir" && pwd -P)"
  for env_local in "${env_locals[@]}"; do
    [[ -f "$env_local" ]] || continue
    dir="$(cd "$(dirname "$env_local")" 2>/dev/null && pwd -P)" || continue
    [[ "$dir/.env.local" == "$worktree_real/.env.local" ]] && continue
    p="$(awk -F= '/^PORT=/{print $2; exit}' "$env_local" | tr -d '[:space:]')"
    q="$(awk -F= '/^WORKER_PROXY_PORT=/{print $2; exit}' "$env_local" | tr -d '[:space:]')"
    [[ -n "$p" && "$p" =~ ^[0-9]+$ && "$p" -gt "$highest_port" ]] && highest_port="$p"
    [[ -n "$q" && "$q" =~ ^[0-9]+$ && "$q" -gt "$highest_proxy" ]] && highest_proxy="$q"
  done

  if [[ -f "$worktree_dir/.env.local" ]] \
     && existing_port="$(awk -F= '/^PORT=/{print $2; exit}' "$worktree_dir/.env.local" | tr -d '[:space:]')" \
     && [[ "$existing_port" =~ ^[0-9]+$ ]]; then
    port="$existing_port"
    proxy="$(awk -F= '/^WORKER_PROXY_PORT=/{print $2; exit}' "$worktree_dir/.env.local" | tr -d '[:space:]')"
    [[ "$proxy" =~ ^[0-9]+$ ]] || proxy=$((highest_proxy + 1))
  else
    port=$((highest_port + 1))
    proxy=$((highest_proxy + 1))
  fi

  # PUBLIC_GATEWAY_URL must match this worktree's PORT. The copied .env pins
  # them to the default port (8787); without overriding them the server hands
  # the SPA absolute sse/messages URLs on the wrong port, so the chat silently
  # fails ("Failed to fetch") in every non-default-port worktree. .env.local is
  # sourced after .env, so these win.
  #
  # …/lobu is the Agent API mount (wrapper.route("/lobu", lobuApp)), not the SPA.
  # The browser app is pathless at http://127.0.0.1:$port .
  # .env.local is sourced by scripts/dev-native.sh, so serialize branch-derived
  # names as shell data rather than interpolating them as code.
  printf -v escaped_task_name '%q' "$task_name"
  cat > "$worktree_dir/.env.local" <<EOF
PORT=$port
WORKER_PROXY_PORT=$proxy
PUBLIC_GATEWAY_URL=http://127.0.0.1:$port/lobu
LOBU_TASK_NAME=$escaped_task_name
EOF
  echo "→ .env.local: PORT=$port WORKER_PROXY_PORT=$proxy PUBLIC_GATEWAY_URL=http://127.0.0.1:$port/lobu (API; SPA is pathless at :$port)"
}
