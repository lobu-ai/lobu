# Connector authoring

When to write a connector, the three authoring surfaces, and the SDK contract.
The full SDK reference is `packages/connectors/src/README.md` in the repo
(`github.com/lobu-ai/lobu/blob/main/packages/connectors/src/README.md`); the
seed example is `examples/lobu-crm/npm-downloads.connector.ts`.

## When to write a connector

Search the catalog first: `client.catalog.listInstalled({ kinds: ["connectors"] })`,
then `client.catalog.listCatalog(...)` if it is not installed. If a matching
connector exists, connect to it. If none matches the data source, do **not**
conclude "no integration exists" — author a custom connector (in the project,
or over MCP, below).

## Authoring surfaces

1. **Project-local custom connectors** (`connectors/<name>.connector.ts`) —
   registered in `lobu.config.ts` with
   `connectorFromFile("./connectors/<name>.connector.ts")` and compiled by
   `lobu apply`. Model on `examples/lobu-crm/npm-downloads.connector.ts`.
2. **Bundled built-ins** (`packages/connectors/src/<name>.ts`) — compiled into
   the platform catalog and auto-installed per org on first use. Only for
   connectors shipped with the platform itself.
3. **Over MCP, no CLI** — an agent drives the whole loop through
   `manage_connections` tool actions (see below).

### The MCP loop

All of these are `manage_connections` actions available to agents:

1. **`validate_connector_source`** — compile-checks raw `source_code` (or a
   `source_url`) and returns diagnostics plus the extracted actions, scopes,
   and feed keys. Nothing is installed; this is the dry run.
2. **`install_connector`** — installs from exactly one of `connector_id`
   (reviewed catalog), `source_code`, `source_url`, `source_uri`, or
   `mcp_url` (proxy an external MCP server as a connector). Org-scoped;
   compiled code is stored in `connector_versions` with prior versions
   retained.
3. **`test`** — live probe of the connection's auth.
4. **Read/sync once** — a one-shot `read_feeds` source read (or a manual sync)
   to watch the first events land before trusting it.
5. **Iterate** — `get_connector_source` → `update_connector_source` (each
   update re-validates), with `rollback_connector_version` to revert.

Prefer validate → install → test → read over installing blind. Two gates are
deliberately human-only: changing connector approval policies and approving
connector runs. Approval policy belongs to the organization, not connector code
or connection configuration.

## The contract

A connector default-exports either a `defineConnector({ ... })` spec or a class
extending `ConnectorRuntime` from `@lobu/connector-sdk`. In the functional
form below, feed and action keys come from their record keys. In both forms,
each feed declares its own `sync` and/or `read` handler:

```ts
import { defineConnector } from "@lobu/connector-sdk";

export default defineConnector({
  key: "my_connector",
  name: "My Connector",
  version: "1.0.0",
  authSchema: { methods: [{ type: "none" }] },
  feeds: {
    items: {
      name: "Items",
      configSchema: {
        type: "object",
        required: ["scope"],
        properties: { scope: { type: "string" } },
        additionalProperties: false,
      },
      eventKinds: { item: { description: "An item from the service" } },
      sync: async (ctx) => {
        await ctx.commit([], { last_sync_at: new Date().toISOString() });
        return { status: "complete" };
      },
      read: async () => ({
        rows: [],
        hasMore: false,
      }),
    },
  },
  actions: {
    create_item: {
      name: "Create item",
      kind: "write",
      annotations: { openWorldHint: true },
      inputSchema: {
        type: "object",
        required: ["name"],
        properties: { name: { type: "string" } },
      },
      execute: async (ctx) => ({
        success: true,
        output: { name: ctx.input.name },
      }),
    },
  },
});
```

Optional top-level handlers (`authenticate`, `query`,
`reflectMetrics`, `registerWebhook`, `unregisterWebhook`) dispatch through the
corresponding `ConnectorRuntime` methods.

### Feed capabilities and storage

Handlers are the capability contract. A feed with `sync` publishes
`operations: ['sync']`; one with `read` publishes `['read']`; defining both
publishes `['sync', 'read']`. Connector authors do not declare a separate feed
mode. Only metadata-only device or MCP definitions declare `operations`
directly because their executable handlers live elsewhere.

- **`sync`** commits event envelopes and checkpoints through `ctx.commit`, then
  returns whether the source is caught up or has more work. The platform may
  persist those events for local search, entities, relationships, and Automations.
- **`read`** pushes filtering and pagination to the source and returns rows to
  the caller without persisting them.
- **Both** lets a connector maintain a small, searchable index while retaining
  an explicit path to source-owned detail. Gmail can sync a filtered set of
  threads yet search the wider mailbox on demand; SQL and warehouse connectors
  can materialize selected queries while pushing ad-hoc compute to the
  database.

`configSchema` governs the persisted feed instance across every handler.
Top-level `required` fields are enforced for read-only, sync-only, and hybrid
feeds alike. Model operation-specific optionality in the schema itself.

Agents read source-owned data explicitly:

```ts
const result = await client.feeds.readMany({
  reads: [{ feed_id: 123, query: "open", limit: 25 }],
  timeout_ms: 10_000,
});
```

`search_memory` remains local and reports visible, unqueried source feeds in its
coverage result. Each `readMany` entry is independently bounded by the per-feed
timeout, and one failure does not discard successful results from the others.

### Source subscriptions without a content mirror

A browser feed can combine `read` with `webhook: { mode: "trigger",
events: ["message.created"] }` and an optional `observe(ctx): Promise<void>`
setup hook. The hook attaches the connector-owned listener and replays missed
references after reconnects. It returns no data and adds no public feed operation.

The hook receives the last committed source cursor in `ctx.checkpoint` and
the browser dispatcher. Call `feed_listen` to obtain a scoped bridge/token,
then publish reference batches through the existing page transport:

```ts
{
  id: stableBatchId,
  events: [{
    id: stableSourceChangeId,
    event_type: "message.created", // also declared in automationEvents
    resource_type: "message",
    resource_ref: sourceMessageId,
    occurred_at: sourceTimestamp,
  }],
  checkpoint: { previous: lastCursor, next: nextCursor }, // replay batches only
  more: false,
}
```

