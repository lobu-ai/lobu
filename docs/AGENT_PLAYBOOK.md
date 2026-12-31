# Agent playbook

Supporting rationale, incident history, and exact flags for the root and package agent rules.

The root `AGENTS.md` is loaded into agent sessions (`CLAUDE.md` inlines it for Claude), so it carries concise rules. Package `AGENTS.md` files add local rules; this file carries supporting context for both. Read the relevant section when a rule looks arbitrary, when you are about to argue yourself out of one, or when you need the full command.

Mechanical traps (build, SQL, testing, submodule, browser) live in `docs/GOTCHAS.md` instead.

## Workspace

**Explicit-path staging.** A commit is a snapshot of the index, not a diff of your intentions. A worktree that hosted earlier work still holds those files; `git add -A` commits the stale copies, which silently reverts already-merged PRs. Verify a "reverts merged work" review finding by diff direction against `origin/main` — never dismiss it as merge-base noise.

**One branch = one concern** means one concern, not one file. Split only for genuinely independent concerns or when the diff would be unreviewable.

**Conflict resolution.** Never resolve conflicts in the GitHub UI. Rebase ordinary branches locally against `origin/main`, then diff against the last real feature commit before squashing so a resolution cannot silently drop work. Submodule-pointer branches merge instead; follow `docs/GOTCHAS.md`.

## Data

**Request paths never aggregate history.** History only grows, so read-time aggregation cost grows with it while the answer stays bounded — the query gets slower every day for a result that does not change shape. Materialize the row or counter at write time and read it back by index. Run the one-time backfill in a migration, never per request.

**`events.id` is a stored-version id.** Connector resyncs supersede a row and allocate a new id for the same source item, so any identity or dedupe keyed on `events.id` breaks silently on the next resync.

**Organization rows.** Empty-looking orgs are frequently real human signups that have not been used yet. There is no bulk-delete that is safe, including "zero activity" filters.

## Runtime

**Compose-first (dogfood).** Agents default to new surface — a new tool, a new table, a new approval engine — because it looks like progress. It is mostly perimeter: every new read/write path is a gate every future reader must enforce, and the test surface grows faster than the feature. Before proposing surface, write down the composition (which Automation, which suggestion/approval/policy, which existing tool) and why it fails. Precedent: a "publish this insight?" digest automation plus a suggestion card plus the existing mutation gate covers the publication *trigger* with zero new SDK methods; only the boundary-crossing copy needed new surface. If the composition works, ship the composition.

**Dynamic-import exceptions.** Two call sites are grandfathered because they gate on the Node version before loading a large graph, and both must stay dependency-free until their checks pass:
- `packages/cli/bin/lobu.js` defers the existing CLI graph without duplicating it.
- `packages/server/src/server-entry.ts` runs the gate before dynamically loading the separate server bundle.

**Fail closed on durable state.** The failure mode this prevents: an operation that may already have succeeded is retried as if nothing happened, or an error is read as "safe to skip" and a delivery is dropped. Treat ambiguity as failure and reconcile idempotently.

**Coordination design brake.** If a change needs a second lock, a second retry budget, or a prose argument for why it terminates, the check is in the wrong place. Re-derive where the decision belongs before adding mechanism.

**Page-activated browser drafts.** Persist the draft operation and its normal Lobu notification. The generic extension badges exact pending URLs and activates the run only when the user visits one in a user-owned tab. Connector/reaction code owns the URL and page interaction, but no layer auto-submits — neither core nor connector nor extension code submits the draft on the user's behalf. To line pages up for the user, an agent or Automation opens them with the Chrome `navigate` operation's `for_user`: background tabs that are the user's from the start, where the draft is filled when they go to the tab.

## Evidence

**Recall and handoffs are leads, not current-state proof.** Distinguish proposed, accepted, implemented, and live-verified claims, with a date or revision. Reconcile conflicts against the intended target revision and running system; differences between code and the deployed system may be real. Preserve historical rationale without presenting it as current implementation. A newer observation does not override instructions, authorization, or safety rules. If an installed skill and the repository disagree, surface the exact conflict before following a copied procedure.

