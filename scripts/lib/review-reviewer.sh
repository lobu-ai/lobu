#!/usr/bin/env bash

# `auto` always selects the Codex reviewer, whichever harness wrote the code.
# Reviewer strictness tracks the reviewer model, not whether it matches the
# author: across Nov-Dec 2026 first reviews, GPT blocked 34-40% of PRs from
# either vendor and Opus 19%, and blind grading found the extra GPT blocks were
# real bugs at the same rate as Claude's.
review_select_reviewer() {
  case "$1" in
    auto)
      printf 'codex\n'
      ;;
    codex|claude)
      printf '%s\n' "$1"
      ;;
    *)
      echo "invalid REVIEWER_CLI=$1 (expected auto, codex, or claude)" >&2
      return 2
      ;;
  esac
}

# Reviews always run on the newest model of a fixed family: Astra for Codex,
# Opus for Claude. Nothing configures them, because a model pinned in a copied
# .env outlived two releases unnoticed.
#
# review_newest_model <regex>: from model ids on stdin, one per line, the id
# matching <regex> with the highest version number; empty if none matches.
review_newest_model() {
  jq -Rrn --arg re "$1" '[inputs | select(test($re))]
    | max_by(match("[0-9]+([.-][0-9]+)*").string | [splits("[.-]") | tonumber]) // empty'
}

# review_resolve_model <codex|claude>: set the selected reviewer's model and
# clear the other's, so it never marks this reviewer's verdicts. The ids come
# from whatever runs the review: BB's catalog inside BB, else the Codex CLI's.
# The Claude CLI has no catalog, so it names the model its `opus` alias stands for
# when it runs a local command, which starts no model. Direct Claude runs skip a
# person's own settings, which can redirect or restrict Opus, and the alias
# ignores a version pinned in the repository's.
# The model stays empty when a lookup fails, so runs that need no review still
# work; review_require_model refuses the rest.
review_resolve_model() {
  local out ids pattern='^gpt-[0-9]+([.][0-9]+)*-astra$' filter='.[].id'
  CLAUDE_REVIEW_MODEL='' CODEX_REVIEW_MODEL=''
  unset ANTHROPIC_DEFAULT_OPUS_MODEL
  # A dated snapshot id would outrank newer releases, so only plain versions count.
  [ "$1" = codex ] || pattern='^claude-opus-[0-9]{1,2}(-[0-9]{1,2})?$'
  if declare -F review_bb_wants_run >/dev/null && review_bb_wants_run; then
    out="$(review_bb_cli_invoke provider models "$(review_bb_provider_for "$1")" --json 2>/dev/null)" || return 0
  elif [ "$1" = codex ]; then
    filter='.models[] | select(.visibility == "list") | .slug'
    out="$(codex debug models 2>/dev/null)" || return 0
  else
    # `model_restriction` reports an administrator's policy swapping in another model.
    filter='if any(.[]; .model_restriction) then empty else .[] | select(.subtype == "init") | .model end'
    out="$(claude -p --model opus --setting-sources project \
      --settings '{"env":{"ANTHROPIC_DEFAULT_OPUS_MODEL":""}}' --tools '' \
      --strict-mcp-config --mcp-config '{"mcpServers":{}}' --no-session-persistence \
      --output-format stream-json --verbose <<< /cost 2>/dev/null | jq -s .)" || return 0
  fi
  ids="$(jq -r "$filter" 2>/dev/null <<< "$out")" || return 0
  ids="$(review_newest_model "$pattern" <<< "$ids")"
  # shellcheck disable=SC2034 # read by the scripts that source this file
  if [ "$1" = codex ]; then CODEX_REVIEW_MODEL="$ids"; else CLAUDE_REVIEW_MODEL="$ids"; fi
}

# review_claude_result <file>: replace a Claude run's stream-json output with its
# final answer, which a run with a schema puts in structured_output. The CLI can
# fall back to another model mid-run, so fail and keep nothing unless
# CLAUDE_REVIEW_MODEL wrote every message.
review_claude_result() {
  local answer='' status=0
  answer="$(jq -rs --arg model "$CLAUDE_REVIEW_MODEL" '
    ([.[] | select(.type == "assistant") | .message.model] | unique) as $used
    | if $used != [$model] then error("expected \($model), but \($used) answered") else . end
    | [.[] | select(.type == "result")] | last | .structured_output // .result // error("no final answer")
  ' "$1")" || { answer=''; status=1; }
  printf '%s\n' "$answer" > "$1"
  return "$status"
}

review_fail_closed_message() {
  local reviewer="$1"
  local detail="$2"
  printf "Independent review could not be completed by '%s': %s. The review gate fails closed and will not fall back to another reviewer. Fix the selected reviewer's installation, authentication, quota, or configuration, then rerun; use REVIEWER_CLI=claude|codex only to explicitly select the intended independent reviewer.\n" \
    "$reviewer" "$detail"
}

