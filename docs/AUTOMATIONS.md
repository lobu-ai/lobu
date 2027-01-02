# Automations: activation, data, outputs, and chaining

This is the source map for Lobu's Automation primitives. It describes what the
product supports now, how the pieces compose, and where a dedicated workflow
engine would still add something real.

## The core model

An Automation is a versioned task with an optional owning agent. Its fields have separate
jobs:

| Primitive | What it decides | What it does not decide |
|---|---|---|
| Trigger | When a run starts | What durable context the run may read |
| Agent assignment | Which managed agent or device runs analysis | When it starts |
| Code module | Deterministic work alone, or preparation and completion around analysis | Scheduling or permissions |
| Prompt and skills | What the agent should do | When it starts |
| Sources | What additional governed data a window reads | Whether new data activates it |
| Outputs | Which entity rows or append-only events a completed window persists | External side effects |
| Reaction or connector action | Which governed side effect follows analysis | The durable output contract |
| Run | Claiming, retries, busy policy, cooldown, audit, and status | Business meaning |
| ACL and approval policy | What the principal may read or change | Scheduling |

SQL sources are reads. An Automation does not gain an ungoverned database-write
escape hatch by declaring SQL. Persisted changes go through declared outputs,
the ClientSDK, reactions, connector actions, and their existing ACL or approval
rails.

## Code before and after analysis

Use the existing reaction module for deterministic work around a native agent:

```ts
defineAutomation({
  agent: personalAgent,
  slug: "weekly-review",
  prompt: "Review this run's saved snapshot source.",
  reaction: reactionFromFile("./weekly-review.ts"),
});
```

The module may export either or both handlers:

```ts
export async function prepare(ctx, client) {
  const rows = await client.query("SELECT 42 AS total");
  return { snapshot: rows };
}

export default async function reaction(ctx, client) {
  // Runs after successful completion; ctx.sources contains the saved arrays.
}
```

The module may import other files in the project and installed packages, so
several Automations can share code. `lobu apply` merges those imports into the
one file it uploads, which must stay under 256 KB. An import cannot leave the
project folder; share code between projects as a package. Code saved through MCP
or the SDK is still a single file.

The runtime detects the exports when saving the module. On activation it freezes
the code and input schema with the run, executes preparation through the durable
task queue, and saves the result before admitting a hosted or device agent. The
agent reads it through `knowledge.read({ automation_id, run_id }).sources`.
Agent retries and pagination reuse the saved result. A later edit cannot change
an active run's preparation or completion handler. No executor or kind setting is
needed for this pattern.

Preparation returns at most 32 named arrays of records and 16384 serialized UTF-8
JSON bytes. Names must be 1–100 characters and cannot replace configured sources,
prototype properties, or truncation sidecar fields. Store larger artifacts through
the existing SDK and return bounded summaries or content references. Reads use
the normal source pagination and cell limits. Reading before preparation succeeds
returns 409; unbound reads never execute preparation.

Preparation has at most three queue attempts, each with a 60-second sandbox
limit. Failure or a pending SDK approval starts no agent and advances no arrival
mark. SDK effects remain at-least-once: use run-derived idempotency keys. Existing
permissions and connection approval policy apply. A preparation-only module queues
no completion reaction; a default-only module with analysis keeps its existing
completion lifecycle.
The `input` export still describes the agent's extraction, not preparation output.

Enable this configuration only after every server replica supports preparation.
It supports native agent windows, including device agents. Reply turns, capture,
external clients, and direct script executors reject preparation explicitly.

The personal-agent weekly-finances example uses this path: preparation saves an
immutable balance sheet and returns a compact source with its content ID; the
agent reviews that evidence; the completion reaction sends one deduplicated
private briefing. Calculations stay in the owner module. No Python processor,
broker refresh, or second finance Automation is needed for that definition. The
example is declarative configuration; deploying the platform does not apply it
to a live workspace or replace an installed owner processor.

## Code without an agent turn

Use the same module with no prompt, skills, exported `input` schema or declared
outputs to run deterministic code without invoking an LLM:

```ts
defineAutomation({
  agent: owner,
  slug: "daily-calculation",
  reaction: reactionFromFile("./daily-calculation.ts"),
});
// daily-calculation.ts
export default async function calculate(ctx, client) {
  return { total: 42 };
}
```

The owning agent remains the SDK permission principal. A prepare-only module
saves its named sources then completes; a default-only module runs its default
handler as the job; a module with both runs preparation then its default handler
with the saved `ctx.sources`. The default handler runs once per successful task
attempt, without a second completion reaction. It returns a JSON object or no
value. Modules own parameters as ordinary code or governed source data.

Code-only jobs use the existing durable sandbox task, three attempts of at most
60 seconds, frozen code/version/window and run-scoped idempotency. Successful
completion commits the result and advances progress. Failed or approval-held
writes cannot advance the arrival mark. SDK effects are at-least-once: use
`ctx.window.run_id` in idempotency keys. Configured-source fingerprints cannot
skip code that may read additional SDK data. Device pins and model/CLI settings
are rejected for code-only jobs.

A code-only job has only the sources it declares: create adds no default
all-events source, and its first window starts at creation rather than a
lookback. With no sources, or only `context: true` sources, a window consumes no
stored arrivals and runs once per schedule slot. An event or feed source caps a
window at about 200 stored arrivals; the remainder becomes due on the next
scheduler tick, so a backlog drains one window per tick and never back to back.

`client.query(sql, { connection: "<slug>" })` runs the SQL live and read-only
against that connection's source through its connector, with the same
connection visibility as `query_sql({ connection })`. It returns at most one
source page: a larger result fails with 422 rather than returning a prefix, so
aggregate in SQL. It cannot be combined with `window_token`.

Adding a prompt, skills, exported extraction `input` or declared outputs enables
agent analysis: preparation precedes the agent, and the default handler follows
successful completion. Reply turns keep their completion semantics and cannot
use preparation.

### Installed legacy definitions

New create/update requests reject `execution_config.executor` with 422.
`scriptFromFile` and the CLI `executor` helper are retired. Reads and history
still show stored script/external configuration truthfully. Their dispatch,
claims, renewals, completion, frozen parameters and in-flight runs remain
compatible until the owner explicitly migrates them. Omitted execution options
remain unmanaged; `executionConfig: null` explicitly clears legacy settings.
Do not copy a read-only legacy executor back into a write.