**Retain a lesson only if it changes future action.** After a correction or unexpected verification failure, identify the trigger, mistaken assumption, verified cause, changed action, and source evidence. An apology or reviewer suggestion alone is not proof. Search for an existing lesson and correct or supersede it rather than duplicating it; keep historical decisions historical. Prefer an executable safeguard for mechanical failures, package guidance or `GOTCHAS.md` for local traps, and root rules only for contributor-wide boundaries. Private incidents belong in authorized Lobu memory; publishing to a team workspace needs an explicit authorized destination. Link to canonical repo guidance instead of copying it. Do not retain task summaries, temporary state, code inventories, or generic wishes. No durable lesson is a valid result. Keep evidence references short; assess recurrence per task, not per review thread, and measure outcomes rather than retrieval counts.

**Red→fix→green.** Both outputs belong in the PR body. If you cannot reproduce the bug, that is a reportable dead end — a speculative fix costs more than the bug.

**Mutation checks.** A test that passes after you break the code proves nothing. Assert the old pattern exists, make a countable source change, confirm the focused test fails, then restore and rerun green.

**Absence needs `origin/main`.** A working-tree grep proves nothing about what exists — your tree is stale by definition. `git fetch -q origin && git grep <pattern> origin/main`; the fetch is load-bearing because `origin/main` itself goes stale.

**Never done off a typecheck.** Boot it, exercise every branch you touched, clean up test data you created. "It compiles" is a legitimate report only if you say that is all you ran.

**Deletion evidence.** Trace the full workflow, not only the import graph. Low production usage is not evidence that code is safe to delete, and docs and help text are load-bearing too.

## Gates

| Command | What it actually does |
|---|---|
| `make pre-pr` | Local fast gates (typecheck, knip, lint, naming/LLM/entity checks) — catches the cheap common misses before push. No DB, no remote. |
| GitHub CI (`ci.yml`) | **The canonical gate** — full Linux graph on GitHub-hosted runners, free on this public repo, ~5–7 min per PR. |
| `make pr-full` | Optional: full staged graph on Daytona, then Boat, then local when CLIs are absent. Installed but unusable CLIs fail closed. Force `REMOTE_CI_PROVIDER=boat\|daytona\|local`; Boat requires a current CLI with `boat run` / `boat status --check` (verified with 1.0.68; update with `boat self-update`) and accepts `BOAT_TYPE` (default `default`), optional `BOAT_SNAPSHOT`, and `REMOTE_CI_TIMEOUT_SECONDS` (default 2700). Boat runs without account environment secrets and deletes its VM after the command. Not part of the required loop. |
| `make review` | Runs bounded review, safe fixes with focused tests, and independent verification, or a safe-class skip. Resume a handoff with `RESUME=<handoff.json> INSTRUCTIONS=<file>`. The full CI graph remains required. |
| `make ui-review` | Records exact UI proof for Owletto pointer changes; passes non-Owletto changes and complete, forward-only pointer diffs confined to unhosted trees (`UNHOSTED_PREFIXES` in `scripts/lib/ui-review-proof.ts`) as not applicable. |

The macOS app lane stays on GitHub/Mac hardware. Semantic review can run alongside GitHub CI. A clean committed HEAD receives `pi-review` success only after its exact `ci.yml` run passes. Cached verdicts retry publication without another model invocation. Review does not start a surprise full package build. See [the review contract](REVIEW_SCHEMA.md) for the verdict, persistent branch budget, and explicit resume flow.

**Do not re-run review to buy a second opinion.** The driver caches the verdict on exact diff content plus merge base, and on a rerun with the same reviewer focuses on the delta since the last reviewed tree and its affected callers. A changed merge base (a rebase or a merge from `main`) forces a full review, so rebase before the first run, not between runs.

**GitHub CI cancels per-ref.** A new push to a PR cancels its in-flight CI run (superseded runs die); each branch/PR has its own group, so runs across PRs are independent.

