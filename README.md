# Lobu

**Open-source context layer and ontology for AI agents.** Connect your company's tools and data, define entities, relationships, segments, and metrics once, and every agent reads them the same way.

[Website](https://lobu.ai) · [Docs](https://lobu.ai/getting-started/) · [MCP endpoint](https://lobu.ai/mcp/) · [Benchmarks](https://github.com/lobu-ai/agent-memory-benchmark) · [Blog](https://lobu.ai/blog/)

[![License: Apache 2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![npm](https://img.shields.io/npm/v/@lobu/cli?label=%40lobu%2Fcli)](https://www.npmjs.com/package/@lobu/cli)

The work stays; your agents can change.

## Quickstart

Connect Lobu to the agent you already use:

```bash
npx @lobu/cli@latest connect claude-code
```

Codex, OpenCode, and any MCP client work the same way; the hosted endpoint is `https://lobu.ai/mcp` (OAuth). Complete sign-in, connect the sources you want to share, then ask from Claude Code, Codex, or ChatGPT:

> What did we decide about enterprise onboarding, and what changed since the last release?

No Lobu agent runtime or `lobu.config.ts` is required for this path. Setup guides: [Claude Code](https://lobu.ai/connect-from/claude-code/) · [ChatGPT](https://lobu.ai/connect-from/chatgpt/) · [Codex](https://lobu.ai/connect-from/codex/) · [Grok](https://lobu.ai/connect-from/grok/) · [all clients](https://lobu.ai/mcp/).

Building a Lobu project? Install the starter skill into your coding agent:

```bash
npx skills add lobu-ai/lobu --skill lobu
```

It teaches Claude Code, Cursor, Codex, OpenCode, or OpenClaw the project layout, config API, agent files, connectors, memory, Automations, and evals.

To self-host locally with embedded Postgres (web UI on `:8787`):

```bash
# Terminal 1: start the local stack
npx @lobu/cli@latest init my-specialist
cd my-specialist
npx @lobu/cli@latest run
```

```bash
# Terminal 2: chat with the local workspace
npx @lobu/cli@latest chat -c local "hello"
```

## See it in ChatGPT

The 86-second muted demo shows ChatGPT using Lobu over MCP to pull connected context and call governed tools without leaving the conversation.

https://github.com/user-attachments/assets/26e6329a-1bc6-4480-8e57-e9388e38dde9

## What Lobu does

- **Connectors — connect anything.** OAuth apps, SQL or REST APIs, webhooks, devices, and agent-written TypeScript connectors feed one append-only event log. Every record keeps its source and time.
- **Governance — choose what runs, waits, or stops.** Give each action a mode — Auto, Log only, Check, Ask first, or Block — for the whole workspace, one app, or one agent. Identity, permissions, credential brokering, and audit stay server-side.
- **Ontology — define how your records fit together.** Declare entity types, relationships, event kinds, segments, metrics, and dimensions once in `lobu.config.ts`. Corrections supersede old facts without erasing history or provenance.
- **Automations — run work that survives a crash.** Schedules, webhooks, or connector events start a run. Checkpoints and leases resume a stopped run from its last saved result instead of repeating work.
- **Apps — build React apps on shared records.** Authorized agents create React views for workspaces, records, or events and organize them in the sidebar. Every view uses the viewer's own permissions.

Every authorized MCP client — ChatGPT, Claude, Codex, or your own runtime — reads and writes the same state according to its grants.

```mermaid
flowchart TD
    Sources["Connectors / webhooks / devices / APIs"] --> Log[("append-only event log")]
    Log -->|"resolve identities<br/>attach provenance"| Graph["context graph + ontology<br/>entities · relationships · segments · metrics<br/>current + history"]
    Graph -->|"query / subscribe"| Agents["ChatGPT · Claude · Codex · custom agents · specialists"]
    Agents -->|"sandbox + scoped tools / MCP<br/>policies + approvals"| Actions["actions on systems"]
    Actions -->|"action events"| Log
```

## Define your company's ontology in code

Entity types, relationship types, segments, and metrics are declared in `lobu.config.ts`, then reconciled with `lobu apply`. Any authorized agent reads the same definitions over MCP instead of each prompt carrying its own version.

```ts
// lobu.config.ts (trimmed example; see the config reference for every field)
import { defineConfig, defineEntityType, defineRelationshipType } from "@lobu/cli/config";

const company = defineEntityType({
  key: "company",
  name: "Company",
  properties: {
    name: { type: "string" },
    aliases: { type: "array" },
  },
  eventSets: {
    invoices: {
      by: "alias",
      field: "metadata->>'account'",
      against: "aliases",
      where: "semantic_type='invoice'",
      dedupeKey: ["metadata->>'invoice_id'"],
    },
  },
  segments: {
    paid: {
      description: "Paid invoices.",
      where: "metadata->>'status'='paid'",
      on: "event",
      appliedBefore: "dedupe",
    },
  },
  measures: {
    paidRevenue: {
      eventSet: "invoices",
      agg: "sum",
      expr: "(metadata->>'amount')::numeric",
      segments: ["paid"],
      description: "Total paid invoice revenue.",
    },
  },
});

const project = defineEntityType({ key: "project", name: "Project" });
const owns = defineRelationshipType({
  key: "owns",
  name: "Owns",
  description: "A company owns a project.",
  rules: [{ source: company, target: project }],
});

export default defineConfig({
  entities: [company, project],
  relationships: [owns],
});
```

Apply the schema with `npx @lobu/cli@latest apply`. A correction to `Company:Acme` supersedes the old value while keeping the earlier event, source, and time available as evidence. Authorized agents can query the same entity and `paidRevenue` definition over MCP, or through `client.entities.list()` in the SDK. The [config reference](https://lobu.ai/reference/lobu-config/) documents every field, and the [ontology conformance suite](https://github.com/lobu-ai/agent-memory-benchmark#native-ontology-conformance) checks typed records, relationship endpoints, corrections, and Automations against a running install.

## Benchmarks and evals

We publish the [benchmark harness](https://github.com/lobu-ai/agent-memory-benchmark), raw reports, methodology, and caveats. Each system is reached only through its public client, and every system gets the same sessions, questions, top-8 retrieval budget, reader model (DeepSeek V4.1 Flash), and judge (GPT-6.2 Sol). Runs are self-run and single-run, not official leaderboard results.

- **LoCoMo 1,540** ([report](https://github.com/lobu-ai/agent-memory-benchmark/blob/main/docs/locomo-1540.md)): Lobu 28.0.0 **77.0%** (7,348 context tokens/question) vs SQLite FTS5 control 75.2% (7,404), Hindsight 1.3.1 64.1% (860), Letta 0.16.8 60.9% (5,801), Mem0 OSS 2.2.1 53.1% (614), Supermemory Local 0.0.9 32.7% (7,060).
- **LongMemEval Oracle 500** ([report](https://github.com/lobu-ai/agent-memory-benchmark/blob/main/docs/longmemeval-oracle-500.md)): Lobu 28.0.0 87.2% (6,750 context tokens/question) vs SQLite FTS5 control 87.4% (6,750), Letta 0.16.8 81.0% (5,719), Supermemory Local 0.0.9 80.8% (6,072), Hindsight 1.3.1 70.4% (1,865), Mem0 OSS 2.2.1 45.4% (120).

Returned context sizes differ, as shown; LongMemEval Oracle supplies only evidence-bearing sessions, so the lexical SQLite FTS5 control effectively ties Lobu there. [DolphinBench agent runs](https://github.com/lobu-ai/agent-memory-benchmark/blob/main/docs/dolphinbench-agent-runs.md) (up to 510/600 tests passed), BEAM 100K–1M runs, and the [native ontology conformance suite](https://github.com/lobu-ai/agent-memory-benchmark#native-ontology-conformance) are in the same repository. We publish where Lobu loses too.

## How Lobu differs

- **Memory products** usually optimize recall over stored text or profiles. Lobu combines a declared ontology, append-only source evidence, permission-aware shared state, and governed actions in one workspace.
- **MCP gateways** expose tools and credentials. Lobu continuously builds durable, cross-source company context that every authorized agent can reuse.
- **Agent frameworks** help you run an agent loop. Lobu does not replace your loop: keep Claude Code, ChatGPT, Codex, or your own runtime and add Lobu where shared context or delegation is useful.

For one app that only needs a memory API, a memory library may be simpler. For teams where several agents, people, and Automations need the same company definitions and history, see the [comparisons](https://lobu.ai/getting-started/comparison/).

## Build with the CLI and TypeScript SDK

The same governed data and operations are available without an agent:

```bash
npx @lobu/cli@latest memory run search_memory '{"query":"onboarding"}'
npx @lobu/cli@latest call run_sdk --arg title='List recent entities' \
  --arg script='export default async (_ctx, client) => client.entities.list({ limit: 5 })'
```

```ts
import { client, searchMemory } from "@lobu/client";

client.setConfig({
  baseUrl: "https://lobu.ai",
  headers: { Authorization: `Bearer ${process.env.LOBU_TOKEN}` },
});

const hits = await searchMemory({
  path: { orgSlug: "my-org" },
  body: { query: "onboarding" },
});
```

MCP tools and typed SDK operations share the server-side tool registry and access rules. See the [CLI reference](https://lobu.ai/reference/cli/) and [API reference](https://lobu.ai/reference/api-reference/).

## More of what ships

- **Channels:** Slack, Telegram, WhatsApp, Discord, Teams, Google Chat, the Lobu web app, and a REST API. Conversations stay separate while reading the same authorized context.
- **Optional execution:** Lobu can run agents with a lightweight shell (`just-bash`) or connect remote sandbox providers such as Vercel Sandbox for stronger isolation. Shared context and delegation over MCP do not require Lobu to execute code for the calling agent.
- **Optional device connections:** The [Lobu for Mac](https://github.com/lobu-ai/lobu/releases/latest/download/Lobu.dmg) and Chrome apps connect device and browser sources to Lobu. They are free to use but not open source; the Lobu engine is Apache-2.0 open source.

## Self-host or use Lobu Cloud

The Apache-2.0 engine includes the gateway, connector SDK, MCP endpoint, Automations, and event storage. Use the embedded runtime locally, or self-host with Postgres, Docker, or Kubernetes.

Start with [Getting started](https://lobu.ai/getting-started/), [Architecture and concepts](https://lobu.ai/getting-started/architecture/), [Memory](https://lobu.ai/getting-started/memory/), [Policies](https://lobu.ai/guides/policies/), [Security](https://lobu.ai/guides/security/), or [Docker deployment](https://lobu.ai/deployment/docker/).

## Security and privacy

Permissions and audit stay on Lobu's gateway. Lobu handles provider and connector credentials, OAuth and token refresh, and third-party API proxying. Workers receive scoped placeholders or short-lived provider-derived access, never durable stored credentials. Connector actions follow organization approval policies, and connected data remains organization-scoped.

The embedded `just-bash` execution mode is a policy and convenience boundary, not a VM for hostile code. Use a remote sandbox provider when the workload needs stronger isolation. Read the [security guide](https://lobu.ai/guides/security/) and [threat model](docs/SECURITY.md).

## Contributing

Lobu is open source under the [Apache License 2.0](LICENSE). Contributions are welcome — open an issue, start a discussion, or send a pull request.

- [Docs](https://lobu.ai/getting-started/)
- [Architecture](https://lobu.ai/getting-started/architecture/)
- [Comparisons](https://lobu.ai/getting-started/comparison/)
- [Discussions](https://github.com/lobu-ai/lobu/discussions)
- [Releases](https://github.com/lobu-ai/lobu/releases)