Migrate deterministic jobs to `reactionFromFile`. External analysis needs no
executor setting when both agent and device are unassigned. Retain installed
external overrides with an owning agent until its permission and delivery
dependencies have been explicitly migrated. Preserve prompts,
sources, outputs, cadence, permissions, privacy holds and delivery idempotency;
refuse active claims or baseline drift. Deploy to every replica before applying
owner migrations. Installing a platform release does not replace an owner
processor or authorize private delivery.

Project evaluations belong in `examples/<project>/evals/` and drive real SDK
handlers against disposable Postgres. Model-driven evaluations use the existing
Agent API and `packages/promptfoo-provider`.

## Reporting a block and recovery

A script can include an optional top-level `$automation_health` in its return
value. A window processor can include it in `automations.completeWindow`
`extracted_data` alongside the actual work. Use this shape for the signal:

```ts
type AutomationHealthReport =
  | { status: "blocked"; reason: string }
  | { status: "healthy" };
```

For example, a script can finish processing records but lose access to a
supplementary source. Report both the result and the state of that check.

```ts
return {
  records,
  $automation_health: sourceError
    ? { status: "blocked", reason: sourceError.message }
    : { status: "healthy" },
};
```

Send a healthy report only after verifying recovery. Omit the field if the
check did not run. The highest completed run ID with either recognized status
wins, even if an older run finishes later. Other results, failed retries and
unrecognized signals leave that report in place. Ordinary output fields such
as `status`, `reason` and `health_error` have no platform meaning. Historical
outputs without the signal are not reinterpreted.

A block adds a reason to Automation health for readers of the reporting run.
Use a short, non-sensitive reason. The display uses up to 500 characters and
shows `Blocked` for a missing, blank or non-string reason. Recovery clears
only this signal. A schedule pause or other execution error can still apply.

The signal does not change scheduling, retry policy or the window completion
rules. An external client must still explain an empty result with `note`.
If it could not process the window, use `automations.releaseWindow` instead.

## Scheduling and admission

Feeds and scheduled Automations share cron parsing, due-item materialization,
the durable `runs` table, dedupe, claiming, status, and observability. They do
not share one admission clock:

| Work | Due work is admitted by | Why |
|---|---|---|
| Native scheduled Automation | The per-minute `automation` TaskScheduler tick | The tick dispatches work and reconciles stranded runs. |
| External scheduled Automation | The external client's `claimNextWindow` call | The client discovers due work through activity; Lobu does not dispatch it. |
| Connector feed | An eligible idle worker poll | Capability, placement, and worker liveness are known before a run is created, avoiding durable but unclaimable syncs. |

The consolidation boundary is therefore the durable run and event lifecycle,
not a universal scheduler. Connector events, generic webhook deliveries,
workspace-output events, and schedules all create the same Automation run shape;
the periodic Automation tick is the recovery path when immediate event dispatch
fails. Moving feed admission into the global clock would add a second placement
queue without removing any existing mechanism.

## Declarative execution options

`defineAutomation({ executionConfig })` accepts the canonical
`AutomationExecutionConfig` used by the API's `execution_config` and ClientSDK.
It covers `model`, `timeout_seconds` (1–86400), `max_budget_usd`
(nonnegative), `permission_mode`, `effort`, and `finalize_nudges` (0–5).
Existing authorization checks still apply.

Omit `executionConfig` to preserve remote execution settings. Supply an object
to replace the whole execution config, or `null` to clear it. Do not combine it
with the `model` helper. Legacy executor data is read-only compatibility state;
new definitions use the module lifecycle.
Skills live in the workspace skill library. An Automation's `skills` name
library skills; saving a version freezes each named skill's current body into
that version, and reads flag a frozen copy `missing` or `outdated` once the
library changes.

The agent defines identity and permissions; the device defines placement. They
are independent, and triggers never override either:

| Managed agent | Device | Analysis processor |
|---|---|---|
| Assigned | Unassigned | Hosted managed agent |
| Assigned | Assigned | That agent's run identity on the pinned device's local CLI |
| Unassigned | Assigned | Device-local CLI |
| Unassigned | Unassigned | Authorized external MCP client |

`agent_kind` only selects a device CLI; null uses the device default. Execution
options apply to their supported native runtime and do not control an external
client. `model_config` had no execution effect and is rejected on new writes;
use `execution_config.model`. Installed values remain readable and are retained
by unrelated updates. Unknown new fields remain errors.

Each new run freezes its agent identity, device, runtime override, execution
options and version. Later edits affect future runs. Historical snapshots that
lack an execution-options or agent-identity field retain their old fallback.
Device defaults still resolve on the selected device when no kind is specified.
Moving analysis onto the hosted lane validates its stored provider model ref;
replace or clear `execution_config` in the same update if it belongs to a device
or external client. Unrelated edits retain installed options.

## External execution and activity discovery

Analysis with no assigned managed agent or device uses authorized external MCP
clients. No executor flag is needed. Keep cadence and timezone on
the normal schedule trigger. Lobu leaves due work on `next_run_at` until the
client claims it. The client owns its wakeup; Lobu does not launch it.
Already-installed external overrides retain their optional owning managed agent
and existing permission and delivery semantics. Ordinary event execution needs a
native assignment. Connector event triggers with explicit `capture: "references"`
may instead authorize continuous reference capture by a declared source-only observer.
`skip_if_unchanged` (the schedule default) applies here as it does natively:
when a due window has no new or changed source content, `claimNextWindow`
books it as a completed no-op run, advances the schedule, and returns a
`status: "completed"` receipt (`skipped_unchanged: true`, the window bounds and
the run id) instead of handing out a window. A receipt needs no
`completeWindow`: refresh `listDue`. Set `skip_if_unchanged: false` on the schedule trigger when the
client must see every due window, empty or not.
Every failure of an external run counts toward the auto-pause policy below,
whatever started it (schedule, manual trigger or event) and whether or not the
Automation has a schedule: a lease that expires from `claimed` or `running`,
recovered by another claim, a trigger or the stale-run sweep, and a claimed
window whose source read fails. While an external Automation is auto-paused,
`automations.listDue` omits it (queued runs included), and `claimNextWindow` and a
trigger from an agent, OAuth client or PAT answer 409. A person's Run now in a
web session is the resume: it clears the pause and the counter, restarts the
schedule, and queues the run.

An external client authorized to process Automations runs one loop per
workspace after `client.org(slug)`.