**Private repositories without branch protection.** Adding a payment method does not enable branch protection on a Free organization's private repos. Use `make land N=<pr> SUBMODULE=<registered path> REQUIRED_CHECKS='ci,pi-review'` from the parent worktree when the child repository has no Makefile, naming every required CI/review context for that repository. Omit `SUBMODULE` for the current repository. The helper verifies that an explicit fallback targets a private branch with no branch-protection rule and no repository or inherited rulesets; failed or partial policy discovery refuses the merge. In protected repos, explicit names add to GitHub's required contexts. Requirements are refreshed before merging, all named checks must have reported satisfying results, and the merge locks the exact local/remote PR head without admin bypass. `CHECK_ONLY=1` performs the same checks without merging.

**Knowing when every required check has reported.** `gh pr checks <n> --required` prints only contexts GitHub has returned for the pull request. Lobu's required `integration` fan-in waits on the `integration-vitest` shards and `integration-bun`, and GitHub does not return it until it starts. Early on it is therefore absent rather than `pending`. A wait loop that counts `pending` rows exits successfully while that required check is still missing, and the merge fails with `Required status check "integration" is expected.`

Diff the branch-protection list against the merge-satisfying results instead:

```sh
required_contexts=$(
  gh api repos/lobu-ai/lobu/branches/main/protection/required_status_checks --jq '.contexts[]'
) &&
satisfied_contexts=$(
  gh pr checks <n> --required --json name,bucket \
    --jq '.[]|select(.bucket=="pass" or .bucket=="skipping")|.name'
) &&
comm -23 \
  <(printf '%s\n' "$required_contexts" | sort) \
  <(printf '%s\n' "$satisfied_contexts" | sort)
```

The chain must exit zero **and** print nothing before merge. Nonzero does not mean the read failed: `gh pr checks` exits 8 while checks are pending and nonzero when one has failed, so the `&&` chain stops there before `comm` ever runs. Output, when it runs, names a context that is either not merge-satisfying or not yet reported. Either way you are not ready to merge — run `gh pr checks <n> --required` to tell a reported failure or pending result apart from an absent context.

**Review skip rule.** Trusted CI uses the default branch's classifier to automatically post safe-class `pi-review` after exact-head CI; no PR-supplied script executes with write credentials. Inert text documentation can skip regardless of line count. Small additive tests/exact test renames, snapshots, exact quoted `model:` swaps, and pure existing Owletto pointer bumps can also skip. Runtime source, dependencies/lockfiles, config, instructions/skills/prompts, binary/symlink/executable files, review/CI tooling, mixed pointer changes, and unknown paths still need independent review. Local `REVIEWER_MODE=full` forces review; `REVIEWER_SHADOW=1` measures eligible diffs. Optional findings never trigger a fix cycle, and numerical scores are removed.

**Pure pointer shortcut.** Use `make bump SUBMODULE=packages/owletto [TARGET=<ref>] [ARTIFACT=<url>]` instead of a full task worktree. It creates a lightweight isolated worktree, commits and pushes the pointer, opens the PR, runs `ui-review` (reusing exact proof or accepting `ARTIFACT`), and enables squash auto-merge. It runs no local `make review`: the trusted Review Policy workflow posts the safe-class `pi-review` once exact-head CI passes. It stops with the PR open if `ui-review` or auto-merge fails.

**UI proof.** `gh` cannot upload images inline. Capture before shots from the unmodified branch and after shots from the same booted app (auth recipe in `docs/BROWSER_TESTING.md`), base64-embed the PNGs into one self-contained HTML comparison page, host it at an HTTPS URL, and pass that URL as `ARTIFACT` to `make ui-review`. The gate records it on the exact merged Owletto PR, links it from the parent, and binds the evidence to that parent-base and Owletto-pointer pair for normal PR review. A rerun may reuse an exact proof already recorded for that pointer pair. Complete, forward-only endpoint diffs confined to unhosted trees (`UNHOSTED_PREFIXES` in `scripts/lib/ui-review-proof.ts` — none ship a hosted surface, so no URL can exist to compare) pass as not applicable; every other pointer change needs reusable exact proof or an `ARTIFACT`.

