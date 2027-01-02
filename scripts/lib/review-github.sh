# shellcheck shell=bash
# GitHub reads shared by review.sh, land.sh and ctx.sh. REST only: cloud agent
# sessions refuse GraphQL, which `gh pr` and `gh repo view` need. `gh api` fills
# in {owner} and {repo}. Every function returns nonzero when a read fails, so a
# caller can never mistake a failed read for "nothing there".

# Newest PR (JSON) in state $1 (open, all) for the current branch of this
# repository; empty if none. A fork's branch is not found. REVIEW_PR names the
# PR instead, for a caller that already chose one of several on the branch; it is
# empty once that PR has another head than the checked-out commit, or another
# base than the default branch.
github_branch_pr() {
  local branch
  if [ -n "${REVIEW_PR:-}" ]; then
    gh api "repos/{owner}/{repo}/pulls/$REVIEW_PR" \
      --jq "select((\"$1\" == \"all\" or .state == \"$1\") and .head.sha == \"$(git rev-parse HEAD)\"
        and .base.ref == .base.repo.default_branch)"
    return
  fi
  branch="$(git rev-parse --abbrev-ref HEAD | jq -Rr '@uri')" || return 1
  gh api "repos/{owner}/{repo}/pulls?head={owner}%3A$branch&state=$1&per_page=1" \
    --jq '.[0] // empty'
}

# Every item of a {total_count, <$2>: [...]} list at path $1, one JSON per line.
# Pages by number until total_count is reached: `gh api --paginate` follows Link
# headers, and a proxy that drops them ends the list early without an error.
github_list() {
  local path="$1" key="$2" page=1 seen=0 body count total separator='?'
  case "$path" in *\?*) separator='&' ;; esac
  while :; do
    body="$(gh api "$path${separator}per_page=100&page=$page")" || return 1
    read -r count total < <(jq -r --arg key "$key" \
      '"\(.[$key] | length) \(.total_count | numbers)"' <<<"$body") || return 1
    jq -c --arg key "$key" '.[$key][]' <<<"$body" || return 1
    seen=$((seen + count))
    [ "$seen" -lt "$total" ] || return 0
    [ "$count" -gt 0 ] || return 1
    page=$((page + 1))
  done
}

# Check runs and commit statuses on commit $1, as "name<TAB>bucket<TAB>link" with
# the buckets of `gh pr checks`. Like it, a newer run replaces an older one of
# the same workflow and event, so a superseded cancelled run does not count.
github_checks() {
  local runs workflows statuses
  runs="$(github_list "repos/{owner}/{repo}/commits/$1/check-runs" check_runs)" || return 1
  workflows="$(github_list "repos/{owner}/{repo}/actions/runs?head_sha=$1" workflow_runs)" || return 1
  statuses="$(github_list "repos/{owner}/{repo}/commits/$1/status" statuses)" || return 1
  jq -rn --slurpfile runs <(printf '%s' "$runs") \
    --slurpfile workflows <(printf '%s' "$workflows") \
    --slurpfile statuses <(printf '%s' "$statuses") '
    def bucket:
      if . == "success" then "pass"
      elif IN("skipped", "neutral") then "skipping"
      elif . == "cancelled" then "cancel"
      elif IN("failure", "error", "timed_out", "action_required", "startup_failure") then "fail"
      else "pending" end;
    ($workflows | map({key: "\(.check_suite_id)", value: "\(.workflow_id) \(.event)"})
      | from_entries) as $source
    | ($runs | group_by([.name, .app.slug, ($source["\(.check_suite.id)"] // .check_suite.id)])
        | map(max_by(.id)) | .[]
        | [.name, (if .status == "completed" then .conclusion else .status end | bucket), .html_url]),
      ($statuses[] | [.context, (.state | bucket), .target_url])
    | @tsv'
}

# Check names that branch protection and rulesets require on branch $1.
github_required_checks() {
  local branch protection rules
  branch="$(jq -rn --arg value "$1" '$value|@uri')" || return 1
  protection="$(gh api "repos/{owner}/{repo}/branches/$branch" \
    --jq '.protection.required_status_checks | .contexts[]?, .checks[]?.context')" || return 1
  rules="$(gh api "repos/{owner}/{repo}/rules/branches/$branch?per_page=100" \
    --jq 'if length == 100 then error("too many rules for one page") else .[]
      | select(.type == "required_status_checks")
      | .parameters.required_status_checks[].context end')" || return 1
  printf '%s\n%s\n' "$protection" "$rules" | sed '/^$/d' | sort -u
}