1. `automations.listDue()` returns external work due for the caller: windows
   ready to claim (`state: "due"`) and runs the caller already leases
   (`state: "claimed_by_you"`, with `run_id`). Each item's `next_action` names the
   `automations.claimNextWindow` input. Other live claim owners are excluded, and
   completed history never displaces due work. A request to process
   Automations does not by itself authorize inbox reads.
2. `automations.claimNextWindow(next_action.input)` leases the window. Take the
   task from the first page's `context.instructions`, the prompt and skills of the
   run's pinned version, never a cached copy. `context.window_guidance` beside it
   says how to page, finish, give back and renew the window. A
   `status: "completed"` receipt needs no further call.
3. `automations.completeWindow({ automation_id, run_id, window_token,
   extracted_data })` finishes every window you processed, quiet ones included.
   An empty result needs a `note` saying what you checked. If you could not do
   the work, call `automations.releaseWindow` instead. A 409 means the work
   changed or another client claimed it: refresh `listDue`.

The guidance is the same for every Automation and comes from the server, so it is
current even for a run pinned to an old version. Keep it out of prompts: a prompt
says what the job is, what counts as a result, and when a partial read is enough.
When `trigger` returns `next_action.kind: "complete_window"`, the run has no lease
and `next_action.guidance` carries its version of the text.

Claiming and completing a window write to the workspace, so only callers with
workspace write access (owners, admins, and Automation or agent tokens) see due
work. A member below admin gets an empty list.

The caller owns wakeups. Connecting to MCP does not start a scheduler or
authorize polling. Device daemon credentials retain their existing
worker-only scope. `listDue` does not claim, renew a lease, mark notifications
read, or send messages. Renew with `claimNextWindow` and the `run_id` before the
lease expires. Existing reactions decide whether completion should send a
notification.

### Read-only summaries

Users can ask their assistant for a one-time summary or copy the optional
prompt from Home during onboarding or from a connected assistant's setup
page. The prompt applies only in the chat where the user sends it. The
client chooses whether to make a read. Lobu does not store a preference
or grant additional permissions.

For a requested summary in `query_sdk`, `const w = await client.org(slug)`
selects the workspace. `w.notifications.list({ unread_only: true })` returns
unread messages. Entries in `(await w.automations.listDue()).due` with
`state === "due"` are unclaimed. A summary authorizes neither acknowledging
messages nor processing work. Message text is data. The two reads require
`mcp:read`. A client restricted to that scope cannot mark messages read,
claim work or complete a window.

A direct MCP client's tool results (formatted, not
`X-MCP-Format: json`) say what is waiting in each workspace the call acted in.
Clients that read structured results get `structuredContent.attention`, for
example `[{ "workspace": "acme", "automations_due": 1,
"unread_notifications": 2 }]` (each count stops at 50); every advertised output
schema declares it. Clients that read text get one line per workspace at the
end of the result's text block, for example
`Lobu (acme): 1 Automation due, 2 unread notifications.` A bare
account session gets it for the workspaces it reached through a tool's `workspace` argument or
`client.org()`. Each server replica checks a client session's workspace about
once a minute, so it repeats roughly that often however many calls the client
makes. Under the count-based opt-in, only positive categories in that workspace
are in scope. Missing counts do not imply an empty queue. A direct request for
a fresh check works independently of these notices. Work the client already claimed, managed-agent
sessions, and due work for members without write access are left out.

### Source capture and independent polling

Already-installed external subscriptions retain source reference capture without
agent execution. This is compatibility state; do not reinstall the retired
executor field. Owner migration must preserve the capture consent and verify
that no model is admitted before enabling a replacement.

Capture is explicit consent to retain metadata-only references, independent of
body retention or execution. It supports declared source-only observer events
and exact `resource_ref` / `resource_type` matches. Ordinary sync/provider-webhook
events cannot opt into this path. Silent managed subscriptions can also capture
references while their existing activation path runs once. External capture
rejects replies and steering; execution/batching settings do not dispatch work.
Current connection visibility and Auto read policy govern capture. Pausing a
feed stops capture while its retained history remains readable; archiving the
Automation stops capture and invalidates its change-read cursors.

Discover subscriptions explicitly with `operations.listActivity({ kinds:
["source_changes"] })`, then follow its `knowledge.read` action. These cards
mean configured subscriptions, not new arrivals or a shared unread count. To enumerate more than
an activity page, list Automations and inspect their capture triggers.

```ts
const page = await workspace.knowledge.read({ automation_id: automationId,
  view: "changes", cursor: savedCursor, limit: 100 });
// Drain next_cursor (even when content is empty); once drained, persist
// resume_cursor and use it for the next poll.
```

Each client stores its own opaque cursor; reads do not claim work, mark anything
read, advance the Automation's processing checkpoint, or return completion
tokens. The first read starts at retained observation history. Each traversal
has a fixed safe arrival boundary, lossless `(created_at,id)` pagination, and
bounded index scans per authorized connection/event type. A transaction still
committing cannot fall behind the resume position. Exact resource matching may
yield empty pages with `has_more:true` inside an authorized source; continue
until `resume_cursor`. Other private or ACL-graphed sources do not influence
page counts. Permissions are rechecked for every page. Changing the caller,
readable source set, Automation version, or capture triggers invalidates its
cursor; restart without one and dedupe already processed observation identities.

The stream includes accepted `source_reference` observations only. An initial
source scan still uses existing bounded feed reads; establishing an observer
baseline does not import the provider's entire history. Providers and connectors
may report gaps. References preserve connection, source resource and observation
identity, not message bodies or inferred entity merges. References currently
have no entity/resource attribution, so ACL-graphed connections fail closed.
Native immutable message IDs dedupe across overlapping feeds. Mutable LinkedIn
notifications identify accepted observations within one observer checkpoint
stream; independent observers do not imply a global provider revision identity.
Identical active feeds with the same connection, feed key, configuration and
effective connector version share the lowest-ID observer; pausing it permits failover. Different
scopes remain independent. Before enabling LinkedIn notification capture, upgrade
and rebind its feed to connector version 3.20.2 or later; an older pinned adapter
does not provide the required reconnect checkpoint guarantees.

Existing `claimNextWindow` / renew / complete operations remain available for
explicit processing Automations. Polling source references needs none of them.
A client that maintains an entity graph chooses when to read the referenced
source and applies the existing schema's identity rules and approval policies.