**Action & approval gates.** Connector approval is an organization policy decision with five effects. Auto executes. Log executes and records the run on its card. Check holds the run at `pending_check` until the calling agent confirms it meets the rule's note with `operations.confirm`, or withdraws it with `operations.cancel`; an unconfirmed Check expires as a timeout, and a caller that cannot confirm (a person, a code-only Automation, or an agent's chat send for an Automation turn, which its MCP session cannot confirm as that Automation) gets Ask instead. Ask parks a run at `approval_status='pending'` for a person. Block refuses it. Rules stop agents, connected apps and Automations, never a person acting in the web app (`isPersonInWebApp`), not even Block; an agent reply sent through a chat connection is not a person and keeps the rules. Connector definitions describe read/write kind and impact; they do not grant approval. Trace `resolveConnectorPolicy` (`packages/server/src/authz/entity-policy.ts`) and the shared evaluator (`authz/connector-policy.ts`) for discovery, admission, approval rechecks, and worker dispatch. Rules target the organization, a connector, or a connection, with operation or impact-category scopes. Workspace grants fold narrowest-wins; guardrails (Log, Check, Ask or Block, with an optional note), rules for one agent, app or Automation, and allowed-actions lists only tighten. The exception is a caller's own Auto rule for one exact action on one connection ("Always allow" on the Activity card): it lifts Ask for that caller, including workspace Ask rules (an agent's also lifts Ask for the Automations it owns, except an Automation's own Ask rule), but never Block, Check, Log, an allowed-actions list or a device owner's hold, and a `local:` app cannot hold one. A declared `automation_source` names the policy caller only while the session holds that run's window lease. Allowed-actions lists limit writes only. Unmatched operations run Auto; holding or blocking one requires an explicit rule. Organization connector rules use the collection API, authorized by an owner/admin web session or an explicitly human-minted `policies:write` PAT. Agent restriction edits require an owner/admin human web session. Run approvals require a human session from an owner/admin or the run's decider (`runDeciderUserIdSql` — an entity change's recorded field owner, or the creator of a currently `private` connection pinned to their own device). Internal browser steps inherit their running parent's admitted approval, but an explicit child Block still vetoes them. A user-owned page visit remains a separate activation condition and never authorizes auto-submitting a draft.

## Post-merge rollout verification

For a prod-visible surface, schedule a follow-up around 25 minutes later. If the deploy is still stale, reschedule instead of polling in the foreground. Once it lands, run:

```sh
MERGE_SHA=$(gh pr view <n> --json mergeCommit --jq .mergeCommit.oid)
git merge-base --is-ancestor "$MERGE_SHA" "$DEPLOYED_SHA"
```

Two ways this gate silently never opens:
- **Gating on the branch head instead of the squash commit.** A squash merge writes a new commit with no ancestry link to the branch, so the branch head cannot prove the rollout.
- **Reversing the argument order.** Merge commit first; reversed, it accepts a stale deploy.

Record the result when it lands.

## Session efficiency

- Exact local tests remain the fastest red-green loop; GitHub CI owns CPU-heavy breadth. `make pre-pr` covers the cheap local gates before push.
- `gh pr checks <n> --required` plus `gh pr view <n> --json number,title,isDraft,mergeStateStatus,reviewDecision` is the compact status read; avoid the much larger `statusCheckRollup` payload.
- Delegated CLIs (OpenCode, Claude CLI) get polled at most once per 4.5 minutes unless they finish, request input or approval, or the user asks for an immediate update. Read only output since the last cursor. Ask them to persist detailed evidence to files and return compact status, counts, failures, and exit codes; never replay a full session or stream verbose diffs into the supervising context.
- Screenshots are the single largest context-bloat source. Prefer `get_page_text` / `read_page` / `javascript_tool`, and screenshot only when visual layout itself is under test.
- An oversized inline tool argument stays in the transcript and is re-read for the rest of the session: write the script to a file and pass its path, and return summaries rather than raw dumps.
- For a one-line or config-only change, take one CI snapshot and move on.
