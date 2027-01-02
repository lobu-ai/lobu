#!/usr/bin/env bash

set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"

# shellcheck source=scripts/lib/review-reviewer.sh
. "$repo_root/scripts/lib/review-reviewer.sh"
# shellcheck source=scripts/lib/review-cache.sh
. "$repo_root/scripts/lib/review-cache.sh"

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

assert_auto_selected() {
  local expected="$1"
  shift
  local actual
  actual="$(
    unset CODEX_THREAD_ID CODEX_MANAGED_PACKAGE_ROOT CODEX_CI
    while [ $# -gt 0 ]; do
      export "${1?}"
      shift
    done
    review_select_reviewer auto
  )"
  [ "$actual" = "$expected" ] || fail "expected $expected, selected $actual"
}

assert_auto_selected codex
assert_auto_selected codex CODEX_THREAD_ID=thread-1
assert_auto_selected codex CODEX_MANAGED_PACKAGE_ROOT=/tmp/codex
assert_auto_selected codex CODEX_CI=1

[ "$(CODEX_THREAD_ID=thread-1 review_select_reviewer codex)" = "codex" ] ||
  fail "codex override was not honored"
[ "$(review_select_reviewer claude)" = "claude" ] ||
  fail "claude override was not honored"

if review_select_reviewer pi >/dev/null 2>&1; then
  fail "pi reviewer must not be selectable for the review gate"
fi

if review_select_reviewer invalid >/dev/null 2>&1; then
  fail "invalid reviewer override unexpectedly succeeded"
fi

# Versions compare as numbers, whatever order the catalog lists them in.
[ "$(printf 'gpt-6-astra\ngpt-6.9-astra\ngpt-6.10-astra\ngpt-7-sol\n' | review_newest_model '^gpt-[0-9.]+-astra$')" = gpt-6.10-astra ] ||
  fail "the newest version of the family must win"
[ -z "$(printf 'gpt-7-sol\n' | review_newest_model '^gpt-[0-9.]+-astra$')" ] ||
  fail "another family must not stand in"

failure_message="$(review_fail_closed_message codex "command not found on PATH")"
case "$failure_message" in
  *"Independent review could not be completed by 'codex'"*) ;;
  *) fail "fail-closed message does not name the selected reviewer" ;;
esac
case "$failure_message" in
  *"fails closed"*"will not fall back"*) ;;
  *) fail "fail-closed message does not explain fallback policy" ;;
esac
case "$failure_message" in
  *"REVIEWER_CLI=claude|codex"*) ;;
  *) fail "fail-closed message does not explain the explicit override" ;;
esac

