# Security

This page covers the default self-hosted deployment with `lobu run` or the [Docker image](DOCKER.md). The gateway, embeddings and Lobu memory backend share a Node process. Agent turns run inside that process in V8 isolates. Postgres stores the shared state. Lobu Cloud's multi-replica deployment is outside the scope of this page.

## Threat model

**One Lobu instance has one operator.** An operator can host multiple workspaces for their users and bots. The gateway checks agent ownership by `(platform, userId)` within a workspace. Workspace membership, connection visibility and permissions control access in the application. Workspaces share the database and gateway. Creating another workspace does not allocate a separate process, container, machine or database.

Do not deploy Lobu as a multi-tenant SaaS where mutually distrusting customers share an instance without first reviewing the gaps in this doc.

Agent tools and permissions limit what a prompt injection, an untrusted skill or an unexpected MCP response can do. An agent can still misuse an action it has permission to take. Review the [workspace rules](#skills-and-policy) and grant access only to the resources a task needs.

A V8 isolate limits what code can access within the process. A runtime escape, a fatal process error or memory exhaustion can affect other turns and the gateway. If you run hostile code or need independent failure domains, isolate deployments at the operating system or VM level.

## What `just-bash` actually is

The local shell uses the browser build of `just-bash` with an in-memory filesystem for the turn. Commands run in the interpreter. They cannot launch host executables. The interpreter allows up to 50,000 commands and 50,000 loop iterations per invocation. Those limits help bound resource use.

When a conversation uses a remote runtime, shell commands run on that machine. Review the runtime's network policy, its available tools and any packages provisioned from `nixPackages`. The in-memory shell's restrictions do not apply to that machine.

## What `isolated-vm` actually is

Lobu uses `isolated-vm` for agent turns, server-side connector jobs and SDK scripts. The SDK script runner defaults to a 64 MB heap, 60 seconds, 200 SDK calls and 1 MiB of output. These limits do not provide [process isolation](https://github.com/laverdet/isolated-vm#security).

Keep Node.js and `isolated-vm` patched. Check [version compatibility](https://github.com/laverdet/isolated-vm#compatibility) for the server and connector worker before upgrading Node.js. Never load [V8 cached data from untrusted sources](https://github.com/advisories/GHSA-2jjq-x548-rhpv).

## Network egress

The agent turn has no socket API. Its host mediates requests. The gateway's filtering proxy binds to `127.0.0.1` on `WORKER_PROXY_PORT` (default `8118`). Traffic through the proxy is subject to the configured domain allowlist and blocklist and the agent's network policy. Use the configured port when setting firewall and monitoring rules.

Connector jobs use a host-mediated HTTP client. Self-hosted operators can name exact private destinations in [`LOBU_HTTP_EGRESS_ALLOW_HOSTS`](DOCKER.md). Review those destinations for every workspace sharing the deployment. Device-pinned connectors use the device's own network as described [below](#device-pinned-connectors).

## Turn isolation

- The guest has no Node bindings — no `fs`, no `net`, no `child_process` — and no `fetch`. It cannot open a socket or read the host filesystem.
- Its file tools act on an in-memory filesystem that is created for the turn and discarded when the turn ends. Nothing written there reaches the host disk or the next turn.
- Its bash tool is either that same in-memory shell (no network, no package manager) or, when the conversation pins one, a remote sandbox that is a separate machine with its own filesystem and its own network policy — never the gateway host's shell.

The runtime bounds each turn with memory and wall-clock limits. A heartbeat lets the gateway reap a turn that stops reporting. Per-turn cgroups and `systemd-run` scopes do not apply.

## Credentials

- The gateway resolves MCP credentials for the caller. The agent turn receives a scoped credential for the gateway. The gateway supplies the provider key when forwarding the request.
- For a connector job's OAuth access token, the host supplies a temporary `lobu_secret_<uuid>` placeholder and substitutes the token into an admitted outbound request. That protection applies to the job's OAuth credential. Connection configuration, session state and previous credentials supplied to an authentication run may contain secrets the connector can read.
- A connector can grant a remote command a short-lived provider credential. Restrict the command's environment and permissions accordingly. Device-pinned runs have separate credential handling.

### Who a turn acts as, and private connections

A turn's tools act as the person who sent the message, with that person's current role. The agent's owner is never substituted for them.

| The message came from | Tools act as | Private connections in reach |
| --- | --- | --- |
| Web chat, signed in | that person | their own |
| The API, the CLI or a token | the person the token was issued to | their own |
| A direct message from a linked member | that member | their own |
| A group conversation | nobody, at member level | none |
| A scheduled wake with no chat | the person who scheduled it | their own |
| An Automation run the agent carries out, or a turn nobody sent | the agent's owner | the agent owner's |

- **A `private` connection serves only the person who created it.** That covers its operations and what search and SQL return from it. Owners and admins can list and manage it, but their own turns cannot use it or read what it collected.
- **An agent does not lend its owner's private connections to the people who chat with it.** If colleagues need that data in chat, the connection's creator shares it with the workspace (`visibility: 'org'`). Sharing and un-sharing apply to the next tool call, including in open conversations. Sharing exposes everything the connection collects to every member, so connect an account that holds only what the team should see.
- **An agent can use the private connections of the person chatting with it.** Its instructions come from whoever configured it, so treat an agent's configuration as trusted by everyone who uses it. Notes it is asked to save from web chat are workspace knowledge, even when they came from a private connection. In a direct message they stay personal.
- **What someone asks in web chat, and the record of what their SDK and SQL calls looked up, is readable only by them.** Calls made with a token are recorded for the workspace, because a token does not prove who is reading.
- **Membership and role are read on every request.** Someone who has left the workspace is refused, in chat and in wakes they scheduled.

### Device-pinned connectors

A connection can be pinned to a *device worker* (`connections.device_worker_id`) so its
syncs/actions run on a specific user-owned device (Lobu for Mac/iPhone) instead of the cloud
connector-worker pool — mandatory for device-only connectors (`required_capability`, e.g.
Apple Health), optional for any other connector ("run the Reddit connector on my Mac").

Implications, by design:
- **Credentials run on the device.** When a pinned connection has an auth profile, the gateway
  delivers the resolved connection credentials to that device worker over its own user-scoped
  token — the same path the cloud worker uses. The trust boundary is the user: they own both the
  device and the data the connector reads. Capability-matched (unpinned) device connectors are
  no-auth by construction and still receive no credentials.
- **Egress uses the device's network.** Connector traffic from a device worker is not subject to
  the gateway proxy's domain rules. Treat a device-pinned cloud connector as running on that machine's network.
- **A device has one home workspace.** Each device row is owned by one user and attached to one
  workspace (`device_workers.organization_id`). The approver picks that home when pairing
  (`organization_id` on `POST /oauth/device/approve`, which must be a workspace they belong to);
  omitted, it is the owner's personal workspace. The device token, any child token minted from it
  for a new device, and the device row all carry that home. Picking additional workspaces on the
  approval screen grants MCP access only, never placement. An existing device keeps its home on
  re-pairing, poll, and credential rotation; the owner moves it only with
  `PATCH /api/me/devices/:id`, which requires membership of the destination, un-pins every
  connection pinned to the device, and pauses those connections and their active feeds. There is
  no per-workspace grant table.
- **Connection pins are authorized at bind time.** The requester must own the device, the device
  must be attached to the connection's workspace, and it must have the connector's required
  capability and be recently seen. Automatic wiring of advertised capabilities happens only in
  each device's home workspace (requiring current membership for a team workspace) and creates
  `private` connections owned by the device's owner. In the personal workspace the owner's devices
  share one connection, unpinned when several serve it. In a team workspace every device gets its
  own connection, pinned to it: the pin decides where work runs, `created_by` and `visibility`
  decide who sees and uses it, and an unpinned team device connection is never claimed by a device.
  A team device whose version is behind the workspace's definition cannot claim that version's
  work until it catches up; connection and feed status are never changed for it, and the owner's
  Devices page lists it under `update_required`. Only a connection's creator can share
  it with the workspace (`manage_connections` `update` with `visibility: 'org'`), which never
  changes where it runs; a personal-credential connection can never be widened. A run on a
  connection pinned to a device can be approved by that device's owner, not only by an
  owner/admin (`runDeciderUserIdSql`); for a `private` connection, only when the device owner
  also created it.
- **One rule decides who may use a member's pinned device** (`decideDeviceAccess`,
  `authz/device-access.ts`), for operations and for live device feed reads alike. The device
  owner, and a member acting as themselves (an app or MCP session, web chat, an Automation, or the
  `member` tier: a linked member's own direct message), may use it. Operations still follow organization
  connector policy. An `org_shared` chat turn (a vouched coworker, or a member writing in a
  group conversation) asks the owner: an operation queues for approval even under an Auto policy,
  and the device owner can decide it. A live feed read, which has no queued run to approve,
  is refused with that reason.
  A `public_visitor` or `reply_only` turn, and any anonymous reader of a public workspace, is refused. A Block rule that applies to the caller refuses an operation first.
- **Page-visit drafts follow current placement.** A Chrome device sees and activates drafts in its
  owner's personal workspace, its current home, and workspaces where it is pinned, never through a
  connection a Devices-page move invalidated.
- **Automation pins follow a separate rule.** The device owner may pin an Automation to their
  device in any workspace; a workspace owner/admin may pin one to a device attached to that
  workspace; authenticated internal callers (apply, Automation runs) are not re-checked.
- **Run scope follows pins and membership.** A device claims runs in its token's workspace, its
  owner's personal workspace, and any workspace where it has an active pinned Automation or a
  live pinned connection while its owner is still a member. Leaving a workspace removes that
  scope without touching the pins.

## Skills and policy

Skills are executable, security-sensitive input:

- Use curated skill lists by default.
- Review the packages that agents and connectors make available to remote runtimes. A skill cannot declare its own `nixPackages`. Each installed binary gives commands another capability.
- Network policy is declared on the agent (`network.allowed` / `network.denied` → `settings.networkConfig`), not on skills; gateway egress controls apply on top.
- Connector actions follow the workspace rules in Settings → Policies. Each rule picks one of five modes: Auto runs the action, Log only runs it and records the rule on the run, Check holds it at `pending_check` until the calling agent confirms with `operations.confirm` that it follows the rule's note, Ask first holds it for a person, and Block refuses it. With no matching rule an action runs. A caller that cannot confirm a Check, such as an Automation script, gets Ask first instead.
- Rules apply to agents, connected apps (OAuth apps, tokens, local CLIs) and Automations. They never stop a person acting in the web app, not even Block. An agent's reply sent through a chat connection is not that person, so it keeps the rules.
- Workspace setup follows the same rules. Each area takes Auto, Ask first or Block for creating, updating and deleting, and runs without a rule: connections and feeds (`connection`), installed connector code (`connector`), sign-ins and model provider keys (`credential`), schedules, views, navigation and classifiers (`workspace_config`), record links (`relationship`), and deleting saved notes (`memory`). Saving or replacing a note and sending a message (`message`) take Auto or Block only, because an approval card can't limit new private text to its readers. One workspace rule covers agents, connected apps and Automations; a rule for one agent can only tighten it.
- A setup change held by Ask first is checked again when a person approves it: it runs as the agent, app or Automation that asked, with that requester's current role, and not at all if a rule now blocks it. The card shows members what would change and the names of the fields sent; owners, admins and the requester see the values and the result. A request that carries a credential is refused instead of held, so a pending request never stores one. A credential sent inside a connection or connector change also answers to the `credential` rules. A connection or sign-in that would first install its built-in connector also answers to the `connector` create rule.
- An action that changes the workspace must name its policy area in `authz/action-governance.ts`; one that doesn't is refused for everyone.
- A rule can depend on the action's input with `when` conditions, including a workspace classifier's label. A classifier that times out, errors or abstains never lets an action through: it can't satisfy an Auto rule, and Log, Check, Ask first and Block rules still apply.
- Usage limits cap how many calls one or more actions get per calendar day, week or month, or per fixed interval, shared across the actions or counted per connection. Past the limit, Block refuses the call with `RATE_LIMITED` and a `retry_at` reset time, and Log lets it run and counts it as over. Limits count everyone's calls through Lobu, a person's included; dry runs and browser steps inside an admitted action are not counted. With call history on, each governed call is kept in Activity for 30 days. A custom policy file can instead choose, per call, which counter the call charges; it runs in the V8 isolate with no SDK and a 50 ms budget, and a file that fails refuses the call under Block. See `docs/connector-authoring.md` for the collection API and discovery fields.
- A narrower Auto rule can carve an exception out of a broader workspace Ask first rule. Settings → Policies saves Log, Check and Block as guardrails, which only tighten, as do rules for one agent, app or Automation. A caller's own "Always allow" lifts Ask first for that caller. An agent's also covers the Automations it owns, except where an Automation has its own Ask rule. It never lifts Block, Check, Log, an allowed-actions list or a device owner's hold. A declared `automation_source` makes that Automation the caller only while the calling session holds the run's window lease, so naming an Automation never borrows its "Always allow".
- An allowed-actions list ("Only these") on an agent or token limits which writes it may make. Reads stay open unless a rule blocks them.
- To require a person to approve writes while allowing reads, set a workspace-wide **Ask first** rule and a narrower **Auto** rule for the reads you want to allow. Check for existing exceptions and stricter rules before relying on the result.
- Guardrails and tool restrictions still apply when an action runs automatically.
- Record write rules bind every writer of an entity type equally: an agent, the API and a connector sync all reach the same check. Declare them on the type in `lobu.config.ts` with `rules: rulesFromFile("./rules/<type>.ts")`; `lobu apply` ships the source and the server compiles it and runs it at the entity write seam. A rule can only narrow what is allowed, by denying a write or holding it for a person's approval (`escalate`), and a rule that fails or times out denies the write. `lobu.config.ts` can also declare workspace policies (permission rules for everyone, every agent or every app, message rules, schema rules, usage limits and custom policy files) under `policies`; `lobu apply` writes them with a `policies:write` token, and the Policies page shows them read-only as managed in code. A project with an `id` stores each key as `<id>/<key>` and plans and prunes only keys under its own prefix, so several projects can manage policies in one workspace. With `prune: true`, apply deletes the keyed policies it owns that the config no longer declares: a project with an `id` only its own prefixed keys, a project without one only unprefixed keys, never another project's.

## What changed from earlier docs

Earlier versions described per-worker Kubernetes pods, NetworkPolicies, gVisor, Kata and persistent volumes, then local worker subprocesses using `systemd-run --scope`. The default self-hosted deployment no longer provides either form of per-worker isolation. Review any controls that relied on separate processes or Linux cgroups before upgrading.