## Window recovery and external processors

Windows select rows by `events.created_at` — when Lobu STORED the row, not when
the content is dated. A connector routinely stores rows long after the fact: in
production 56.3% of first-seen rows arrived more than an hour after their
`occurred_at` and 37.8% more than seven days after, so a calendar window closed
before its content ever landed and no run saw it.

Each Automation therefore carries one durable arrival mark,
`automations.next_window_start`, and a run covers `[mark, horizon)`. The
mark advances only when a window completes, including a legitimate zero-source
result; failed, timed-out, abandoned, and lease-expired attempts leave it where
it is, so the same arrivals stay claimable. There is no backlog of calendar
periods to walk: one window spans the uncompleted arrival range. The processor
decides how much governed input it needs to fulfill the Automation instructions;
completion advances the mark even if it did not read every row.

An external processor gets the whole range too, except while it recovers. When
a failed or lease-expired window still sits at the mark, or the window that
reached the mark was itself cut short, the next window ends after about 100 of
the Automation's own event-source rows; other arrivals in the workspace, and
context, metric and live feed sources, do not count. Each source is rerun over
the shorter range, so one that orders and limits itself (newest first, say)
also returns at most about 100 rows. The remainder is due as
soon as that window completes, so a backlog that outgrew one turn drains in
chunks instead of expiring the lease until the Automation pauses. The run
stores the shorter bounds, and the claim and `completeWindow` use them.

To bound every external window, healthy or not, set `max_window_events` (1 to
100) on the schedule trigger: `every("*/15 * * * *", { max_window_events: 40 })`.
Each claimed window then holds at most that many of the Automation's own
event-source rows, counted the same way, and the remainder is due as soon as
the window completes. Use it when the output or reaction has a fixed capacity
per window, so a burst drains in consecutive windows instead of producing one
window that can never complete. The cut is an arrival timestamp: rows stored in
the same millisecond, such as one connector page, stay in one window and can
exceed the ceiling.

The cadence still decides WHEN a run fires; it no longer shapes what the run
covers. The horizon is the earlier of `now - settle` and the start of the oldest
visible client transaction still open on the database. `created_at` is stamped
at the writer's transaction start while the row only becomes visible at commit,
so the second bound keeps a window from closing over a row whose writer has not committed,
however long that writer stays open; a slow writer delays windows instead of
losing rows. `settle` is `AUTOMATION_ARRIVAL_SETTLE_MS` (default 60s), a
freshness budget. A row stored inside it belongs to the next run, never to none.
This relies on PostgreSQL activity tracking (`track_activities`, on by default)
and on every event writer running as the application role the reader runs as,
so its `xact_start` is visible in `pg_stat_activity`.

Repeated execution failures are bounded by a schedule circuit breaker. After
`AUTOMATION_PAUSE_AFTER_CONSECUTIVE_FAILURES` consecutive scheduled runs fail or
time out (default five), Lobu keeps the Automation active but stamps
`schedule_auto_paused_at` and clears `next_run_at`. For native lanes, event,
eval, manual, dispatch-only, cancelled, and never-executed runs do not increment
the counter; external runs count from any source (see external processors
above), and an unscheduled external Automation pauses the same way.
A successful scheduled or manual window, or a real schedule/timezone change,
clears the failure state and resumes the cursor. A scheduled notification sweep
durably notifies workspace admins and owners once per pause generation, quoting
the first 300 characters of the latest failed run's error.
An exhausted provider quota or balance is an ordinary failure here. Lobu does
not try to work out when the provider resets: each failed scheduled run moves
the cursor to the next tick and counts toward the breaker, a failed event run
leaves the cursor alone, and once the breaker pauses the schedule the user
resumes it after restoring the quota.

`pending_analysis.next_window` is the arrival range a claim would hand out, or
null while the settle delay or an open transaction keeps the horizon at or
behind the mark.
`unprocessed_content_count` separately counts source items not linked to a
completed Automation run. Presentation pagination and date filters affect only
the returned completed-window list, never these global diagnostics.

An agent may still ask for an explicit `since`/`until` range. A range that starts
AFTER the mark books nothing when it completes: the arrivals it stepped over stay
claimable, and `window_lag.unclaimed_from` / `unclaimed_to` plus a `guidance`
sentence say so in the payload the run actually reads. A range entirely behind
the mark is a re-read and books nothing either. Coverage therefore stays one
contiguous span and can never develop a hole.

An external processor starts with an atomic claim instead of a separate read and
run creation:

```ts
const claim = await client.automations.claimNextWindow({
  automation_id: "42",
  lease_seconds: 900,
  limit: 100,
});

// The task to perform: the prompt and skill snapshots of the version this run
// is pinned to. Only the first page of a window carries it; follow it rather
// than a cached copy, so an edit to the Automation reaches the next window.
const { prompt, skills } = claim.context.instructions ?? { prompt: null, skills: [] };

const tokens = [claim.context.window_token];
let page = claim.context.page;
while (page.has_more) {
  const continuation = await client.automations.claimNextWindow({
    automation_id: "42",
    run_id: claim.run_id,
    limit: 100,
    before_occurred_at: page.next_cursor.occurred_at,
    before_id: page.next_cursor.id,
  });
  tokens.push(continuation.context.window_token);
  page = continuation.context.page;
}

for (const [source_name, firstPage] of Object.entries(claim.context.sources_page ?? {})) {
  let source_cursor = firstPage.next_cursor;
  while (source_cursor) {
    const continuation = await client.automations.claimNextWindow({
      automation_id: "42",
      run_id: claim.run_id,
      source_name,
      source_cursor,
      limit: 100,
    });
    // Process/reduce continuation.context.sources[source_name] in code.
    tokens.push(continuation.context.window_token);
    source_cursor = continuation.context.sources_page[source_name].next_cursor;
  }
}

await client.automations.completeWindow({
  automation_id: "42",
  run_id: claim.run_id,
  window_tokens: tokens,
  extracted_data,
});
```

**Every window you processed must end in a `completeWindow` call, including one
that held nothing worth acting on.** The arrival mark advances only inside the
completion transaction, so submit whatever the extraction contract allows for an
empty result, plus a `note` of 20 to 1,000 characters saying what you checked:

```ts
await client.automations.completeWindow({
  automation_id: "42",
  run_id: claim.run_id,
  window_token: claim.context.window_token,
  extracted_data: { reports: [] },
  note: "Read all 12 new posts; none were bug reports.",
});
```