review_script="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/review.sh"
# Configuration is dotenv data, with explicit shell values taking priority.
# Models are the exception: only the Codex catalog decides them.
config_dir="$(mktemp -d /tmp/lobu-review-config.XXXXXX)"
trap 'rm -rf "$config_dir"' EXIT
codex() {
  [ "$*" = 'debug models' ] || return 1
  echo '{"models":[{"slug":"gpt-6.2-astra","visibility":"list"},{"slug":"gpt-6.3-astra","visibility":"list"},{"slug":"gpt-6.4-astra","visibility":"hide"},{"slug":"gpt-7-sol","visibility":"list"}]}'
}
# Like the real CLI, reply with the model the alias stands for. Anything but a
# local command would start a model, and a person's settings can redirect it.
claude() {
  [ "$(cat)" = /cost ] && [ -z "${ANTHROPIC_DEFAULT_OPUS_MODEL+x}" ] || return 1
  case "$*" in *'--setting-sources project'*'"ANTHROPIC_DEFAULT_OPUS_MODEL":""'*'--strict-mcp-config'*) ;; *) return 1 ;; esac
  printf '{"type":"system","subtype":"init","model":"%s"}\n{"type":"result"}\n' "$claude_model"
}
claude_model=claude-opus-5-6
cat > "$config_dir/.env" <<'ENV'
CLAUDE_REVIEW_MODEL=fable
CODEX_REVIEW_MODEL=old-model
CLAUDE_REVIEW_EFFORT=low
UNRELATED_REVIEW_SECRET=never-export-this
ENV
cat > "$config_dir/.env.local" <<'ENV'
export CLAUDE_REVIEW_EFFORT="high" # local override
CODEX_REVIEW_MODEL='gpt-6.1-sol'
CODEX_REVIEW_EFFORT=xhigh
REVIEWER_CLI=codex
ENV
(
  unset CLAUDE_REVIEW_EFFORT CODEX_REVIEW_EFFORT REVIEWER_CLI
  export CLAUDE_REVIEW_MODEL=fable CODEX_REVIEW_MODEL=shell-model ANTHROPIC_DEFAULT_OPUS_MODEL=claude-opus-4-6
  review_load_config "$config_dir"
  review_resolve_model codex
  [ "$CODEX_REVIEW_MODEL/$CLAUDE_REVIEW_MODEL" = gpt-6.3-astra/ ] || fail "the newest listed Astra was not used alone"
  review_resolve_model claude
  [ "$CODEX_REVIEW_MODEL/$CLAUDE_REVIEW_MODEL" = /claude-opus-5-6 ] || fail "the Opus the CLI names was not used alone"
  signature="$(review_reviewer_signature)"
  claude_model=claude-opus-5-7
  review_resolve_model claude
  [ "$(review_reviewer_signature)" != "$signature" ] || fail "a newer Opus must not reuse an older one's verdict"
  [ "$CLAUDE_REVIEW_EFFORT" = high ] || fail "local effort did not win"
  [ "$REVIEWER_CLI" = codex ] || fail "reviewer selection did not load"
  [ -z "${UNRELATED_REVIEW_SECRET+x}" ] || fail "unrelated secrets must not load"
  export CODEX_REVIEW_EFFORT='' CLAUDE_REVIEW_EFFORT=max
  review_load_config "$config_dir"
  [ -z "$CODEX_REVIEW_EFFORT" ] || fail "explicit empty effort was overridden"
  [ "$CLAUDE_REVIEW_EFFORT" = max ] || fail "exported effort was overridden"
  # A failed or malformed catalog counts as none, even after printing a model.
  for reply in 'return 1' 'echo "{\"models\":[{\"slug\":\"gpt-6-astra\",\"visibility\":\"list\"},1]}"' \
    'echo "{\"models\":[{\"slug\":\"gpt-6-astra\",\"visibility\":\"list\"}]}"; return 1'; do
    eval "codex() { $reply; }"
    review_resolve_model codex
    review_require_model codex >/dev/null 2>&1 && fail "a broken Codex catalog must fail closed: $reply"
  done
  review_resolve_model claude
  review_require_model claude || fail "a Claude review must not need the Codex catalog"
  init='{"subtype":"init","model":"claude-opus-4-6"}'
  for reply in 'return 0' "echo '$init'; return 1" "echo '${init/opus/sonnet}'" \
    "echo '$init'; echo '{\"model_restriction\":{\"effective_model\":\"claude-opus-4-6\"}}'"; do
    eval "claude() { $reply; }"
    review_resolve_model claude
    review_require_model claude >/dev/null 2>&1 && fail "an unknown or restricted Opus must fail closed: $reply"
  done
  true
)
printf 'CODEX_REVIEW_EFFORT=$(touch %s/executed)\n' "$config_dir" > "$config_dir/.env.local"
(
  unset CODEX_REVIEW_EFFORT
  review_load_config "$config_dir"
  [ ! -e "$config_dir/executed" ] || fail "dotenv must not execute shell code"
)
unset -f codex claude
rm -rf "$config_dir"
trap - EXIT