Each batch contains at most 500 references and 128 KiB, including its checkpoint.
Split oversized source pages into ordered batches with stable IDs, and put the
page checkpoint on the final batch when earlier batches have immutable source
IDs and are durably retained in order. For mutable observations, every chunk
must carry its own predecessor/successor checkpoint and advance a durable
observation generation. Intermediate checkpoints retain accepted fingerprints
and the original source position; only the final chunk advances source position.
Never trim unfinished-pass mutable fingerprints before safe advancement. Preserve
which fingerprints were anchors before the pass: a newly accepted partial page
must not become an early-stop anchor on reconnect. Retain every fingerprint in
the final stopping page, including pages larger than the normal cache, so an
unchanged poll cannot manufacture new observations. If this exceeds transport
limits, fail before sending or advancing a checkpoint.
The browser sends
bounded batches through its normal worker poll; it accepts at most 64 listener
bindings and reports every accepted binding on each poll. The server queues
matching Automations using the existing delivery dedupe and batching, and
advances the cursor in the same transaction. Only its committed acknowledgment removes
the batch from the browser buffer. With explicit `capture:"references"`
consent, references and checkpoint progress commit atomically to append-only
Events before acknowledgment, even when an external client is offline. A stale
checkpoint branch may acknowledge already accepted identical observations as a
no-op; an unknown observation revokes the binding and rebinds from committed
progress. Transient transaction failures retain the batch for retry. Native immutable source change IDs must be identical across overlapping feeds.
When a provider supplies no immutable change revision, a connector may identify
accepted observer occurrences using a checkpoint-scoped epoch and monotonic
generation. Such IDs are replay-stable within that observer, including A-to-B-to-A
transitions, but do not promise cross-observer deduplication. Document that
limitation and use one observer per source scope. A resource reference always
identifies the underlying source resource separately. References contain no message bodies, media or attributes;
opaque cursors contain only bounded source positions. `more: true` asks for
another setup/replay pass when a bounded replay cannot finish.

With no authorized subscriber, the listener is revoked. Healthy bindings
deliver directly without running the connector again or scheduling imports.
An authorized headless Automation may read its subscribed private feed; this
does not grant it access to other private feeds. Browser reads retain the
Automation principal for connector policy and scrub temporary operation payloads.
Background observation requires reads on the source connector to run without a
hold (Auto or Log). A Check, Ask or Block result revokes the subscription; a
background listener cannot confirm or approve its own access.

Automations explicitly decide whether to save original content, persist a
derived result, or only act. Observation references and Automation run records
remain durable. A model-based Automation can also retain content in its normal
transcript; observation does not change that retention contract.

Realtime delivery requires the browser and source session to be available.
Connector authors must implement reconnect replay from source-owned cursors.
WhatsApp replays newly inserted messages still present in its local source
history; edits and deletions are not advertised as new-message events. Sources
without a listener, webhook or replayable change API cannot promise lossless
realtime subscriptions merely by implementing an on-demand `read` handler.

### What a feed sync must get right

- **`origin_id` stability.** Keep `origin_id` identical for the same source item
  across syncs. Ingestion may supersede the prior row and allocate a new
  `events.id`; cross-sync dedupe relies on `origin_id`, never the row id. Change
  it only when source identity genuinely changes.
- **Checkpointing.** Store events with `await ctx.commit(events, checkpoint)`,
  once per source page, with the checkpoint (timestamp-, id- or cursor-based)
  that resumes after that page. A large commit may travel in chunks, but its
  checkpoint moves only with the final chunk and only while the run still
  holds its lease. A failed commit can therefore leave replayable events
  behind, but a saved checkpoint never covers events that were not stored.
  The promise resolves only once every chunk and the checkpoint are stored and
  rejects (failing the run) otherwise, so await each call before fetching the
  next page; a run that stops anywhere resumes from the last checkpoint that
  resolved.
  Pass `null` to store events without moving the checkpoint. `sync` then
  returns `{ status: "complete" }` when the source is caught up, or
  `{ status: "more" }` when it stopped early at a committed boundary (a page or
  time budget) with work left, which starts the next run right away instead
  of waiting for the schedule. An event with
  no text and no title is stored like any other. The checkpoint is stored on the
  configured feed and is **not** invalidated by bumping the connector's
  `version` — updating connector source leaves feed state, checkpoints, and
  collected data untouched. To re-collect one feed from scratch, clear its
  cursor explicitly with `client.feeds.recollect({ feed_id })` (`manage_feeds`
  action `recollect_feed`); `source_ack` is kept and re-collected events dedupe
  on `origin_id`. If you change the event or checkpoint shape, handle
  old checkpoints in the connector itself: carry a schema/scope version inside
  the checkpoint and reset when it mismatches, the way the shipped Google
  connectors do (`google_calendar.ts`, `google_gmail.ts`).
- **Text of files.** `await ctx.extractText?.(bytes, { mimeType })` returns
  `{ text, truncated }` for a file of at most 10 MiB, with up to 256 KiB of text
  (`maxBytes` lowers it). It reads `application/pdf` today and rejects for any
  other type. It reads a text layer only: a scan returns an empty `text`. It
  also rejects for a file that is damaged, password-protected or too complex, so
  catch it and store the item without text. A read may take 20 seconds; keep a
  page small enough that all of its reads fit the 10-minute run limit. Older
  workers do not supply the method.
- **`eventKinds`.** Declare the event types the feed can emit. A feed's
  `eventKinds` are also the default Automation trigger catalog: each kind becomes
  a subscribable event type. The first successful non-dry sync establishes the
  feed's baseline without activation; later inserts activate subscribers.
  Set `eventKinds.<kind>.updatedEvent: true` to also offer `<kind>.updated` for
  supersedes with strictly newer `occurred_at` activity. Keep `occurred_at` on
  the source's activity time; unchanged rows, volatile-only updates and
  same-time reformats stay quiet. The original kind remains insert-only.
  Literal kinds across the connector's feeds win slug collisions; composite
  keys over 100 characters are omitted. The
  derived path fires feed kinds and their opted-in updated types only — for other
  explicit `automationEvents` keys, attach matching
  `automation_signals` to each emitted `EventEnvelope`, or those triggers never
  fire (the picker advertises them but ingestion never emits them).
