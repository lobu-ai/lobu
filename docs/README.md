# Lobu docs — index

Hierarchy-first: read `CONCEPTS.md` first, then go deep on the surface you are
touching. `plans/` holds design history rather than the current contract; use the
docs below for shipped semantics.

## Concepts (read first)

- **`CONCEPTS.md`** — entities vs events, identity (`origin_id` vs `events.id`),
  the end-to-end lifecycle, the feature map, webhook connections.
- **`AUTOMATIONS.md`** — the Automation primitive contract: triggers, sources,
  outputs, chaining, and their safety limits.

## Active design

- **`design/chatgpt-mcp-events.md`** — proposed ChatGPT Events adapter over
  existing event, Automation, and delivery infrastructure; verified boundaries,
  implementation slices, and acceptance criteria (not a shipped contract).

- **`design/outbound-event-delivery.md`** — decided: no outbound webhook sender
  until a real receiver exists; the approved contract shape for a signed,
  retried `outbound-webhook` connector that MCP Events would reuse.

- **`design/discoverable-connections.md`** — proposed `discoverable` connection
  visibility: members can ask a private connection's owner for help, the
  owner's Automation researches privately, and only an authorized reply is
  shared (not a shipped contract).

- **`design/access-resources.md`** — consolidation of Lobu's shipped
  connector-resource ACL foundation into one visibility-envelope model for
  generic entities, ERP data, actions, agents, and derived outputs.

## Build

- **`connector-authoring.md`** — when and how to write a custom connector
  (`connectorFromFile`, `defineConnector`, feeds, `eventKinds`, actions, auth).
- **`database-connectors.md`** — the Postgres connector and governed `query_sql`.
- **`managed-auth.md`** — how a local install uses a cloud-held OAuth grant
  (`connect_managed`, `config.managedBy`), and why local connector OAuth 400s.

## Operate the repo

- **`AGENT_PLAYBOOK.md`** — supporting rationale, incident history, and exact
  flags for the root and package agent rules.
- **`GOTCHAS.md`** — symptom-indexed traps by surface (build, SQL, testing,
  submodule, browser).
- **`BROWSER_TESTING.md`** — authenticated browser verification runbook.
- **`MIGRATIONS.md`** — dbmate safety rules for hot tables.
- **`RELEASING.md`** — release-please flow and recovery paths.
- **`REVIEW_SCHEMA.md`** — the `make review` verdict schema and gates.
- **`SECURITY.md`** — self-host threat model and credential invariants.
- **`DOCKER.md`** — self-hosting the `lobu-app` image.
