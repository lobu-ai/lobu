# Security

This page covers the self-hosted deployment (`lobu run` or the [Docker image](DOCKER.md)): the gateway, embeddings, and Lobu memory backend share one Node process, and an agent turn runs inside a V8 isolate in that process; Postgres is the only user-provided external. Lobu does not spawn per-agent worker processes or orchestrate per-worker containers. (Lobu Cloud runs the same image with multiple replicas on Kubernetes; the multi-replica correctness rules live in `packages/server/AGENTS.md` and are out of scope here.) This page documents what's isolated, what's policy, and what isn't a security boundary at all.

## Threat model

**One Lobu instance has one operator.** Ownership is `(platform, userId)` — one Lobu instance serves your users / your bot, not adversarial third parties. An instance can hold many workspaces. They share one database and one gateway process and are kept apart by workspace-scoped authorization in the application, not by separate databases, processes, containers or machines; agent turns from different workspaces run as V8 isolates in the same process. Everything below is calibrated against that model. Do not deploy Lobu as a multi-tenant SaaS where mutually distrusting customers share an instance without first reviewing the gaps in this doc.

What we protect against:
- Prompt injection convincing an agent to misuse its tools.
- A skill or MCP server returning unexpected output.
- A worker process crashing or going OOM without taking the gateway down.
- Credential leaks from worker code or its tools.

What we **do not** claim to fully protect against:
- Sandbox escapes in `just-bash` or `isolated-vm` (both are best-effort, see below).
- A worker process bypassing `HTTP_PROXY` on macOS dev hosts (advisory at the language layer).
- A malicious agent declaring `nixPackages: ["nodejs"]` or other interpreters and using them to run arbitrary code through `just-bash` (the binary allowlist is agent-declared — treat each allowed binary as a capability).

If your threat model includes hostile code execution, run Lobu inside a stronger isolation primitive (per-tenant VM, gVisor, or Firecracker) at the *deployment* layer.

## What `just-bash` actually is