- **Entity relationships.** Give the event kind's attribution rules stable
  `name` values, then reference those names from `relationships`:

  ```ts
  eventKinds: {
    invoice: {
      attributions: [
        {
          name: "invoice",
          role: "belongs_to",
          target: { entityType: "invoice", identities: [/* ... */] },
        },
        {
          name: "customer",
          role: "about",
          target: { entityType: "customer", identities: [/* ... */] },
        },
      ],
      relationships: [
        { type: "invoice_customer", from: "invoice", to: "customer" },
      ],
    },
  }
  ```

  Install preflight requires the relationship type to be active in the target
  organization and rejects authorization-bearing types. On ingestion, Lobu
  resolves the named attributions and reconciles the event's complete edge set
  atomically with its event row. Ownership follows `(connection_id, origin_id)`,
  so resync changes retract only that source item's claim; another source or a
  manual claim can retain the same graph fact. Deleting the connection retracts
  its remaining claims.
- **No real credentials in code.** Secrets flow through `ctx.credentials` /
  `ctx.config`; workers never receive durable stored credentials.
- **Sign-in failures carry a code.** When a sync stops because a person must
  sign in, throw an error whose own `code` says so:
  `Object.assign(new Error(reason), { code: 'AUTH_MISSING' })` when the source
  is signed out (a login wall, a failed session check), `'AUTH_INVALID'` when
  it rejects the credential or account it was given. Lobu stores the code with
  the feed's last error, and connection health sends the admins a "needs
  sign-in" notice only on these codes, never on the message. A failure a
  signed-in account can clear without signing in (a security check, a rate
  limit) throws without one and gets the ordinary "needs attention" notice.
- **Pass on the source's own error code.** When a source names its failures, put
  that name on the error:
  `Object.assign(new Error(reason), { status: 400, sourceCode: '307' })`. It must
  match `^[A-Z0-9_]{1,64}$` or it is dropped. Lobu uses it only to track unrelated
  failures of a live query as separate issues; it changes no retry and no answer
  to the caller. A PostgreSQL SQLSTATE in `code` already does this.

### Upgrade compatibility: fleet credential containment