# Recover a completed verdict wrapped in prose/fences, including escaped quotes
# and braces inside evidence. Ambiguous multiple objects must fail closed.
parser_input='{"decision":"pass","evidence":"a \"quoted\" {value} and \\ path"}'
parsed="$(extract_json_verdict "Completed review:
\`\`\`json
$parser_input
\`\`\`")" || fail 'wrapped verdict was not recovered'
[ "$(printf '%s' "$parsed" | jq -c .)" = "$(printf '%s' "$parser_input" | jq -c .)" ] || fail 'escaped evidence was altered'
if extract_json_verdict '{} {}' >/dev/null 2>&1; then fail 'ambiguous verdicts accepted'; fi
if extract_json_verdict 'unfinished {' >/dev/null 2>&1; then fail 'malformed verdict accepted'; fi

# A blank `checked` note carries nothing, so it must not fail an otherwise
# complete verdict (a BB reviewer child ended its list with "" twice in a row
# and the gate refused a pass). `missing` stays strict: an unreadable gap is
# never silently dropped into a pass.
schema_jq="$(review_verdict_predicate)"
tree="$(printf '%040d' 0)"
blank_checked="{\"decision\":\"pass\",\"findings\":[],\"verification\":{\"tree\":\"$tree\",\"checked\":[\"Reviewed the diff.\",\"\",\"  \"],\"missing\":[]}}"
parsed="$(extract_json_verdict "$blank_checked")" || fail 'verdict with a blank checked note was not recovered'
printf '%s\n' "$parsed" | jq -e "$schema_jq" >/dev/null || fail "blank checked notes must not invalidate a verdict: $parsed"
[ "$(printf '%s' "$parsed" | jq -c .verification.checked)" = '["Reviewed the diff."]' ] ||
  fail "only blank checked notes may be dropped: $parsed"
blank_missing="{\"decision\":\"pass\",\"findings\":[],\"verification\":{\"tree\":\"$tree\",\"checked\":[\"Reviewed the diff.\"],\"missing\":[\"\"]}}"
parsed="$(extract_json_verdict "$blank_missing")" || fail 'verdict with a blank missing gap was not parsed'
if printf '%s\n' "$parsed" | jq -e "$schema_jq" >/dev/null; then
  fail 'a blank missing gap must keep the verdict invalid'
fi

# Submodule guard (review_refuse_submodule): both scripts must refuse a start
# inside a submodule checkout before touching GitHub or a reviewer CLI.
submodule_tmp="$(mktemp -d "${TMPDIR:-/tmp}/lobu-review-submodule-test.XXXXXX")"
trap 'rm -rf "$submodule_tmp"' EXIT
new_repo() {
  git init -q "$1"
  git -C "$1" config user.email t@t.t
  git -C "$1" config user.name t
  git -C "$1" commit -q --allow-empty -m base
}
new_repo "$submodule_tmp/child"
new_repo "$submodule_tmp/super"
git -C "$submodule_tmp/super" -c protocol.file.allow=always \
  submodule add -q "$submodule_tmp/child" packages/child
submodule_dir="$submodule_tmp/super/packages/child"

(cd "$submodule_tmp/super" && review_refuse_submodule) ||
  fail "a superproject checkout must be reviewable"
set +e
(cd "$submodule_dir" && review_refuse_submodule 2>/dev/null)
status=$?
set -e
[ "$status" -eq 2 ] || fail "a submodule checkout must be refused (exit $status)"

# Stub every external the scripts could reach, so a regressed guard fails this
# test instead of posting to GitHub or starting a reviewer.
stub_bin="$submodule_tmp/bin"
mkdir -p "$stub_bin"
for cmd in gh codex claude bb; do
  printf '#!/bin/sh\nexit 97\n' > "$stub_bin/$cmd"
  chmod +x "$stub_bin/$cmd"
done
for script in review.sh lib/review-write.sh; do
  set +e
  output="$(cd "$submodule_dir" && PATH="$stub_bin:$PATH" bash "$repo_root/scripts/$script" 2>&1)"
  status=$?
  set -e
  [ "$status" -eq 2 ] || fail "$script inside a submodule must exit 2 (got $status: $output)"
  case "$output" in
    *"inside submodule"*) ;;
    *) fail "$script must say it refused a submodule (got: $output)" ;;
  esac
done

echo "review reviewer selection tests passed"