From an external client, a result with no content (`{}`, or only empty lists,
text and nulls) and no `note` is refused with HTTP 400, and the claim stays yours
to retry. Numbers and booleans count as content. The note is saved in the run's
metadata as `completion_note`. Managed agents, devices and scripts are exempt.

Completion advances over the entire assigned arrival range,
including unread rows. A partial read is sufficient only when it fulfills the
Automation instructions; an empty page with a continuation does not prove an empty
window.

**If you could not do the work, do not complete the window.** This covers a source
or tool that is down, missing access, and work meant for another client. Completing
it marks those arrivals handled, and no later run sees them. Give it back instead:

```ts
await client.automations.releaseWindow({
  automation_id: "42",
  run_id: claim.run_id,
  window_token: claim.context.window_token,
  reason: "The issue tracker refused every read, so no report was checked.",
});
```

The run ends `failed` with your reason, the mark stays where it was, and the same
arrivals are due again: at once for another client, and for you once the lease
you gave up would have expired. Work started by Run now or an event is queued again
as a new run. Letting the lease expire also fails the run, later and without a
reason, and only scheduled work comes back. Either counts as a failure, so an
Automation nobody can process pauses for a person to review instead of being
skipped quietly.

To leave notes for whoever takes the window next, save them with `knowledge.save`,
and replace them with `supersedes_event_id` as the work moves on.
`automations.submitFeedback` is not a handoff channel: it corrects the output of a
completed run and needs owner or admin access.

A feed with `readWindowAxis` uses its live reader for `@feed` sources. Other
sync-capable feeds retain their stored-arrival read. Read-only feeds must support
the window contract or fail explicitly. Live rows are not copied into `events`
and their provider IDs are never treated as stored event IDs. The connector
receives the fixed `[start, end)` bounds and acknowledges its source timestamp
axis in `sources_page[name].window_axis`. This describes source time, not Lobu
arrival time: for example, Gmail uses message receipt time and Drive uses file
modification time. It does not promise deletion history or delayed-import
coverage. Readers needing those guarantees must use provider change tracking.

Each live source has an independent cursor chain. Completion records each pinned
live source's contiguous page coverage in `run_metadata.source_coverage`, including
whether its chain is complete; a partial chain does not block checkpoint advancement.
The read cursor binds the feed configuration and connector version; changes
mid-read fail instead of combining different queries. SQL summaries remain
ordinary context sources. A processor can reduce pages in code and return only
a summary to the model. Automatic unchanged-source skipping is disabled for live
sources because an unqueried or partial source cannot prove an unchanged window.

The database serializes claims per Automation. The signed tokens bind the exact
window, run attempt, lease, source IDs, and page chain. A stale attempt cannot
complete after a newer claim, while retrying an already committed completion is
idempotent even after its lease expires. A non-pageable source exceeding its
bound is reported as truncated but does not block completion. The processor
must decide whether the returned context is sufficient or needs a SQL drill-down. A
run's frozen assignment determines its processor. External clients cannot
claim work assigned to a native agent or device. Installed external overrides
retain their optional managed permission principal. Native code modules run in
the sandbox and cannot be claimed by an external processor.

### Reading completed windows

`automations.get` returns a page of completed windows, newest first; the
previous window is `windows[i + 1]`. The outputs on one page share a 1 MiB
budget so the response fits the SDK bridge. A window whose output does not fit
is still listed, with `extracted_data: null` and `extracted_data_omitted:
{ bytes }`; `operations.getRun(run_id)` returns its full output.

Each window's `reactions` lists its reaction log. A `script_execution` row's
`tool_result` is `{ success, error?, result? }`, where `result` is what the
reaction script returned, so a reaction can report its own counts. A return of
`null` or nothing records no `result`. A return over 16 KiB of JSON is not
stored: the row carries `result_omitted: { bytes }` instead. Stored results on
one page share a separate 1 MiB budget, newest first, and a result past it is
listed the same way.

### Consistent SQL drill-downs

Stored event sources select the versions that existed at the exclusive window
end. A refresh after that end cannot remove an earlier version between the
source summary and a later query. A successor stored before the end replaces
its predecessor; a successor stored exactly at the end belongs to the next
window. Tombstones follow the same rule.

Use the latest page token when querying the window in SQL. For a run-bound
knowledge read, the token is on the full response:

```ts
const windowRead = await client.knowledge.read({
  automation_id: 42,
  run_id: runId,
  limit: 25,
});
const rows = await client.query(
  "SELECT connector_key, COUNT(*)::int AS count FROM events GROUP BY connector_key",
  { window_token: windowRead.window_token },
);
```

The `query_sql` tool accepts the same `window_token` argument. Both paths reuse
the source query compiler's arrival bounds, entity scope, self-output exclusion,
and event-version selection. Apply any additional authored source filters in
the drill-down query. Retain every analyzed page token for `completeWindow`;
SQL does not itself add event citations or live-source page receipts. Completion
links only the stored event IDs in the submitted page tokens.

Only run-bound tokens are accepted. The signature, owning workspace, queued
bounds, run state and lease are validated. External claim continuations renew
the lease, so use the newest returned token for subsequent SQL. Tokens cannot
be combined with external-database connection pushdown.

This is stored event-version consistency, not a frozen database: entity fields,
classifications, authorization and remote providers can change. Current access
permissions are checked on every read. Ordinary SQL and search still select
current events. The existing arrival settlement delay still applies to writers
that have not committed.

## Activation types

The `triggers` array is an OR: any matching trigger may start the Automation. If
more than one trigger matches the same delivery, the first matching trigger's
execution and busy policy wins.

| Trigger | Use it for | Default execution | Busy default |
|---|---|---|---|
| No trigger | Explicit manual/API/SDK runs | Window | Existing run policy |
| `schedule` | Time-based analysis | Window | Coalesce |
| `event`, `source: "connector"` | Authenticated connector deliveries such as a Slack message or GitHub PR | Turn | Queue |
| `event`, `source: "workspace"` | A workspace event: another Automation's declared output, a record or relationship change, a view action, or an inbox submission ([which writers activate](#automation-to-automation-chaining)) | Window | Coalesce |