# review_refuse_submodule: the review driver and writer review lobu itself. Started
# inside a submodule checkout (packages/owletto), review.sh takes HEAD, the
# diff and `gh pr view` from the submodule but posts the PR comment to the
# hard-coded lobu-ai/lobu repo, so the verdict lands on the same-numbered
# lobu PR; review-write.sh cd's to the superproject and silently fixes lobu
# instead. The submodule's repository owns its content review; a pure
# pointer bump in lobu is a safe class.
review_refuse_submodule() {
  local superproject
  superproject="$(git rev-parse --show-superproject-working-tree 2>/dev/null || true)"
  [ -n "$superproject" ] || return 0
  echo "Refusing to review from inside submodule $(git rev-parse --show-toplevel) of $superproject." >&2
  echo "Review submodule changes in the submodule's own repository; run this from the lobu checkout for lobu changes." >&2
  return 2
}

# Parse dotenv as data, never shell code; load only review settings. Shell
# values win (including explicit empty values), then .env.local, then .env.
review_load_config() {
  local root="$1" settings key value
  settings="$(node - "$root" <<'JS'
const fs = require('node:fs');
const { parseEnv } = require('node:util');
const path = require('node:path');
const root = process.argv[2];
const values = {};
for (const file of ['.env', '.env.local']) {
  const name = path.join(root, file);
  if (fs.existsSync(name)) Object.assign(values, parseEnv(fs.readFileSync(name, 'utf8')));
}
const keys = ['CLAUDE_REVIEW_EFFORT', 'CODEX_REVIEW_EFFORT', 'REVIEWER_CLI',
  'REVIEW_MAX_AUTOFIX_PASSES'];
for (const key of keys) {
  if (Object.hasOwn(values, key)) console.log(key + '=' + JSON.stringify(values[key]));
}
JS
)" || return 2
  while IFS='=' read -r key value; do
    [ -n "$key" ] || continue
    if [ -z "${!key+x}" ]; then
      value="$(printf '%s' "$value" | jq -r .)" || return 2
      printf -v "$key" '%s' "$value"
      export "$key"
    fi
  done <<< "$settings"
}

review_require_model() {
  local family=Astra model="${CODEX_REVIEW_MODEL:-}"
  [ "$1" = codex ] || { family=Opus; model="${CLAUDE_REVIEW_MODEL:-}"; }
  [ -n "$model" ] || {
    echo "No $family model is listed for the $1 reviewer. Install, update or sign in to its CLI, or to BB inside a BB thread." >&2
    return 2
  }
}

# Internal write-phase result, separate from the stable read-only verdict.
review_validate_fix_result() {
  jq -e '
    (.summary | type == "string") and
    (.decisions | type == "array" and all(.[];
      (.kind | IN("product", "architecture", "credentials", "verification")) and
      (.finding | type == "string") and (.question | type == "string"))) and
    (.tests | type == "array" and all(.[];
      (.command | type == "string" and length > 0) and (.passed | type == "boolean")))
  ' "$1" >/dev/null 2>&1
}

# Validate the closed verdict plus the decision/findings relationship. The tree
# binds an output to this request even when a BB session has older verdicts.
review_verdict_predicate() {
  cat <<'JQ'
def text: type == "string" and length > 0;
def strings: type == "array" and all(.[]; text);
(type == "object" and (keys == ["decision","findings","verification"])) and
(.decision | IN("pass","changes_needed","verification_blocked")) and
(.findings | type == "array" and all(.[];
  type == "object" and (keys == ["blocking","evidence","file","issue","line"]) and
  (.file | text) and (.issue | text) and (.evidence | text) and
  (.blocking | type == "boolean") and
  (.line == null or (.line | type == "number" and floor == . and . >= 1)))) and
(.verification | type == "object" and (keys == ["checked","missing","tree"]) and
  (.tree | type == "string" and test("^[0-9a-f]{40,64}$")) and
  (.checked | strings) and (.missing | strings)) and
(if .decision == "pass" then
  all(.findings[]; .blocking == false) and (.verification.missing | length == 0)
elif .decision == "changes_needed" then any(.findings[]; .blocking)
else (.verification.missing | length > 0) end)
JQ
}

# Accept one JSON object with optional surrounding prose/fences. Never choose
# arbitrarily between multiple verdicts. json's decoder handles escaped quotes
# and braces in evidence strings, which hand-written brace scanners got wrong.
# Blank `verification.checked` notes are dropped: they are optional context, and
# a BB reviewer child (which gets no CLI-enforced output schema) has ended the
# list with "" and failed an otherwise complete pass. `missing` is never
# touched, so a malformed gap still fails closed.
extract_json_verdict() {
  printf '%s\n' "$1" | python3 -c '
import json, sys
raw = sys.stdin.read()
decoder = json.JSONDecoder()
objects = []
i = 0
while i < len(raw):
    if raw[i] != "{":
        i += 1
        continue
    try:
        value, end = decoder.raw_decode(raw, i)
    except ValueError:
        i += 1
        continue
    objects.append(value)
    i = end
if len(objects) != 1:
    sys.exit(1)
verdict = objects[0]
verification = verdict.get("verification") if isinstance(verdict, dict) else None
if isinstance(verification, dict) and isinstance(verification.get("checked"), list):
    verification["checked"] = [
        note for note in verification["checked"]
        if not (isinstance(note, str) and not note.strip())
    ]
print(json.dumps(verdict))
'
}