`just-bash` is the shell sandbox the worker uses for every shell command an agent issues (it's a separate dependency from `@mariozechner/pi-coding-agent`, which is the Pi harness). It enforces:

- `maxCommandCount: 50_000`, `maxLoopIterations: 50_000`, `maxCallDepth: 50` — these help against DoS, **not** sandbox escape.
- A binary allowlist scoped to `/nix/store/` plus a known list (`lobu`, etc.). The allowlist is built at worker spawn from the agent's `nixPackages` config.

This is a **policy layer**, not a security boundary. If you allow `nodejs`, `python3`, `bash`, `sh`, `curl`, `git`, `bun`, `nix`, or any package manager into `nixPackages`, the agent has full code-execution capability and the depth caps no longer matter.

## What `isolated-vm` actually is

`isolated-vm` runs the MCP `execute` tool's user JS inside a V8 isolate with hard caps (64 MB / 60 s / 200 SDK calls / 1 MB output). The package is in maintenance mode and has had RCE-class issues historically (CVE-2022-39266 on ≤4.3.6 via untrusted V8 cached data). Upstream itself recommends a multi-process architecture for hostile code. Pin to the latest patched version, but do not lean on V8 isolates as the only boundary.

## Network egress

Workers run with `HTTP_PROXY` pointing at the gateway's authenticated in-process proxy. The gateway binds the proxy to `127.0.0.1` and injects a URL that uses the port from `WORKER_PROXY_PORT` (default `8118`) into each worker. Derive firewall and monitoring rules from `WORKER_PROXY_PORT` rather than the literal 8118. The proxy enforces:
- **Allowlist mode** — only configured domains reachable.
- **Blocklist mode** — allow all except denied domains.

An agent turn runs in a V8 isolate with no network primitive of its own: the guest is built without `fetch`, and its bash tool's in-memory shell has no `curl` or `wget`. Egress is therefore not advisory at the language layer — there is no socket API to bypass a proxy env var with. Every request an agent makes is a call the host mediates, and the gateway's egress proxy resolves the hostname, rejects private and loopback address literals, and applies the agent's network policy before connecting. This holds identically on Linux and macOS, because it does not depend on a host kernel feature.

## Turn isolation

An agent turn executes as a job in a V8 isolate inside the gateway process, not as an operating-system process, so the relevant boundary is the isolate's, not a cgroup's:

- The guest has no Node bindings — no `fs`, no `net`, no `child_process` — and no `fetch`. It cannot open a socket or read the host filesystem.
- Its file tools act on an in-memory filesystem that is created for the turn and discarded when the turn ends. Nothing written there reaches the host disk or the next turn.
- Its bash tool is either that same in-memory shell (no network, no package manager) or, when the conversation pins one, a remote sandbox that is a separate machine with its own filesystem and its own network policy — never the gateway host's shell.
- Every outbound request is mediated by the host and subject to the agent's network policy; see Egress above.

Because a turn is not a process, per-process controls do not apply to it: there is no cgroup, no `systemd-run` scope, and no exec-context hardening (`NoNewPrivileges`, `PrivateTmp`, and similar) in this path. What bounds a turn is the isolate's own limits — memory and wall-clock caps enforced by the runtime, and a heartbeat the gateway uses to reap a turn that stops reporting. A runaway turn is terminated rather than confined.

## Credentials

- Provider credentials and client secrets live on the gateway.
- The `secret-proxy` swaps `lobu_secret_<uuid>` placeholders for real keys at egress. **Workers never see real provider keys**, regardless of mode.
- MCP credentials are resolved per-user via device-auth and injected by the gateway proxy at call time.
- Third-party API auth (GitHub, Google, etc.) is handled by Lobu — workers call these through Lobu MCP tools and never see OAuth tokens.

A compromised worker session cannot leak global platform tokens or MCP client secrets.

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
  the gateway's allowlist/blocklist — those govern locally-spawned workers, not a
  remote device. Treat a device-pinned cloud connector as running on that machine's network.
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
  owner, and a member acting as themselves (an app or MCP session, an Automation, or the `member`
  tier: a linked member's own direct message), may use it. Operations still follow organization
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
- Packages come from the agent's `nixPackages` (a skill cannot declare any). Review that list: each binary on the allowlist is a capability, treat them as such.
- Network policy is declared on the agent (`network.allowed` / `network.denied` → `settings.networkConfig`), not on skills; gateway egress controls apply on top.
- Connector actions follow the workspace rules in Settings → Policies. Each rule picks one of five modes: Auto runs the action, Log only runs it and records the rule on the run, Check holds it at `pending_check` until the calling agent confirms with `operations.confirm` that it follows the rule's note, Ask first holds it for a person, and Block refuses it. With no matching rule an action runs. A caller that cannot confirm a Check, such as an Automation script, gets Ask first instead.
- Rules apply to agents, connected apps (OAuth apps, tokens, local CLIs) and Automations. They never stop a person acting in the web app, not even Block. An agent's reply sent through a chat connection is not that person, so it keeps the rules.
- A rule can depend on the action's input with `when` conditions, including a workspace classifier's label. A classifier that times out, errors or abstains never lets an action through: it can't satisfy an Auto rule, and Log, Check, Ask first and Block rules still apply.
- Usage limits cap how many calls one or more actions get per calendar day, week or month, or per fixed interval, shared across the actions or counted per connection. Past the limit, Block refuses the call with `RATE_LIMITED` and a `retry_at` reset time, and Log lets it run and counts it as over. Limits count everyone's calls through Lobu, a person's included; dry runs and browser steps inside an admitted action are not counted. With call history on, each governed call is kept in Activity for 30 days. A custom policy file can instead choose, per call, which counter the call charges; it runs in the V8 isolate with no SDK and a 50 ms budget, and a file that fails refuses the call under Block. See `docs/connector-authoring.md` for the collection API and discovery fields.
- A narrower Auto rule can carve an exception out of a broader workspace Ask first rule. Settings → Policies saves Log, Check and Block as guardrails, which only tighten, as do rules for one agent, app or Automation. A caller's own "Always allow" lifts Ask first for that caller. An agent's also covers the Automations it owns, except where an Automation has its own Ask rule. It never lifts Block, Check, Log, an allowed-actions list or a device owner's hold. A declared `automation_source` makes that Automation the caller only while the calling session holds the run's window lease, so naming an Automation never borrows its "Always allow".
- An allowed-actions list ("Only these") on an agent or token limits which writes it may make. Reads stay open unless a rule blocks them.
- Guardrails and tool restrictions still apply when an action runs automatically.
- Record write rules bind every writer of an entity type equally: an agent, the API and a connector sync all reach the same check. Declare them on the type in `lobu.config.ts` with `rules: rulesFromFile("./rules/<type>.ts")`; `lobu apply` ships the source and the server compiles it and runs it at the entity write seam. A rule can only narrow what is allowed, by denying a write or holding it for a person's approval (`escalate`), and a rule that fails or times out denies the write. `lobu.config.ts` can also declare workspace policies (permission rules for everyone, every agent or every app, message rules, schema rules, usage limits and custom policy files) under `policies`; `lobu apply` writes them with a `policies:write` token, and the Policies page shows them read-only as managed in code. A project with an `id` stores each key as `<id>/<key>` and plans and prunes only keys under its own prefix, so several projects can manage policies in one workspace. With `prune: true`, apply deletes the keyed policies it owns that the config no longer declares: a project with an `id` only its own prefixed keys, a project without one only unprefixed keys, never another project's.

## What changed from earlier docs

Earlier versions of this page described Kubernetes pod isolation, NetworkPolicies, gVisor, Kata, and per-pod PVCs, and later ones described local worker subprocesses wrapped in `systemd-run --scope` with cgroup and loopback-only IP rules. Neither is shipped any more: an agent turn runs in a V8 isolate in the gateway process, so the boundary is the isolate's lack of Node bindings and of any network primitive rather than a per-process kernel rule. The earlier models were paying for per-tenant process isolation that Lobu doesn't ship, and the subprocess model's kernel rules only ever applied on Linux hosts with a usable systemd user manager.