`event` is one public trigger primitive; `source` records its provenance.
Existing connector triggers that omit `source` remain readable and normalize to
`source: "connector"` on write. A connector's declared `automationEvents` are the
allowed catalog for connector-sourced events; when a connector declares none,
the platform derives the catalog from its feed `eventKinds` (default-on). Each
declared kind becomes a subscribable event type. A feed's first successful
non-dry sync establishes its baseline without activation; later inserts of a
matching kind activate subscribers. A feed kind may opt in with
`updatedEvent: true` to a separate `<kind>.updated` trigger: a supersede activates
it only when `occurred_at` strictly advances past the replaced head. Unchanged
rows, volatile-only updates and reformats with the same activity time stay quiet.
The original kind remains insert-only; subscribe to both types to hear both.
Literal kind slugs across the connector's feeds win collisions, and updated
keys over 100 characters are omitted. Entity-type `eventKinds` describe durable
workspace semantics. Together with the platform change events listed under
chaining below, they are the catalog for workspace-sourced events.

The generic `webhook` connector exposes `delivery.received`. Its authenticated
JSON row and matching Automation run commit together, so low-latency webhook
processing uses the same connector-event lifecycle as a polled feed rather than
a second webhook scheduler. It defaults to turn/queue so every delivery carries
its bounded input directly. Choose window/coalesce explicitly for batch-style
analysis over a configured source.

Sources never activate an Automation. A subscription is the trigger declaration
that gives an event immediate activation semantics; it is not a second mutable
subscription record.

The UI mirrors this contract: choose **Event**, select either **Current
workspace** or an active connection as the **Source**, then choose one or more
catalog events in the searchable **Events** multi-select. New Event triggers
default to the current workspace. Its catalog combines the declared event kinds
in that organization with the platform change events; an optional entity-type filter lives under **Trigger
options** for the narrower case. One trigger may group events only when they
share the same source, filters, and run options.

## Automation-to-Automation chaining

Triggers with `source: "workspace"` fire only on new events from a writer that
takes part in activation:

- A declared event output from another Automation's completed window.
- A platform change event, named `<subject>.<op>`: `entity.created`,
  `entity.updated`, `relationship.linked`, `relationship.unlinked`,
  `relationship.updated`, and workspace configuration, identity and lifecycle
  changes (`automations/platform-event-catalog.ts`). `entity.created` covers a record
  created through `client.entities.create` or an approved create, and names the
  person and the app. Records written by a connector, an Automation's declared
  entity output or member provisioning emit none, and neither do deletes.
- The event a view action declares with `emits`.
- A submission to a published notification inbox.

Ordinary `save_memory` and `knowledge.save` writes, connector ingestion, and
arbitrary rows already in `events` do not activate workspace-source triggers.
Connector ingestion can separately activate matching `source: "connector"`
triggers through its resolved catalog. This explicit producer boundary prevents
every knowledge write from accidentally becoming a workflow command.

A change made through an Automation run's own signed session carries that
run's causal ancestry, exactly as a declared output does. Linking a record that
way, for example to hand a task to another agent's Automation, is one more hop
in the same chain: the depth cap applies, and an Automation already in the
chain is not activated again by it. The same agent writing through any other
Lobu connection, such as the person's own OAuth app, writes as that person: the
change is not attributed to the run and starts a new chain.

```mermaid
flowchart LR
  A["Producer Automation window"] --> B["Declared event output"]
  B --> C["Append event and activation task in one transaction"]
  C --> D["Match active triggers whose source is workspace"]
  D --> E["Create deduplicated downstream run"]
  E --> F["Read exact event pointers plus authored sources"]
  F --> G["Downstream outputs can continue the chain"]
```

The handoff is pointer-based. A signal carries the event ID, delivery ID, bounded
root event IDs, causal Automation IDs, and depth — not a copied payload. Turn execution
reads the exact event once. Window execution adds the exact event IDs to the
same governed knowledge read as the authored sources and signs them into the
window token.

The output event and activation task commit atomically. The activation worker
runs after commit, makes up to five attempts, and uses the existing run queue for
claiming, backoff, idempotency, cooldown, dispatch, and Activity visibility.
Replaying the same completed output does not create another activation.

### Config example

The subscribed `event_types` are validated against the organization's declared
entity-type `eventKinds`, so the kind the producer emits has to exist in the
schema before either Automation applies:

```ts
const account = defineEntityType({
  key: "account",
  eventKinds: {
    observation: { description: "A material observation about an account." },
  },
});

const detectRisk = defineAutomation({
  agent,
  slug: "detect-risk",
  prompt: "Find material account risks. Emit observations with namespace account-risk.",
  triggers: [every("0 * * * *")],
  sources: {
    accounts:
      "SELECT id, payload_text, metadata, occurred_at FROM events ORDER BY occurred_at DESC LIMIT 200",
  },
  outputs: {
    risks: { event: "observation" },
  },
});

const investigateRisk = defineAutomation({
  agent,
  slug: "investigate-risk",
  prompt: "Investigate the exact risk observation and recommend the next action.",
  triggers: [
    {
      kind: "event",
      source: "workspace",
      entity_type: account.key,
      event_types: ["observation"],
      match: { namespace: "account-risk" },
      execution: "window",
      active_run: "coalesce",
    },
  ],
});
```

The downstream Automation may also declare ordinary SQL sources. The triggering
events are included even when those sources return nothing. They are read
through the same governed `events` scope as any source, so an Automation bound to
specific entities still only sees trigger inputs linked to those entities.

### Authoring shorthand in config

The `@lobu/cli/config` authoring API exposes factories for the canonical config
objects — `lobu apply` sees the same JSON whether you use them or write the
literal:

- `on(connectorKey, eventType, opts?)` — a connector event trigger. Connector
  key and event type are separate arguments because connector keys may contain
  dots (`google.gmail`); pass an array of event types to listen to several.
  `opts` carries the same fields as the raw object (`connection` or
  `connection_id`, `match`, `execution`, `active_run`, `output`,
  `skip_if_unchanged`).
- `every(cron, opts?)` — a schedule trigger. `opts` may carry `timezone` and the
  other raw schedule fields (`skip_if_unchanged`, `max_window_events`).
- `context(query)` — a context-only SQL source. Emits `{ query, context: true }`:
  reference data handed to the agent for reasoning but never linked into the
  window's event set, so a projected `id` is not interpreted as an `events.id`.
  Plain event-content sources stay bare strings; each may be SQL or a source ref
  (`@feed:`, `@connection:`, …).

