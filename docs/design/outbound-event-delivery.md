# Signed outbound event delivery

Status: decided on 2026-12-14. On 2026-12-15 Q1 named a receiver (Zapier REST hooks) and Q5 became "approve and build now", so phase 1 (option A) is being built. Per R1, the connection keeps its URL as a secret:// env credential beside `signing_secret`, not as a plain option, and a 410 ends the delivery as revoked.

Code facts checked on 2026-12-14 against `origin/main` at [`8a0bc81599254d8ebd70dc7f63728a518360eed1`](https://github.com/lobu-ai/lobu/tree/8a0bc81599254d8ebd70dc7f63728a518360eed1). The OpenAI MCP Events guide was read raw on the same day. Revalidate this baseline before implementation.

## Decision

Lobu builds nothing for outbound delivery yet. Nobody has named an external receiver, and a sender with no receiver is a retry state machine nobody uses.

When a receiver appears, build one gateway sender that signs outbound requests with Standard Webhooks and retries them for about an hour. Ship it first as a built-in `outbound-webhook` connector that Automations call, then reuse it for ChatGPT MCP Events ([chatgpt-mcp-events.md](chatgpt-mcp-events.md)). If the first receiver is ChatGPT, build MCP Events first on a sender that the connector can reuse.

Agents inside a workspace already wake each other through Automations, and that stays as it is.

| # | Question | Answer | Other options |
| --- | --- | --- | --- |
| Q1 | Who is the first real receiver? | A plain HTTPS URL: Zapier REST hooks (2026-12-15) | Nobody yet; ChatGPT Work chats |
| Q2 | What should the request body carry? | A pointer | A pointer, with content as an opt-in per connection; Full content by default |
| Q3 | Is live delivery with about an hour of retries enough? | Live plus retries | Also replay or backfill |
| Q4 | Who generates the signing secret for a plain URL? | Lobu generates it | The user pastes one; Either |
| Q5 | Do you approve the contract in Appendix B? | Approve the shape, build when a receiver exists | Approve and build now; Do not approve |

Reopen this document when a receiver is named, and answer Q1 again. A plain URL leads to option A; ChatGPT leads to option B first.

## Background

The question came in two forms: can agents talk to each other, and doesn't Lobu already have outbound webhooks? Four kinds of receiver need to learn that something happened in a workspace. Lobu serves two of them.

| Receiver | How it learns about events today | State |
| --- | --- | --- |
| Agents in one workspace | Link a task to an agent entity, and an Automation on relationship.linked runs that agent. A Codex to Claude Code to Codex send-back loop has run live on a production workspace. | Works |
| CLI agents on a paired device | A device-pinned Automation starts a Codex or Claude Code turn on that device. | Works |
| Any HTTPS URL | An OpenAPI connector call with a static header, no signature, one attempt and a spec file per receiver. | Partial |
| ChatGPT Work chats | ChatGPT wakes only through MCP Events, which Lobu does not implement. | Missing |

### Why now, and the cost of not deciding

Nothing is blocked today. The question came up after an agent-to-agent demo worked, and the next ask was receivers outside Lobu.

If we don't decide, the first real receiver gets requests it can't verify, and a short outage on its side loses the event for good. If no receiver appears, not deciding costs nothing. That is why doing nothing is a scored option.

### Facts this rests on

Measured: read from the repo at the baseline commit. Sourced: taken from a named external document. Estimated: judgment.

| Fact | Where | Confidence |
| --- | --- | --- |
| Everything named webhook in Lobu is inbound: the webhook connector, which emits delivery.received, and the GitHub and Linear provider webhooks. | `packages/connectors/src/webhook.ts`, `packages/server/src/connect/webhook-registration.ts` | Measured |
| The run queue claims only chat_message, schedule, agent_run, internal and task runs. Connector action runs are excluded, so max_attempts on an action does nothing. | `packages/server/src/gateway/infrastructure/queue/runs-queue.ts:84` | Measured |
| An HTTP operation ends after one non-2xx response. | `packages/server/src/operations/execute-http-operation.ts` | Measured |
| A connector can declare an action that the gateway delivers. chat_transport is the only value today. | `packages/connector-sdk/src/connector-types.ts:914`, `packages/server/src/operations/connector-operations.ts`, `packages/server/src/operations/chat-transport-send.ts` | Measured |
| Outbound HTTP has a guarded transport that blocks private addresses by default and checks redirect targets. | `packages/connector-worker/src/egress/transport.ts` | Measured |
| Chat notifications keep a receipt per destination whose identity stays the same across retries. Destinations are channels and DMs only. | `packages/server/src/notifications/delivery.ts` | Measured |
| Lobu's MCP server speaks protocol 2025-11-25 and advertises tools and resources only. server/discover returns -32601, and there are no events/* methods. | `packages/core/src/constants.ts`, `packages/server/src/mcp-handler.ts` | Measured |
| A server can advertise events in its initialize capabilities, so MCP Events works without the 2026-07-28 protocol. docs/design/chatgpt-mcp-events.md assumes the upgrade is required. | [OpenAI MCP Events guide][openai-events], read raw on 2026-12-14 | Sourced |
| MCP Events sends one event per POST, at most 256 KiB, with Standard Webhooks headers plus X-MCP-Subscription-Id. The subscriber supplies the callback URL and the whsec_ secret. 410 and 413 are not retried. | [OpenAI MCP Events guide][openai-events], read raw on 2026-12-14 | Sourced |
| Standard Webhooks signs with HMAC-SHA256 over id.timestamp.body and suggests a 5 minute timestamp tolerance. | [Standard Webhooks spec][standard-webhooks] | Sourced |

### Goals

- A receiver can check that a request came from Lobu and was not changed.
- A short receiver outage does not lose the event.
- One sender serves plain URLs and ChatGPT MCP Events.
- Signing secrets never reach workers, run output or logs.

### Non-goals

- Agent-to-agent wake inside Lobu. Automations already do it.
- Chat notification routing.
- Inbound webhooks.
- Replay of history beyond the retry window.
- Sending full event content outside Lobu by default.

## Assumptions

If one of these proves false, revisit this document.

| # | Assumption | Owner | Confidence | Revisit if |
| --- | --- | --- | --- | --- |
| A1 | A real external receiver, a plain URL or ChatGPT, will need this soon. | Maintainer | Low | Nobody can name one. Then stop after the docs PR. |
| A2 | The gateway task scheduler can host delivery attempts with backoff, with no new table. **[source wanted: a trace of `packages/server/src/scheduled/task-scheduler.ts` by the driver; today this rests on the GPT-6.3-Astra review]** | Driver | Medium | It needs new storage. Then Appendix B changes and comes back for approval. |
| A3 | Users accept routing events with an Automation trigger plus a code-only job. | Maintainer | Medium | Users expect to paste a URL and tick events. Then add a UI that creates the Automation for them (key choice 1, fallback). |
| A4 | Pointer payloads are useful because receivers can read the event back through Lobu. | Maintainer | Medium | The first receiver can't call back, as with Zapier-style tools. Then revisit Q2. |
| A5 | OpenAI's MCP Events contract stays as read on 2026-12-14. | Driver | Medium | The guide changes before phase 2. |
| A6 | The block-private transport resolves DNS again on every attempt. | Driver | High | It caches the address across attempts. Then add a lookup per attempt (R14). |

## Decision criteria

Set before scoring the options, from standing repo rules. An option that fails a must-have is out.

| # | Criterion | What it means | Weight |
| --- | --- | --- | --- |
| C1 | Secret custody | Signing secrets never reach a worker or an isolate. | Must-have |
| C2 | Governed sending | Every send passes org connector policy (Auto, Ask or Block) and rechecks access before each attempt. | Must-have |
| C3 | Reach | Serves the receivers we have: plain URLs, ChatGPT, or both. | High |
| C4 | Small new surface | Fewest new API, SDK and DB contracts, per the compose-before-extending rule. | High |
| C5 | Effort | Rough build size until first value. | Medium |
| C6 | Reversibility | How easily it comes out if it proves wrong. | Medium |
| C7 | Receiver ergonomics | Receivers verify with standard libraries and see one envelope everywhere. | Low |

## Options

| Criterion | A. Signed connector | B. MCP Events first | C. Subscriptions | D. Notification URL | E. Do nothing |
| --- | --- | --- | --- | --- | --- |
| C1 Secret custody | Gateway signs | Gateway signs | Gateway signs | Gateway signs | n/a |
| C2 Governed sending | Connector policy, rechecked before each attempt | Bound to the OAuth grant, rechecked before each attempt | Needs its own policy path | Recipient rules only | n/a |
| C3 Reach | Plain URLs now, ChatGPT in phase 2 | ChatGPT only | Plain URLs | Plain URLs | Neither |
| C4 Small new surface | One enum value, one connector, no DB | Three MCP methods, likely a table | Table, API and filter language | New destination kind and config | None |
| C5 Effort | M, 2 to 3 PRs | L, 4 or more PRs | L | M | None |
| C6 Reversibility | Easy. The enum widening stays. | Medium. Live subscribers depend on it. | Hard | Medium | Trivial |
| C7 Receiver ergonomics | Standard Webhooks | Defined by the protocol | Standard Webhooks | Standard Webhooks | Unsigned, as today |
| Passes the must-haves | Yes | Yes | No | No | n/a |

Choose A, then B on the same sender. A and B both pass the must-haves. A wins on reach and surface: it serves plain URLs now and ChatGPT later, with one enum value and no table. Swap the order if Q1 names ChatGPT, and choose E if Q1 names nobody.

### A. Signed webhook connector, then MCP Events on the same sender

A built-in outbound-webhook connector with one action, deliver. The gateway signs and retries each delivery. Phase 2 reuses that sender for MCP Events.

How it works: An Automation fires on the events you care about, and its code-only job calls operations.execute on deliver. Connector policy applies, then a gateway task posts the signed request and retries it.

Pros:

- Passes both must-haves.
- Reaches plain URLs now and ChatGPT in phase 2.
- One enum value and one connector. No table or route if A2 holds.

Cons:

- Routing needs an Automation, which is more setup than pasting a URL.
- The gateway owns a new retry state machine.

Cost, effort and risk: Medium: 2 to 3 PRs (Estimated). Low risk. The enum widening is the only permanent part.

Strongest argument for it: It covers the most receivers with the least new surface, and it follows the chat_transport pattern that already exists.

Verdict: Recommended when the first receiver is a plain URL.

### B. ChatGPT MCP Events first

Implement events/list, events/subscribe and events/unsubscribe on /mcp, and deliver to the callback that ChatGPT registers.

How it works: ChatGPT subscribes with its own URL and secret. Lobu verifies the callback, then posts each matching event to it, signed.

Pros:

- The only option that wakes ChatGPT.
- OpenAI has already written the protocol down.

Cons:

- Reaches one client.
- Needs registration storage, likely a new table.
- Plain URLs get nothing.

Cost, effort and risk: Large: 4 or more PRs (Estimated). Medium risk, because live subscribers make removal harder.

Strongest argument for it: If ChatGPT is the receiver, nothing else gets there.

Verdict: Do this first if Q1 names ChatGPT.

### C. Platform webhook subscriptions

A Stripe-style settings page: paste a URL, tick event types, and Lobu sends matching events.

How it works: A new table stores the URL, secret and filter. A dispatcher matches every event against the subscriptions and sends them.

Pros:

- The setup people know from Stripe and GitHub.
- No Automation to write.

Cons:

- A second routing and filter system next to Automations.
- Needs a table, an API and a filter language.
- Bypasses connector policy unless a second policy path is built.

Cost, effort and risk: Large (Estimated). High risk, because it is hard to remove once receivers depend on it.

Strongest argument for it: Paste a URL and tick events is the setup users expect.

Verdict: Out. It fails C2 as described. Its setup screen can sit on top of option A instead (key choice 1, fallback).

### D. URL destination on notifications

Add a URL as a new destination kind for notifications, next to channels and DMs.

How it works: Notification delivery already keeps a receipt per destination and retries. A URL destination would reuse that.

Pros:

- Receipts and retries already exist there.

Cons:

- That path routes to people by recipient rules, and connector policy never sees it.
- It has no model for signing or a secret per destination.

Cost, effort and risk: Medium (Estimated). Medium risk.

Strongest argument for it: Durable receipts and retries already exist in notifications.

Verdict: Out. It fails C2, because machine callbacks need connector policy.

### E. Do nothing

Keep Automations for internal wake and OpenAPI connectors for plain URLs. Fix the docs.

How it works: No code. Correct the MCP Events design doc and record the decision, as this document does.

Pros:

- No new surface and no upkeep.
- Agent-to-agent wake already works.

Cons:

- The first real receiver gets unsigned requests with one attempt.
- ChatGPT stays out of reach.

Cost, effort and risk: One docs PR (Estimated). No risk.

Strongest argument for it: No receiver is blocked today.

Verdict: Right if Q1 names nobody.

### Ruled out before scoring

| Approach | Why it is out |
| --- | --- |
| Signing inside the code-connector isolate | Fails C1. The isolate would hold the secret, and it has no durable retry. |
| A signature option on the OpenAPI httpCredential, plus max_attempts on the run | This was the earlier draft. The retry it depends on does not exist for connector action runs, and it still needs a spec file per receiver. |

## Key choices

Each choice the recommendation makes, with its strongest alternative and the fallback if it proves wrong.

### 1. Route with Automations instead of subscriptions

|  |  |
| --- | --- |
| What | Automations decide which events go to which destination. Plain URLs get no separate subscription or filter system. |
| Why | Triggers, filters, policy and loop limits already live in Automations. A second router would drift from them. |
| Does not solve | A one-screen setup where you pick events. |
| Alternative | Stripe-style subscriptions. The familiar setup is their strongest argument. They still lose on C2, C4 and C6. |
| Fallback | A UI or template that creates the connection and a code-only Automation together. |

### 2. Sign in the gateway, never in a worker

|  |  |
| --- | --- |
| What | The gateway resolves the secret, signs and posts. Workers only ask for a delivery. |
| Why | It keeps the rule that workers never hold real credentials, and the gateway is the only place a durable retry can live. |
| Does not solve | A code connector that wants its own signing scheme. |
| Alternative | Signing in the isolate, where createHmac already exists. Zero platform code is its strongest argument. It fails C1 and has no retry. |
| Fallback | None needed. |

### 3. Pointer payloads by default

|  |  |
| --- | --- |
| What | The data field carries an event reference. The receiver reads the event back through Lobu with its own access. |
| Why | Content that leaves Lobu escapes read policy for good. |
| Does not solve | Receivers that can't authenticate back to Lobu. |
| Alternative | Full content in the body. Zapier-style receivers want it because it saves a second call. It loses as the default because a sent body can't be recalled. |
| Fallback | A content opt-in per connection, if Q2 asks for it. |

### 4. A new connector instead of a mode on the inbound webhook connector

|  |  |
| --- | --- |
| What | outbound-webhook is its own connector. Each connection is one destination. |
| Why | The options don't overlap. Inbound has a bearer token, dedupe and a searchable flag. Outbound has a URL and a signing secret. |
| Does not solve | Users who think of webhooks as one thing. |
| Alternative | One Webhook connector with two modes. A single concept for users is its strongest argument. It loses because one connection would carry two unrelated configurations. |
| Fallback | The connector picker lists both under Webhooks. |

## Benefits and costs

Benefits:

- Receivers verify origin and integrity with existing Standard Webhooks libraries.
- A receiver can be down for about an hour without losing events.
- No OpenAPI spec file per receiver.
- The ChatGPT path later reuses the same sender.

Costs, meaning what gets harder:

- The gateway owns a new delivery state machine, and support will hear "why didn't my webhook arrive?". A delivery log view is out of scope and will probably be asked for.
- Parent runs stay open for up to about 64 minutes while retries run.
- Secret rotation needs UX: two signatures during an overlap window.
- Gateway pods start sending traffic to customer endpoints. Customers may ask for a fixed egress IP to allowlist.
- The widened public enum is permanent.
- A receiver that posts back into a Lobu inbound webhook starts a new causal chain. Only Automation cooldown and fan-out limits bound that loop.

## Action items

| # | Action | Owner | When | Status |
| --- | --- | --- | --- | --- |
| 1 | Answer Q1 to Q5. | Maintainer | 2026-12-14 | Done |
| 2 | Independent read-only review of the options. | GPT-6.3-Astra | 2026-12-14 | Done |
| 3 | Correct the protocol prerequisite in chatgpt-mcp-events.md and record this decision. | Driver | 2026-12-14 | Done (this document) |
| 4 | Trace A2 through `packages/server/src/scheduled/task-scheduler.ts` and report back. | Driver | Before phase 1 code | Not started |
| 5 | Phase 1 PRs, test first against Appendix E: contract widening, connector, sender with delivery task, docs. | Driver | When Q1 names a plain URL | Not started |
| 6 | Phase 2 design with the `events/*` contract and the registration table DDL. | Driver | When Q1 names ChatGPT, or after phase 1 | Not started |
| 7 | Verify each phase live after rollout against its squash commit, and record the result. | Driver | After each phase ships | Not started |

## Appendix A. How a user would use it

1. Create an Outbound webhook connection with the destination URL. Lobu generates a whsec_ secret and shows it once. Paste it into the receiver.
2. Create an Automation with the trigger you care about, for example relationship.linked on tasks. Its code-only job forwards each event, as below.
3. The receiver checks webhook-signature, answers 2xx quickly, and reads the event through the Lobu SDK if it needs more. On a 503, Lobu retries with the same webhook-id.

```ts
// Illustrative sketch. Field names are not checked against the SDK.
export default async function (ctx, client) {
  for (const signal of ctx.trigger_signals) {
    await client.operations.execute({
      connection_id: HOOK_CONNECTION_ID,
      operation_key: "deliver",
      input: { event_id: signal.event_id, name: "relationship.linked" },
      idempotency_key: `deliver:${ctx.window.run_id}:${signal.event_id}`,
    });
  }
}
```

## Appendix B. Contract changes (shape approved, not built)

### Connector SDK: ActionDefinition.delivery

Before:

```ts
delivery?: 'chat_transport';        // connector-types.ts:914
```

After:

```ts
delivery?: 'chat_transport' | 'standard_webhook';
```

### Core tool contract: manage-operations.ts:46

Before:

```ts
Type.Union([ ..., Type.Literal("chat_transport") ])
```

After:

```ts
Type.Union([ ..., Type.Literal("chat_transport"),
              Type.Literal("standard_webhook") ])
```

Generated client types are regenerated. Existing callers are unaffected.

### New built-in connector: outbound-webhook

```ts
key: "outbound-webhook"   kind: "integration"   name: "Outbound webhook"
optionsSchema: { url: { type: "string", format: "uri" } }      // required
auth: env credential "signing_secret" (whsec_, generated at create, shown once)
actions:
  deliver   kind: "write"   delivery: "standard_webhook"   annotations: { openWorldHint: true }
    input:  { event_id: integer, name: string (max 128) }    // additionalProperties: false
    output: { webhook_id, attempts, last_status: integer | null,
              outcome: "received" | "rejected" | "exhausted" | "revoked" }
```

No regex pattern on the URL. The transport enforces HTTPS (R14).

### Unchanged

| Surface | Change |
| --- | --- |
| client.operations.execute | Same signature. Returns { run_id, status }, and status stays non-terminal until the delivery ends (R12). |
| Database | No change if A2 holds. If it does not, this document comes back for approval with exact DDL. |
| HTTP routes | None. |
| Typed run errors (new) | destination_rejected, delivery_exhausted, destination_revoked, payload_too_large, egress_blocked. |

## Appendix C. Reference design

MUST, MUST NOT, SHOULD and MAY are used as in BCP 14 (RFC 2119 and RFC 8174).

```text
Phase 1   event → Automation → operations.execute(outbound-webhook, deliver)
          → connector policy → gateway delivery task → sender → receiver

Phase 2   events/subscribe → registration
          notification.created → delivery task → same sender
```

| Term | Meaning |
| --- | --- |
| Delivery | One logical event sent to one destination. |
| Attempt | One HTTP POST of a delivery. |
| Sender | The gateway component that signs, posts and retries. |
| Destination | An outbound-webhook connection in phase 1, or an MCP Events subscription in phase 2. |

### Connector

| # | Requirement |
| --- | --- |
| R1 | A connection MUST store one fixed URL and a whsec_ secret of 24 to 64 decoded bytes, both as secret:// credentials and never as plain options. |
| R2 | Callers MUST NOT supply or override the URL, headers or signing material per call. |
| R3 | The secret MUST be resolved only by the sender. It MUST NOT reach a worker, an isolate, run output, events or logs. |
| R4 | deliver MUST be subject to org connector policy. The connector declares kind and impact only, never an approval default. |

### Wire format

```http
POST {destination url}
content-type: application/json
webhook-id: lobu_7f3a9c...            (same on every attempt)
webhook-timestamp: 1765702800         (unix seconds, new per attempt)
webhook-signature: v1,K5oZfzN95Z9...  (base64 HMAC-SHA256 of "{id}.{timestamp}.{body}")

{ "eventId": "lobu_7f3a9c...", "name": "relationship.linked",
  "timestamp": "2026-12-14T09:00:00Z", "data": { "event_id": "..." } }
```

| # | Requirement |
| --- | --- |
| R5 | The body MUST be at most 262,144 bytes. A larger body fails with payload_too_large, and nothing is sent. |
| R6 | The body bytes MUST be frozen when the delivery is queued. Only the timestamp and signature change between attempts. |
| R7 | During secret rotation the sender MAY send several space-separated signatures. |
| R8 | data SHOULD carry a pointer (key choice 3, Q2). |

### Identity and retries

| # | Requirement |
| --- | --- |
| R9 | webhook-id MUST come from one function of the organization, the destination connection and the caller's idempotency_key, so the same key gives the same delivery. events.id MUST NOT be used, because a resync replaces it. |
| R10 | The sender MUST retry network errors, timeouts, 408, 429 and 5xx. Each attempt has a 10 second timeout, and backoff is min(30s × 2^(n-1), 1h) with jitter, for up to 8 attempts (about 64 minutes). |
| R11 | 410, 413 and every other 4xx MUST end the delivery. A 2xx is recorded as received. Lobu can't know whether the receiver processed it. |
| R12 | The parent run MUST stay non-terminal until the delivery ends. Its output records { webhook_id, attempts, last_status, outcome } and never a response body. |

### Authorization and egress

| # | Requirement |
| --- | --- |
| R13 | Before every attempt the sender MUST recheck the persisted requester, the connector policy and the destination connection (`packages/server/src/authz/operation-run-policy.ts`). Revocation, deletion or a URL change ends the delivery as revoked. |
| R14 | Every attempt MUST use the block-private egress transport: HTTPS only, no redirects, and no private, internal or link-local address after DNS resolution. |
| R15 | Attempts MUST NOT store response bodies or provider text. Only status codes and typed error codes are kept. |

## Appendix D. Security

| Risk | Mitigation |
| --- | --- |
| Requests to internal hosts (SSRF) | The URL is fixed per connection, redirects are off, and every attempt uses the block-private transport (R2, R14, A6). |
| Secret exposure | The secret lives only in credential storage, the gateway resolves it, and it is shown once. Rotation uses two signatures (R1, R3, R7). |
| Data leaving Lobu | Pointer payloads keep content behind read policy (R8). Sending content needs a Q2 answer that allows it. |
| Replay by an attacker | Receivers enforce a timestamp tolerance, 5 minutes per Standard Webhooks, and drop repeated webhook-id values. |
| Access revoked during retries | The recheck before each attempt (R13) stops queued attempts for a revoked requester or a deleted connection. |
| Loops across the boundary | A receiver that posts back into an inbound webhook starts a new causal root, which Lobu's ancestry guard can't see. Cooldown and fan-out limits bound it, and the docs SHOULD warn about it. |

## Appendix E. Acceptance tests for phase 1

One integration test drives operations.execute against real Postgres and a local HTTPS receiver. It shows that:

- a Standard Webhooks verifier accepts the signature, and rejects it with another secret;
- 503, 503, 200 gives three attempts with the same webhook-id and body, new timestamps, and outcome received;
- a 410 gives one attempt and outcome rejected;
- a private-address destination fails with egress_blocked before any connection opens;
- revoking the requester between attempts gives revoked and no further POST;
- the same idempotency_key twice creates one delivery;
- the secret appears in no run output, event row or log line.

## Appendix F. Phase 2 sketch: MCP Events

Draft. Needs its own approval, with a table proposal and exact DDL. The adapter design and its acceptance criteria are in [chatgpt-mcp-events.md](chatgpt-mcp-events.md).

- Advertise events in the initialize capabilities only after delivery is verified.
- Add events/list, events/subscribe and events/unsubscribe on /mcp. The first event is notification.created, scoped to its recipients and filtered before queuing.
- A registration binds the principal, the OAuth grant, the workspace, the filter, the callback URL, the subscriber's secret and a TTL.
- Subscribing verifies the callback with a signed challenge, and fails with -32015 if the callback does not answer it.

## Review log

| Date | Who | What |
| --- | --- | --- |
| 2026-12-14 | GPT-6.3-Astra | Independent review. Recommended A then B, and found that connector action runs get no queue retries. |
| 2026-12-14 | Driver | Checked the review's load-bearing claims against `origin/main`: the delivery field, the queue exclusion, chat_transport dispatch and the egress transport. Did not trace A2. |
| 2026-12-14 | Maintainer | Chose nobody yet, pointer payloads, live plus retries, a Lobu-generated secret, and approved the contract shape for later. |

## Fact and proposal

Facts marked Measured were read from `origin/main` at the baseline above. Facts marked Sourced come from the raw OpenAI MCP Events guide and the Standard Webhooks spec, both read on 2026-12-14. Everything from Options onward is proposal. Nothing is built or tested.

[openai-events]: https://developers.openai.com/plugins/build/mcp-events
[standard-webhooks]: https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md