The worker-dispatch change in [#4942](https://github.com/lobu-ai/lobu/pull/4942)
is a breaking compatibility change for connections that previously sent durable
credentials to shared fleet workers. Poll dispatch now fails the run before
sending an envelope containing resolved environment credentials, stored browser
or interactive session state, or previous authentication credentials. Scheduled
feed attempts use the existing failure accounting and can auto-pause after
repeated failures. Updating worker pods alone does not restore these connections.

Before upgrading, inventory fleet connections using those credential forms:

- For HTTP APIs, use an HTTP-bound auth profile with explicit allowed hosts and
  header bindings. Credentials stay on the gateway and are injected on authorized
  HTTP requests; the worker receives proxied access. Existing OAuth access-token
  dispatch remains supported; OAuth app client secrets stay on the gateway.
- For connectors that require raw credentials or local sessions, use an explicitly
  authorized owner device pinned to the connection in the same workspace. The
  existing device ownership, capability and egress checks still apply.
- Raw PostgreSQL DSNs cannot be converted into HTTP header bindings. Fleet
  dispatch with a durable DSN remains blocked until a compatible execution path
  is configured; do not work around the refusal by copying the DSN into code or
  public connection configuration.

Changing a connection's existing profile binding may require an owner to create
and securely populate a new profile. There is no automatic stored-secret migration
in this release. After reconfiguration, verify a connector operation and a
scheduled sync, then explicitly resume any paused feeds. This guard covers worker
poll dispatch; it does not claim to cover gateway inline SQL, reads or actions.

### Actions (write-back)

Declare `actions` with an `inputSchema`, a `kind` (`read` or `write`), and
annotations (`destructiveHint`, `openWorldHint`, `idempotentHint`); handle them in
`execute(ctx)`. Omit it entirely if the connector has no actions.

Action implementations can delegate to a native device connection with
`ctx.operations.execute({ connection_id, operation_key, input, idempotency_key })`.
Store the selected connection in the connector's config; discover its operation
key through `operations.listAvailable` during setup. The connector itself stays
in the server isolate: do not pin it to the device or import `child_process`.
The existing device connection owns process execution and routing.

The host reconstructs the original requester and applies the target connection's
visibility and connector policy. This does not inherit the parent action's
approval. The result is the normal operation receipt: check `status` and surface
a held receipt (`pending_approval` with its `approval_url`, or `pending_check`)
rather than reporting the effect as completed. A `failed` receipt carries the
child run's recorded `error_code` when it recorded one; pass it on instead of
re-deriving it from the output. `background: true` returns a durable `run_id`; use the public
`operations.getRun` and `operations.cancel` methods to inspect or stop it.

The required idempotency key is scoped to the parent run. Reusing it with the
same input returns the same child run; changed input is rejected. A new parent
run is a new execution, so inspect an uncertain earlier result before resubmitting
an interactive prompt. Foreground calls follow parent cancellation; background
runs and approval receipts have their own durable lifecycle.

This bridge supports action implementations and pinned native device manifests.
Browser operations continue through `ctx.browser`, which additionally enforces
declared origins, account binding and interactive page activation.

The organization chooses what happens through its connector policies. Each rule
picks one of five modes (`effect` in the API):

- Auto (`auto`) runs the action.
- Log only (`log`) runs it like Auto and records the deciding rule on the run's
  card in Activity.
- Check (`check`) holds it at `pending_check` with the rule's `note` and an
  `expires_at` ten minutes out. Only the caller that started the run can release
  it, with `operations.confirm({ run_id, statement })` and a 1–280 character
  sentence saying why the action meets the note, or withdraw it with
  `operations.cancel`. Confirming re-checks policy: a rule that now blocks
  refuses the run, and one that now asks first withdraws it. An unconfirmed hold
  times out, and a late confirm returns `check_expired`. Callers that cannot
  confirm (Automation scripts, delegated steps, chat sends during an Automation
  turn) get Ask first instead. A person never sees a Check.
- Ask first (`approval`) holds it at `pending_approval` for a person.
- Block (`deny`) refuses it.

Unmatched actions run automatically (Auto). To hold or block an action, add a
rule. Rules apply to agents, connected apps and Automations, never to a person
acting in the web app. Usage limits, below, are the exception: they count a
person's calls too. Declaring an action as destructive does not hold it: holds
come only from policy. OpenAPI-imported POST operations remain writes, even for
side-effect-free APIs such as classification.

Manage organization connector rules as a collection at
`/api/<workspace>/write-permissions/connector-actions`. Add
`?principal_kind=app` or `?principal_kind=automation`, optionally with
`&principal_id=<app key or automation:<id>>`, to manage the rules for connected
apps or Automations instead. `GET` returns only saved rules and an opaque `revision`; `PUT` accepts `{ revision, rules }`
and replaces that collection atomically. A stale revision returns HTTP 409.
Unchanged saved rules can be retained or removed after their targets disappear;
new rules and changed decisions require valid targets.
The generic single-rule write endpoint rejects organization connector rules.
Agent restrictions and other policy classes retain their existing APIs and are
preserved by collection replacements. An empty `rules` array removes
organization connector rules, so every action runs Auto.

Each rule has an `effect`, an optional `kind` and `note`, and optional scope:
`connector_key` or `connection_id`, plus `operation_category` or `operation_key`
(`connector::action`). Omitted scope fields match all targets/actions. Categories
are `read`, `write`, `destructive`, `non_destructive`, and `unknown`. Array order
does not change precedence; duplicate scopes are rejected.

A rule without `kind` is a grant with effect `auto`, `approval`, or `deny`. The
narrowest matching grant wins, so a narrower `auto` grant can carve an exception
out of a broader `approval`. A rule with `kind: "guardrail"` has effect `log`,
`check`, `approval`, or `deny` and only tightens: the strictest matching
guardrail applies on top of the grants. A `note` of up to 280 characters is
returned to the caller when the rule holds or blocks an action.

A guardrail can also carry an `audience`, `workspace` or `external`. It then
applies only where the write lands at least that wide (private < workspace <
external), for example "Ask before agents post where the whole workspace can
see". `audience` is part of the rule's scope, so it sits beside a plain rule at
the same scope; on a grant it returns HTTP 400. Audience comes from the
connector: an action marks the input that names where it writes with
`"x-lobu-destination": true` in its `inputSchema`, and a
`DestinationAudienceSource` from `@lobu/connector-sdk` classifies that value as
`private`, `workspace`, `external`, or `unknown`. The server asks only when an
audience rule could change the decision, with a 3-second limit. An error, a
timeout, or `unknown` counts as `external`, so the rule applies. An action
without a marked input, or a connector without a source, never matches an
audience rule. Sources are registered in the server next to the connector's
other modules; Slack's `send_message` is the one shipped today.

Any rule can also carry `when`, a list of 1-8 conditions on the action's input
that must all hold for the rule to apply; otherwise it is ignored as if its
scope did not match. A field condition is `{ field, op, value }`, where `field`
is a JSON pointer such as `/to` and `op` is `eq`, `neq`, `in`, `not_in`,
`contains`, `has_word`, `ends_with`, `not_ends_with`, or `exists` (no `value`).
A missing field makes `exists` false and every other op false. `has_word` takes
a list of words and holds when the text contains any of them as a whole word,
ignoring capitals: `pay` matches "Pay now" but not "Payment history". On a present field, `neq`,
`not_in`, and `not_ends_with` are exactly the negation of `eq`, `in`, and
`ends_with`. On a list, `ends_with` holds only if the list is non-empty and every
element is a string ending with the value, so `not_ends_with` holds if any
element lacks it. String ops compare the raw value and never split a
comma-joined string. Scope by recipient with the destination `audience` above
(`external`), not with string field ops: a connector without a
`DestinationAudienceSource` (only Slack has one today) never matches an audience
rule, so its sends get only the plain rules at that scope. A scan condition is
`{ scan: "secrets" | "pii", field }` and runs the same detectors as the
built-in secret and PII scans. `when` is part of the rule's scope, so a rule
sits beside the same rule with a different or no `when`; a malformed condition
returns HTTP 400 naming the field, for example `rules[0].when[1].op`. Discovery
and inspection have no input, so they report the strict side: a conditional
hold or block counts, a conditional `auto` does not, and a conditional Always
allow never lifts Ask there. Approvers see the condition on the approval card
and in Activity; the caller gets only the rule's `note`. Only this collection
accepts `when`.

On an action that names a page element by reference, such as Chrome's
`click_ref`, a field, scan or classifier condition can also read
`/$target/label`, `/$target/role` and `/$target/url`. Lobu looks these up in the
page snapshot the reference came from, never in what the caller sent: an input
that contains `$target` is refused. The label is the element's name with hidden
characters removed. An element without a label, a label that was cut short or a
snapshot Lobu no longer finds counts as unknown: a rule that asks or blocks
applies, and a rule that allows does not. On an action without a page element
these fields are missing. A page chooses its own labels, so such a rule guards
against pressing the wrong button on an honest page, not against a hostile one:

```json
{
  "connector_key": "chrome",
  "operation_key": "chrome::click_ref",
  "effect": "approval",
  "kind": "guardrail",
  "when": [{ "field": "/$target/label", "op": "has_word", "value": ["pay", "send", "delete"] }]
}
```

A connector supplies the element through `ReviewTargetSource`, registered in
`packages/server/src/operations/review-target.ts`.

A classifier condition is `{ classify, field, is, model? }`: it runs the
workspace classifier named by `classify` on the text at `field` and holds when
the predicted label is one of `is`. A rule takes at most two classifier
conditions. An omitted `model` is filled in with the workspace default when the
rule is saved, and saving checks the classifier and its labels. All classifier
conditions on one action share a 3-second budget; a timeout, an error or an
abstention counts as unknown. On a connector rule, unknown never lets an
action through: it can't satisfy an `auto` rule, and a guardrail still
applies. On the message, reply and tool-call hooks, unknown applies the rule.
Discovery never calls the model.

App and Automation collections hold guardrails. Their one grant is Always allow:
an `auto` rule with a `principal_id`, one `connection_id` and one
`operation_key`. It lifts Ask for that caller, including workspace Ask rules,
and never lifts Block, Check, Log or an allowed-actions list. An agent's Always
allow also lifts Ask for the Automations it owns, except an Ask rule set for that
Automation. A `local:`
app key cannot be allowed; add a workspace rule instead.

An agent or a personal access token can also carry an allowed-actions list,
shown on the Policies page as "Only these". It limits which writes that caller
may make: every write must be on the list, and reads are unaffected. Manage it
at `/api/<workspace>/write-permissions/allowlists/<agent|pat>/<id>` (a token by
its numeric ID) with `GET`, `PUT { revision, entries }` and
`DELETE { revision }`; a stale revision returns HTTP 409. Only an owner/admin web
session can manage it. A list holds up to 100 entries, each
`{ action: "connector.execute", connection_id, operation_key, effect }` with
`effect` `auto`, `log`, `check` or `approval`, or
`{ action: "entity.update", entity_id }`. When several lists bind one call (an
Automation's owning agent and a token, say), a write missing from any of them
is refused and the strictest listed effect applies.

Execute results carry `policy: { reason, rules, principal }`. `principal` names
who the decision was made for (`kind`, `id`, `label`). `reason: "allowlist"`
means the caller's allowed-actions list, not a workspace rule, decided it.

Collection access requires a human owner/admin web session or an organization-
bound PAT with the explicit `policies:write` scope. Only an owner/admin web
session can mint that scope through the existing token-creation API. Ordinary
OAuth/MCP admin tokens cannot grant it, and worker/agent identities cannot use
it. Policy tokens do not approve pending operation runs. Mint one in the web
app under Settings → API tokens: `<web-url>/<workspace>/settings/tokens?create=policies`
opens the form with the scopes `lobu apply` needs, and shows the token once.
From that session you can also call `POST /api/<workspace>/tokens` with
`{ "name": "lobu apply", "scope": "mcp:read mcp:write mcp:admin policies:write" }`.
Then sign the CLI in with `lobu login --token <pat>`.

`lobu.config.ts` can declare these rules, message rules, schema rules, usage
limits and custom policy files under `policies`, each with a `key`. `lobu apply`
writes each one into its collection with the key as `config_key`, using a
`policies:write` token. A rule's `mode` uses the Policies page's names
(`auto`, `ask`, `check`, `log`, `block`; `auto` is the `auto` effect) and its
`when` the conditions described above. A project with an `id` stores the key as
`<id>/<key>` (the server accepts at most one `/`, each part in its own grammar,
128 characters in all) and reads, diffs and prunes only keys under its prefix.
With `prune: true` apply deletes the keyed rules it owns that the config no
longer declares: a project with an `id` only its own prefixed keys, one without
an `id` only unprefixed keys, never another project's. Only such a token can add, change or
remove a keyed rule; a web session must send it back unchanged or gets HTTP 409
`managed_in_code`, and the Policies page shows it read-only. Rules without a key
are never touched. A keyed rule may not decide what an unkeyed rule on the same
scope decides (HTTP 409 `policy_scope_conflict`, naming the page's rule by its
title); a keyed schema rule owns only its action, so the page's schema rule
keeps every action it leaves at Auto. `lobu apply` checks this before it writes
any entry. A usage-limit target can name a connection by slug
(`{ operation, connection }`); apply resolves it to the connection's id and
stops before writing anything when the slug is unknown.

The collection defaults to `hook=operation`. Add `hook=message_in`,
`hook=reply_out`, or `hook=tool_call` to manage one agent loop hook. Each
hook and principal scope has its own `{ revision, rules }` collection. For a
loop hook, `principal_kind=agent` selects all agents and
`principal_id=<agent-id>` selects one agent in the workspace. Agent
collections require an owner/admin web session. On the default
`hook=operation`, `principal_kind=agent` without a `principal_id` holds
guardrails for every agent (and the Automations they own); every rule in it must
carry a `config_key`, so it is written by `lobu apply` (`appliesTo: "agents"`).

Loop rules use `effect: "log"` or `effect: "deny"` and may carry `note`
and `when`. The rule's `hook`, when supplied, must match the collection.
Message and reply conditions can inspect `/text`. Tool-call conditions can
inspect `/arguments`, and only tool-call rules accept `tools`, an optional
list of 1–50 exact names or namespace wildcards such as `github__*`. An
omitted `tools` list matches every tool. Invalid selections or rules return
HTTP 400, and unauthorized requests return HTTP 403.

#### Usage limits

A usage limit counts calls to one or more actions over a period and decides
what happens past its maximum. It counts calls made through Lobu, including a
person's; browser steps a connector takes on its own count against the
connector's action, not separately. Manage the workspace's limits as one
collection at `/api/<workspace>/write-permissions/connector-actions?hook=operation_quota`,
with the same access as the rule collection. `GET` returns
`{ rules, revision, usage }`, where `usage` holds the current counts of shared
limits by `budget_id`. If stored limits cannot be read, the response also
includes `invalid: [{ budget_id, error }]`.

`PUT { revision, rules }` replaces the readable limits (at most 64 in `rules`),
removing omitted readable limits. Unreadable limits survive replacement and
continue blocking matching calls. To remove them, include the optional
`delete_invalid` array in the PUT body with their `budget_id` values from
`invalid`. It accepts at most 64 IDs, each naming a currently unreadable limit
once; duplicate IDs, unknown IDs and IDs of readable limits return HTTP 400.
A stale revision returns HTTP 409. Each readable limit has:

- `targets`: 1–50 `{ operation_key: "connector::action", connection_id? }`;
  without `connection_id` a target matches every connection of the connector.
- `max_calls`: a whole number from 1 to 10,000.
- `per`: `pooled` (default) counts all targets together; `connection` keeps a
  separate count for each connection; `person` keeps a separate count for each
  verified person. It can't change on a saved limit.
- `count_by` (optional): `{ field: "/customer_id" }`, a JSON pointer into the
  call's input. Each different value there is counted once per window: a value
  already seen costs nothing, even when the limit is full, and a new one costs
  one call. A call whose value is missing or `null` is not counted.
- `window`: `{ kind: "calendar", unit: "day" | "week" | "month", timezone }`
  with an IANA timezone (weeks start on Monday),
  `{ kind: "fixed", seconds }` from 60 to 31,536,000, or
  `{ kind: "gap", seconds }` from 1 to 86,400 for a minimum gap between calls.
  A gap needs `max_calls: 1` and can't be combined with `count_by`: each call
  that runs (admitted, or over a `log` limit) starts a new gap, and a call
  inside it waits until the gap ends.
- `on_exceed`: `deny` (default) blocks extra calls; `log` lets them run and
  counts them as over the limit.
- `keep_call_history`: when true (default false), each governed call is kept
  for 30 days. Read it with
  `GET .../connector-actions/<budget_id>/calls?limit=&cursor=`, which returns
  `{ calls: [{ run_id, outcome, decided_at }], next_cursor }` for runs the
  reader can see; `outcome` is `admitted`, `over` or `refused`.

The person a call counts against is decided when the call is made and kept on
its run: the sender of a Lobu-managed chat turn when they are a linked member
of the workspace, the member who created an Automation for that Automation's
calls, and otherwise the authenticated person (web session, OAuth token or
personal access token). A call with no verified person, such as one from an
unlinked chat sender, is refused by a `deny` limit kept per person and counted
as over a `log` one; with `keep_call_history`, either outcome is kept in the
call history. `usage` in `GET` never includes per-person totals.

More than four limits on one action and connection are rejected. A call is
counted once, when its run is claimed for dispatch after policy admits it, so
an approved run counts when it runs. Dry runs and browser steps inside an
admitted action are not counted. A new `max_calls` applies at once; a new
window applies from the next period, after the current one resets.

A blocked call returns
`{ status: "cancelled", error, error_code: "RATE_LIMITED", reason: "quota_exhausted", retry_at }`,
where `retry_at` is when the blocking limit resets (for a gap, when the gap
ends) and `error` says the same in
words. Branch on `error_code` and `reason`, not on the text. The run stays cancelled:
retrying with the same `idempotency_key` returns it again, so retry after
`retry_at` with a new key. Discovery shows limits before a call: each
`operations.listAvailable` execution target carries `limits`, one entry per
matching limit, `{ on_exceed: "log" }` or
`{ on_exceed: "deny", exhausted, reset_at }`. A person signed in to the web app
instead gets the full entry (`budget_id`, `per`, `window`, `max_calls`,
`on_exceed`, `count_by`, `used`, `remaining`, `reset_at`) for a per-connection
limit on a connection they created, and every caller gets it for a limit kept
per person, with their own counts. An idle gap reports `remaining: 1` and a
`reset_at` of now.

#### Code conditions

A connector permission rule (`hook=operation`) may carry one code condition in
its `when`: `{ code }`, the source of a policy file whose default export gets
the call's facts flat (the fields of `call` described under custom policy
files: `{ input, conversation, operation, caller, … }`), plus `target`, the page
element the call acts on as `{ label, role, url }` or `null`, and returns `true` or
`false`. A custom policy file gets `{ call, config }` instead and returns a
limit or `null`.
It is compiled on `PUT` (HTTP 400 with the compiler's reason; message, reply and
tool-call rules refuse it) and combines with the rule's other conditions. This
Block rule, the "After an action, block actions in the same conversation"
starter, stops a send once the conversation has seen a lookup:

```ts
export default ({ conversation }) => !!conversation &&
  (conversation.truncated || conversation.operations.includes("crm::lookup"));
```

The file runs like a custom policy file (V8 isolate, no SDK, 50 ms): at
admission and, when its stored result no longer matches the call's facts
(including the conversation's operations), again before the claim. A throw, a
timeout or any return other than `true` or `false` leaves the condition
unknown, so a restricting rule applies, and the refusal names the error; discovery
has no call, so the same holds there. Agents see the rule's note, never its source.

#### Custom policy files

A rule in the same collection with `policy: "custom"` is a custom policy file:
`{ policy: "custom", targets, source, config, on_exceed, budget_id? }`. Instead
of `max_calls`, `per` and `window`, its file decides, call by call, which
counter the call charges:

```ts
export const description = "Count only bulk exports";
export const configSchema = { type: "object", required: ["max"],
  properties: { max: { type: "integer", minimum: 1, maximum: 10000 } } };
export default ({ call, config }) => call.input.mode === "bulk"
  ? { key: "bulk", max: config.max, window: { calendar: "day", timezone: "UTC" } }
  : null;
```

`call` is `{ connector, operation, connection_id, input, caller: { kind, id },
person, conversation, now }`, all read from the stored run; `now` is an ISO
string and `person` is the verified person's user id, or `null` when the call
has none. `conversation` is `{ id, operations, truncated }` for a call made
inside a Lobu-managed agent turn on any platform (web included), identified
from the verified turn, and `null` for MCP clients, people and Automation runs.
`operations` lists the `connector::operation` keys admitted in that
conversation so far; a conversation keeps at most 128 and is then
`truncated: true`, which a policy should treat as having seen every operation.
An operation joins its conversation at its claim, before its output exists, so
any later call that could carry that output sees it.
The file returns at most one `{ key, max, window, once? }` (a `key` of 1–128
characters and `max` as for a usage limit) or `null` to leave the call
uncounted. Its `window` has the same shape as a usage limit's in
`lobu.config.ts`: `{ calendar: "day" | "week" | "month", timezone? }` (an IANA
timezone, default UTC) or `{ seconds }` for a fixed window of 60 to 31,536,000
seconds. A file cannot return a minimum gap. Any other window, including the
collection's stored `{ kind: "calendar", unit, timezone }` and
`{ kind: "fixed", seconds }`, is the file's error, and its message names the
shape to return. Each `key` is its own counter within the
entry. With `once`, the counter counts each different `once` value once per
window, like `count_by`; `once: null` leaves the call uncounted. `source` is at most 16 KB and is compiled on `PUT`:
a compiler error, a file without a default export, or a `config` that fails the
file's exported `configSchema` returns HTTP 400 with the reason. A
`configSchema` may only use `type`, `properties`, `required`,
`additionalProperties` (true or false), `items`, `enum`, `const`, the numeric
and length bounds (`minimum`, `maximum`, `exclusiveMinimum`,
`exclusiveMaximum`, `multipleOf`, `minLength`, `maxLength`, `minItems`,
`maxItems`), `title`, `description` and `default`, nested at most 8 levels;
any other keyword (`pattern`, `format`, `$ref`, `if`, `$async`, …) returns 400.
A stored entry whose file no longer loads, or whose schema or config is no
longer accepted, refuses matching calls even under `log`. `GET` returns
`source` to workspace admins and the files' exported descriptions in
`descriptions`, by `budget_id`.

The file runs in Lobu's V8 isolate with no SDK, so it cannot keep state, call
APIs or reach another entry's counter, and it has 50 ms to finish. Lobu runs
it before the call is claimed, outside the counter locks, and stores the result
with a hash of the file, its config and the call's facts; the claim only checks
that the stored result is still current. A file that throws, times out or
returns something else refuses the call under `deny`, with the entry and the
file's error in the message and the receipt, and is only recorded under `log`.

Discovery shows a custom entry as `{ on_exceed, conditional: true }`, never its
source. For a limit kept per person, `/explain` answers for the Automation's creator
(with `automation_id`) or the admin asking; when there is no such person it
returns the limit's settings with `no_person: true` and no counts.
`GET /api/<workspace>/write-permissions/explain` accepts an optional
`input` (a JSON object, at most 16 KB) and returns each custom entry's
`result` (or `error`) for that sample input, with the chosen counter's usage,
without charging anything.

For binary inputs, use `fileInputSchema` from `@lobu/connector-sdk` on the
file-valued field, for example `image: fileInputSchema({ maxBytes: 5 * 1024 *
1024, contentTypes: ["image/png", "image/jpeg"] })`. Callers pass a reusable
`{ $file: "lobu://file/<id>", ... }` reference; `execute(ctx)` receives
`{ base64, filename, content_type }` at that field. Existing inline base64 inputs
also work and obey the declared size and media-type limits.

Clients can upload repeated multipart `files` fields to
`POST /api/<workspace>/files` using their normal authenticated API session and
write scope. The response contains a `files` array of references. ChatGPT can
instead attach files directly to `run_sdk`; select `file_workspace` on an
account-scoped connection, then use `ctx.files` in the script. Upload references
are also returned when the script fails, so retry with those references.

Ingestion uses the shared artifact store and accepts up to 10 files, 50 MiB per
file and 100 MiB per batch. Connector execution accepts at most 12 MiB of file
data per operation, or the connector's smaller declared limit. References are
bound to the uploading user, workspace, and any agent or Automation identity.
Within the same identity, human sessions and ordinary OAuth callers share a
file binding; device-worker grants use a separate binding.
The existing operation queue records file authorization before approval and
resolves the same stored bytes at execution; missing or substituted files fail
before connector dispatch.

### Auth methods

`none`, `env_keys` (scope `connection` or `organization`), `oauth` (built-in or
custom provider with `clientIdKey`/`clientSecretKey`), and `browser` for custom
cookie-backed sessions. An OAuth client comes from the workspace's OAuth app
profile; server env vars back it only for a bundled catalog connector whose
env-var names and endpoints match the catalog. A signed-in browser account uses `{ type: "browser", mode: "live" }`;
its session stays in the selected Chrome profile. Full schemas are in the SDK reference.

### Browser resources

Declare `browser` independently of `runtime` and `requiredCapability`: the connector
still runs on the server worker, with a scoped handle to its selected Chrome profile.

```ts
browser: {
  origins: ["https://service.example"],
  authMethods: ["browser"],
  accountProbe: {
    url: "https://service.example/account",
    expression: "(() => { const id = document.querySelector('[data-self-id]')?.getAttribute('data-self-id'); return id ? { accountId: id } : null; })()",
  },
},
authSchema: { methods: [{ type: "browser", mode: "live" }] },
```

Use `requireBrowser(ctx)` in actions, syncs and source reads. The host checks the
saved browser binding and declared exact HTTPS origins; a caller cannot widen them.
Browser-facing setup clients can import the same pure requirement resolver from
`@lobu/connector-sdk/browser-requirement` without loading the SDK's server runtime.
For OAuth/browser alternatives, `authMethods: ["browser"]` gives the OAuth account
no browser access. Public scrapers can use `none` and omit `accountProbe`; their
verification establishes browser availability, not a signed-in account.

`connections.create` / `connections.connect` require a selected paired Chrome
(`device_worker_id`) and return the existing `setup_required` continuation until
verification completes. Live account profiles are created by that setup flow,
not by supplying account identity in `auth_data`. Selecting a device without an
auth profile chooses live-browser auth when the connector offers it; select an
OAuth account profile explicitly to retain OAuth with a device pin. A browser
availability check cannot complete a separate pending OAuth grant.
The connector-owned probe returns
only the current account identity; it must not read messages, contacts or history.
`verify_browser` is a reserved, policy-governed read operation used by setup and
`connections.test`.

A site that keeps only one tab live per browser profile (WhatsApp Web) can also
declare `readinessProbe: { expression }`: a read-only page expression returning
`{ ready, state, reason? }`. The host then chooses the source tab for
`verify_browser` and every operation: the extension's warm tab if it is ready,
else the most recently used ready tab it may drive (the user's own tabs only with
"Manage open tabs"), skipping tabs signed into another account. It polls readiness
to a deadline and pins the choice on the run; the connector's persistent
`navigate` on its origin answers with that tab, and other tabs on the source are
refused for the rest of the run. `verify_browser` reports
`{ browser_ready, account_verified, source: { ready, state, reason?, tab_id, matching_tabs } }`
and does not activate the connection while the tab is not ready. Several open tabs
with none ready fail with the `browser_source_duplicate_tabs` reason. A changed account fails closed and requires restoring the original
login. Checks do not grant approval for subsequent reads or writes. Verification
does not resume paused feeds or enable stored imports; it only restores account
readiness. Revoke the live profile to stop access, and use a separate connection
for a different account so existing history keeps its original source identity.
Both live-browser and captured-cookie connections default to private visibility;
attaching either kind to an existing connection also makes it private.

Existing browser connectors must add the declaration and publish a new version.
Connections without a selected Chrome must complete setup; the server never chooses
another online browser as a fallback. Installing the declaration moves unbound
legacy connections to pending setup without changing their feed choices. Custom
connector versions must be republished by their owner; the server does not infer
origins or overwrite custom source. Browser grants come from the active connector
version: runs or feeds pinned to an older version fail closed after an upgrade and
must use the active version before retrying. Exact-origin grants require Chrome
extension 0.9.2 or newer; older extensions receive an update-required setup error.

#### Refusals and unrecognized pages

An action that stops on purpose returns `{ success: false, error, output: { code } }`
instead of throwing. The run fails with `error` as its message, and `output`
reaches the caller and the stored run, so agents branch on `code` rather than
parsing the message. Name the business cases (`not_connectable`,
`invitation_limit_reached`) after what the site said.

When the refusal's structure names why it failed, also return `error_code`, a
code from the platform's `ToolErrorCode` catalog: `ACTION_FAILED` when the
target ran the action and refused it (a non-zero exit, a delivery the upstream
marked failed), `PRECONDITION_FAILED` when setup the action needs is missing,
`UPSTREAM_TIMEOUT` when the upstream ran out of time. The run records it, so
the failure is reported as the caller's or the upstream's rather than as a Lobu
defect. Omit it when the structure names no cause; never derive it from the
message. A value outside the catalog is dropped and the failure stays
unclassified.

When a browser action cannot find or tell apart the controls it needs before it
has clicked anything, return `code: "page_unrecognized"` and describe what the
page showed by its control labels. Never guess a business reason from a missing
control. For a connector that declares `browser`, that code lets the caller's
`next_action` offer to finish the same action once through the workspace's
Chrome connection and report the page. Keep it for failures before any click:
a failure after acting (a dialog that did not close, a state that did not
change) may have changed the site, so throw.

A local install cannot finish an `oauth` connect flow itself — the connector
callback `<base>/connect/oauth/callback` is not a registered redirect for any
localhost port. Use managed auth (`connect_managed` + `config.managedBy`); see
`docs/managed-auth.md`.

### Dependencies and environment

- npm deps go in the project/package `package.json` and are bundled by esbuild;
  native deps go in `runtime.nix.packages` as nixpkgs refs.
- Connector code runs in a V8 isolate and sees only the explicit `job.env`
  values, without an ambient host environment or filesystem. Persist sync
  state in `checkpoint`.
- Browser scraping: use `extensionDomScrape` / `extensionNetworkSync` through
  the paired extension for page and network operations.

## Full reference

- `packages/connectors/src/README.md` — the complete SDK guide: definition,
  auth, feeds, sync, actions, scoring, worker sandbox.
- `packages/connector-sdk/` — the published contract (`ConnectorRuntime`,
  `defineConnector`, source primitives, browser layer).
- Seeds: `examples/lobu-crm/npm-downloads.connector.ts` (minimal, no auth),
  `examples/brand-intelligence/*.connector.ts` (richer: auth, actions, per-feed
  `eventKinds`).

### Windowed source reads

Feeds that can apply fixed source-time bounds declare `readWindowAxis` alongside
`read`. An Automation `@feed` source then uses the existing live reader without
persisting rows. `FeedReadContext.window` carries `{ start, end }`, a half-open
range fixed for the run. Compose it with configured filters on every page; do
not substitute a moving lookback or guess a timestamp column. Return
`window: { ...ctx.window, axis: 'updated_at' }` using the declared timestamp,
`hasMore`, and the native `nextCursor` when more pages remain. Empty pages may
still have a cursor. Propagate missing metadata, provider failures and capacity
limits; they must never certify an exhausted window. A reader that cannot honor
these bounds must reject the request. Time-based reads cover the declared source
timestamp, not all possible edits, deletions or late imports.

### Record activity and relationships from read feeds

Records of a source-backed entity type (`backing.sql`) are never stored, so
their Activity and Relationships are read live. A read feed takes part by
declaring `matchPaths`, the event paths it can filter by exact value. Lobu then
reads every such feed whose `eventKinds` attribute to the record's type, passing
`FeedReadContext.match = { path, values }` on the attribution's identity
`eventPath`. Return EventEnvelope-shaped rows (`origin_id`, `origin_type`,
`title`, `occurred_at`, `source_url`, `metadata`), newest first, paged only by
`nextCursor`: a matched page without one is the last. For merged record
Activity, also return `rowCursors`, one opaque token after each row in `rows`.
The token must seek past a stable ordering key even if that row is deleted
(e.g. a SQL keyset over timestamp and unique id); Lobu uses it when a merged
page consumes only part of this feed's page. Keep ordering keys immutable
throughout a traversal. This does not promise a snapshot of a changing source.
Page-token-only providers can keep ordinary feed reads; they must not invent
row checkpoints from offsets. Record Activity reports their missing capability
instead of silently repeating or skipping events. Relationships come from the
event kind's `relationships`: the other attribution's identity is the peer's
key and its `titlePath` the peer's name. A path not in `matchPaths` is
rejected, never filtered after the read.

When a source deliberately withholds a record (for example, a person whose
communications are private), throw `SourceWithheldError` from
`@lobu/connector-sdk` with the human reason as its message. Lobu keys on the
error's own `code === 'withheld'`, so a connector on an older SDK can throw
`Object.assign(new Error(reason), { code: 'withheld' })`. The record shows the
reason as private instead of a failed source, and the read is never retried.
Any other rejection is a read failure: it is reported and retried on request.