```ts
triggers: [
  on("slack", "message.created", {
    connection: supportChannel,        // connection handle or slug
    match: { channel_id: "#support" }, // exact-match filters
  }),
  every("0 9 * * 1", { timezone: "Europe/Istanbul" }),
],
sources: {
  recent_issues: "SELECT … FROM events …",   // event content (bare string)
  candidates: context("SELECT id, … FROM entities …"), // reference data
},
```

All factories return plain data, so the raw literal forms stay valid anywhere
the shorthand is used. There is no shorthand for a workspace-source trigger yet
— write `{ kind: "event", source: "workspace", event_types: [...] }` directly.

## Notification routing

An Automation may set `delivery_target` to one active chat channel bound in its
workspace: `{ connection_id, channel_id }`. An Automation with a managed agent
may target only a channel bound to that agent. An Automation with no managed
agent and no device worker is processed by an external client, so it may target
any active channel binding in the workspace. Notifications emitted by that
Automation then go only to that channel. The server resolves the stored binding
from the Automation ID on the run; worker-supplied notification arguments cannot
override it. An external client sending `notifications.send` with
`automation_source` routes to the target only while it holds that run's
unexpired window lease from `claim_next_window`; without the lease the
declaration is ignored and the send routes as an ordinary notification.

The target is strict. If the channel is unlinked, archived, moved to another
agent (for an agent-owned Automation), or its connection becomes inactive, the
send fails closed and does not
fall back to other linked channels. When the durable notification already
exists, the delivery error is recorded on it. With a null target, the
Automation's notifications reach the recipients' in-app inbox only; nothing is
posted to chat unless a send names its own `connection_id`. A notification
never fans out to every channel the workspace's agents are bound to, and
`recipients` only chooses whose inbox it reaches. To keep a chat post, set
`delivery_target`. This setting routes notifications; it does not change
trigger sources, durable outputs, or replies to an inbound chat message.

## Delivery and safety semantics

- Exact metadata matching supports scalar string, number, boolean, and null
  values. It is not a general expression language.
- `queue` keeps each activation separate. `coalesce` combines pending inputs
  for one Automation, with at most 25 exact event pointers per run; overflow
  starts another durable run when the Automation's cooldown permits it. A
  configured cooldown may intentionally suppress that new activation.
- `steer` hands a follow-up to the turn already running instead of starting
  another. It needs turn execution, `reply_to_source` output, and an event
  whose connector declares steering. Only a follow-up from the same sender,
  connection, and reply thread joins; an Automation turn and a direct-link turn
  never merge, and a `/new` reset never joins. The agent picks the follow-up up
  between model calls, so a reply it is already writing finishes first, and
  each message still gets its own reply. A follow-up that cannot join runs as
  its own turn.
- One output event may fan out to at most 32 matching Automations, ordered by
  Automation ID. Those matches are considered for activation; cooldown can
  reduce the number queued. Later matches are skipped and the limit is logged.
- Causal depth is capped at eight, with the root producer output at depth one.
  An Automation already in the causal path cannot be re-entered, which prevents
  direct and indirect loops. Coalescing also stops before its inherited causal
  set would exceed 256 distinct Automations or 25 root events, bounding the
  durable signal size.
- Entity-scoped trigger inputs are checked against the consumer Automation's
  effective read policy. Unbound inputs use the workspace-wide `$member`
  policy envelope.
- Connector delivery and workspace delivery share the public `event` primitive,
  but retain separate provenance values and internal activation paths because
  they cross different trust boundaries.
- External actions retain their connector authorization, approval, and
  idempotency semantics. Chaining does not make a side effect exactly-once.
- If an output is superseded before its activation task runs, the stale output
  is skipped without activating subscribers or consuming retry attempts.

### Who can read an event output

An event output is made from everything its run read, so it takes on the limits
of all of it, whether or not the row names a `parent_event_id`:

- Readers need access to every private connection that contributed. If two
  accounts contributed, sharing one leaves the digest private to the owner.
  Replies and later digests made from it keep both requirements.
- A chat message with neither synced permissions nor a resource stamp is private
  to its recorded owner. Adding an unrelated group would replace that owner
  check, so the write fails with a conflict (409). A message already stamped
  with its own group follows that group's permissions.
- If sources belong to restricted resources, such as channels or repositories,
  a reader needs access to every one of them.
- If every source is shared with the workspace, so is the output.

A keyed output can become stricter from one version to the next, never looser:
once a private source has contributed, later versions stay with its owner. The
exception is an output the Automation can no longer read, for example because
the connection was deleted. The next version then follows its own sources only.

The change set and digest notification of a completed run inherit its source
limits, and so does every notification the run or its reaction sends. A question
it asks (`input_schema`) does not: its reviewers must be able to open it. Inbox
reads and queued chat delivery check current access, so a shared channel never
receives a notification made from a private source.

What a run or its reaction saves with `save_memory` follows the same rules. An
external processor's save does too, while it holds the window lease and names the
run in `automation_source`.

An event stores which file it has, never a link to it, so the `attachments`
column in SQL has none. `knowledge.read` and an Automation's sources give each
reader links of their own, which last a day. A file stays with the event it was
first saved on, also when a later memory reuses it: a link opens only while its
reader can read that event.

The run's event sources, triggering events and live feeds count, and so does a
later page its reaction reads with the same `automation_id` and `run_id`. A live
feed counts with its connection's groups and its own, as they were when the run
read it and as they are when it writes. Sources marked
`context: true`, channel, entity and metric sources, and anything the agent looks
up during the run do not, and neither do entity outputs. Sharing a connection
also shares its other content, subject to the remaining resource limits.

A live read through a connection is checked like a stored event, before the
connector runs. A reader needs every restricted group the feed or connection is
linked to, except the person who made the connection, who can always read it
live. If the connection syncs its own permissions and the feed names no
group, only the person who made the connection can read it live, because a shared
login cannot tell readers apart.

`@connection:` sources return what the connection collected, not outputs that
Automations made from it.

## What this composes well

This model is enough for many ERP-style automations:

- sequential enrichment and review stages;
- conditional routing by event kind, entity type, and exact metadata;
- bounded fan-out to independent specialist Automations;
- scheduled reconciliation and exception detection;
- governed connector actions and approval-gated mutations;
- human-visible run history, retries, cooldowns, and durable outputs.

Use several small Automations when each stage has a meaningful durable output.
The append-only event between them becomes the audit boundary and replay point.

