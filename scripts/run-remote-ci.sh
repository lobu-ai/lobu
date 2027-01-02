#!/usr/bin/env bash
# Run the Linux CI graph against local changes (optional; GitHub CI is canonical).
#
# Provider (REMOTE_CI_PROVIDER, default: auto):
#   auto    - prefer Boat, then local when its CLI is absent.
#             An installed but unusable Boat fails closed.
#   boat    - require Boat (fail closed if unavailable).
#   local   - force local execution.
#
# Job list: pass job names as args (see scripts/lib/gate-runner.sh) or rely on
# the default full Linux graph. REMOTE_JOBS on the make target narrows it.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
# shellcheck source=scripts/lib/remote-ci.sh
. "$SCRIPT_DIR/lib/remote-ci.sh"
cd "$REPO_ROOT"

REMOTE_CI_TIMEOUT_SECONDS="${REMOTE_CI_TIMEOUT_SECONDS:-2700}"
# All Linux jobs; mac-build-smoke requires macOS and stays on GitHub/Mac.
# Keep in sync with GATE_JOBS in scripts/lib/gate-runner.sh.
DEFAULT_JOBS=(
  unit
  frontend
  server-integration-vitest
  server-integration-bun
  integration
  format-lint
  typecheck
  migrations
  sdk-cli-build
  sdk-lifecycle-e2e
  sdk-error-taxonomy-e2e
  cli-command-smoke
  sdk-cli-e2e
  dead-code-report
  optional-smoke-filter
  connector-parity-smoke
)

# ── provider resolution ────────────────────────────────────────────────────

# Boat state: "ready" (usable), "absent" (CLI not on PATH), or "faulty"
# (installed but outdated or not logged in). Absent is a legitimate
# not-set-up case that falls back to local; faulty must not be masked.
boat_probe() {
  command -v boat >/dev/null 2>&1 || { echo absent; return; }
  # `run` and `status --check` require a current CLI (verified with 1.0.68).
  boat run --help >/dev/null 2>&1 || { echo faulty; return; }
  if boat status --check >/dev/null 2>&1; then echo ready; else echo faulty; fi
}

PROVIDER="${REMOTE_CI_PROVIDER:-auto}"
case "$PROVIDER" in
  auto)
    case "$(boat_probe)" in
      ready) PROVIDER=boat ;;
      absent) PROVIDER=local ;;
      faulty)
        echo "Boat CLI is installed but not usable — refusing to silently fall back." >&2
        echo "Update Boat (boat self-update) and run 'boat login', or select REMOTE_CI_PROVIDER=local explicitly." >&2
        exit 2 ;;
    esac
    echo ">> provider: $PROVIDER"
    ;;
  boat)
    [ "$(boat_probe)" = ready ] || {
      echo "REMOTE_CI_PROVIDER=boat requires a current authenticated Boat CLI (boat self-update; boat login)." >&2
      exit 2
    } ;;
  local) ;;
  *)
    echo "Unknown REMOTE_CI_PROVIDER '$PROVIDER' (auto | boat | local)." >&2
    exit 2 ;;
esac

if [ "$#" -eq 0 ]; then
  jobs=("${DEFAULT_JOBS[@]}")
else
  jobs=("$@")
fi

# ── local fallback ─────────────────────────────────────────────────────────

run_local() {
  local jobs=("$@")
  echo ">> running ${#jobs[@]} jobs locally: ${jobs[*]}"
  bash scripts/lib/gate-runner.sh "${jobs[@]}"
}

# ── Boat ephemeral VM ─────────────────────────────────────────────────────

run_boat() {
  [[ "$REMOTE_CI_TIMEOUT_SECONDS" =~ ^[1-9][0-9]*$ ]] || {
    echo "REMOTE_CI_TIMEOUT_SECONDS must be a positive integer." >&2
    return 2
  }
  remote_ci_staged_tree >/dev/null || return $?
  # Global: the EXIT trap runs after this function's locals are gone.
  boat_base="$(mktemp -d "${TMPDIR:-/tmp}/lobu-pr-full-boat.XXXXXX")"
  trap 'rm -rf "$boat_base"' EXIT
  local stage="$boat_base/stage" ctx="$boat_base/payload"
  mkdir -p "$stage" "$ctx"
  remote_ci_materialize "$stage"
  # One archive preserves dotfiles and the exact index; ignored local secrets,
  # dependencies and .git never enter the payload sent by `boat run --push`.
  tar -czf "$ctx/repo.tar.gz" -C "$stage" .
  local args=(run --no-env --type "${BOAT_TYPE:-default}"
    --timeout "$REMOTE_CI_TIMEOUT_SECONDS" --push "$ctx")
  if [ -n "${BOAT_SNAPSHOT:-}" ]; then args+=(--from "$BOAT_SNAPSHOT"); fi
  local job_args="" job
  for job in "$@"; do job_args+="$(printf '%q ' "$job")"; done
  echo ">> running $# jobs on Boat: $*"
  # Boat owns VM cleanup on success/failure/cancellation. Its renewable 15m
  # auto-stop erases the VM if the launcher dies. Never pass --keep.
  # No tee/parser: retain the CLI's remote exit code, including timeout (124).
  boat "${args[@]}" -- bash -lc \
    "workdir=\$(mktemp -d) && tar -xzf repo.tar.gz -C \"\$workdir\" && cd \"\$workdir\" && GATE_PROVISION=1 bash scripts/lib/gate-runner.sh $job_args"
}

# ── dispatch ───────────────────────────────────────────────────────────────

case "$PROVIDER" in
  local) run_local "${jobs[@]}" ;;
  boat) run_boat "${jobs[@]}" ;;
esac