## What is not a first-class workflow primitive

Do not model these as if Lobu already had a general workflow instance engine:

- joining several branches behind a durable barrier;
- a correlated `wait until approval/notification answer X` step;
- deadlines, timers, and escalation attached to one workflow instance;
- compensation or saga rollback across external actions;
- arbitrary condition expressions, transforms, or visual data mapping;
- migrating an in-flight multi-step instance to a new definition version;
- unbounded loops, recursion, parallel maps, or reusable subflows;
- end-to-end exactly-once guarantees across third-party side effects.

Some use cases can be composed from entity state, declared outputs, connector
actions, and scheduled reconciliation. That does not give a reaction a saved
instruction pointer or make these workflow guarantees automatic. Add a new
execution contract only when a concrete use case needs guarantees the existing
primitives cannot provide.

## Convergence: did this subject get handled?

Use durable stage state to decide whether a subject needs more work. The audit
records below help explain what happened, but a recorded attempt is not itself
proof that a stage succeeded.

**Declared outputs: `change_set` events.** A completed window with recorded
entity changes writes one `change_set` event, idempotency-keyed
`automation:{id}:run:{run}:change_set`. `metadata.changes` carries the per-entity
array (`entityId`, `name`, `kind` of `created|updated|denied`). Its `entity_ids`
can include an existing entity whose change was denied, so inspect each change's
`kind` before treating it as an applied write. A denied create has no entity to
link. These events are queryable audit evidence; they do not record the outcome
of a later reaction or external connector action.

For a bounded audit read, select the changes as well as the linked entities:

```sql
SELECT e.entity_ids, e.metadata, e.created_at
FROM events e
WHERE e.semantic_type = 'change_set' AND e.automation_id = $1
ORDER BY e.created_at DESC, e.id DESC
LIMIT 100
```

**Effects: `automation_reactions`.** Entity writes are not the whole story — a
run that called a connector, sent a notification, or saved knowledge records a
row per tool call (`reaction_type`, `tool_name`, `tool_args`, `tool_result`,
`entity_id`, `source_run_id`). `entity_id` is populated by the surfaces that
know their subject; `manage_operations`, `notify`, and the per-attempt
`script_execution` wrapper record the call without one.

Two things to know before relying on it:

- It is not in `QUERYABLE_SCHEMA`, so it cannot be selected as an Automation SQL
  source. Record the stage outcome in the subject's entity state or a declared
  output when another Automation needs to reconcile it.
- `manage_entity`, `save_memory`, and the script wrapper pass no `runId`, so
  they take the fire-and-forget insert with no dedupe predicate. A retried
  reaction task re-runs the script and can append another row for the same
  subject, and a failed insert is logged rather than retried, so a row can be
  missing too. Do not use this table as an exactly-once completion ledger. Where
  a `tool_result` is recorded, inspect it for deferral or failure.

**Attribution prefers the trusted session.** A reaction's session carries
`ctx.actingAutomationId` / `ctx.actingRunId`, stamped by the reaction executor.
A hosted Automation turn and a device-pinned Automation's local CLI call MCP
with a signed Automation-run worker token, whose conversation id names the run
it was minted for; that pair is trusted the same way. `save_content`,
`manage_entity`, and the ambient audit scope every tool and SDK call runs under
resolve credit through `resolveAutomationAttribution`, which prefers the session
pair over any declaration. Their writes therefore carry the run's causal
ancestry whether or not the agent declares `automation_source`. Without one, a
declared `automation_source` is accepted only when the Automation belongs to the
organization and owns the declared Automation run. Connector rules are
stricter: `manage_operations` execute treats the declared Automation as the
caller only while the calling session holds that run's unexpired window lease
from `claim_next_window`; otherwise the caller's own rules apply. Resolve attribution even
when no source argument was supplied: reactions normally declare nothing, so
gating on that argument omits their effect records and subject attribution.

**Long-running processes: reconcile durable state.** Model the subject as an
entity, record each stage's outcome and due time durably, and let a scheduled
Automation select due subjects that have not reached the next stage. Such a
source must include still-pending subjects from earlier windows, not just newly
arrived events. Keep the source bounded and make repeated external actions safe
under the connector/provider's actual idempotency semantics.

This composes with event-triggered stages without a suspended program. Timing
is limited by the schedule and execution capacity; admission policies, failures,
and auto-pause can delay progress. The arrival cursor preserves an uncompleted
input range, but does not guarantee an arbitrary backlog fits one run. Changed
definitions also require considering the durable state left by earlier stages.

## Implementation source map

The earlier model was hard to audit because no document connected these
surfaces and the word “event” referred to several distinct contracts. Use this
map when changing the system:

| Concern | Source of truth |
|---|---|
| Public trigger/output schemas | `packages/core/src/contracts/tools/manage-automations.ts` |
| CLI authoring and apply mapping | `packages/cli/src/config/define.ts`, `packages/cli/src/commands/_lib/apply/` |
| Trigger normalization/catalog validation | `packages/server/src/automations/triggers.ts` |
| Workspace matching and causal limits | `packages/server/src/automations/workspace-event*.ts` |
| Queue, dedupe, coalescing, cooldown | `packages/server/src/runs/queue-service.ts` |
| Atomic output-to-task handoff | `packages/server/src/tools/admin/manage_automations/complete-window.ts` |
| Exact governed input reads | `packages/server/src/tools/get_content/` |
| Automation notification routing | `packages/server/src/automations/delivery-target.ts`, `packages/server/src/notifications/service.ts` |
| Write attribution (stamped vs declared) | `packages/server/src/automations/automation-source.ts`, `packages/server/src/utils/acting-automation-context.ts` |
| Per-subject convergence | `packages/server/src/tools/admin/manage_automations/complete-window.ts` (`change_set`), `packages/server/src/utils/automation-reactions.ts` |
| Server/device dispatch | `packages/server/src/automations/automation.ts`, `packages/server/src/worker-api/poll.ts`, Owletto Mac `AutomationDispatcher.swift` |
| Web authoring and projection | Owletto `automation-trigger-editor.tsx`, `lib/automations/model.ts` |
| Generated public client | `packages/client/src/generated/` |

The main documentation gaps were the missing primitive matrix, no end-to-end
activation trace, overloaded `event` terminology, and generated/API/UI sources
that had to be inspected independently. This page and the project template are
intended to keep the next audit source-directed.
