# Lobu

**Shared context for all your AI agents.**

Your work is spread across apps, browser tabs and chats, and each AI agent sees only part of it. Lobu brings it together, so Claude, ChatGPT, Codex and your own agents can work from the same facts and remember what changed. You decide what each agent can read, and which actions need your approval.

[Website](https://lobu.ai) · [Docs](https://lobu.ai/getting-started/) · [Connectors](https://lobu.ai/connectors/) · [Benchmarks](https://github.com/lobu-ai/agent-memory-benchmark) · [Discussions](https://github.com/lobu-ai/lobu/discussions)

[![License: Apache 2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![npm](https://img.shields.io/npm/v/@lobu/cli?label=%40lobu%2Fcli)](https://www.npmjs.com/package/@lobu/cli)

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset=".github/assets/how-lobu-works-phone-dark.webp">
  <source media="(max-width: 600px)" srcset=".github/assets/how-lobu-works-phone-light.webp">
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/how-lobu-works-dark.webp">
  <img src=".github/assets/how-lobu-works-light.webp" alt="A customer writes on WhatsApp in Chrome that they will renew if a login problem is fixed. Lobu's connectors bring in the chat, a Jira ticket and a Gmail contract, and link the person, company, ticket and renewal. Codex fixes the ticket, ChatGPT tells sales, and Claude drafts a reply that waits in the WhatsApp tab.">
</picture>

An example: the [Chrome extension](https://chromewebstore.google.com/detail/lobu/jhgcecbdpnoehfnhpdfihlchjddapepi) lets Lobu read a chat in your signed-in tab. An Automation links it to the right person, company, ticket and renewal. Your agents work from those records, pick up where another one stopped, and leave the reply for you to send.

Connectors can use an app's API, your signed-in browser, or your Mac through computer use and the shell. There are also connectors for databases, webhooks and MCP servers, and you can [write your own](https://lobu.ai/guides/author-a-connector/).

## Get started

### Quickest: the hosted version

[Lobu Cloud](https://lobu.ai) is free during the preview, and there is nothing to install. Paste this into your agent:

```text
Interview me about how I work and what I want to automate. Set up Lobu so my AI agents can share context, access my tools and work together. Follow https://lobu.ai/agents.md.
```

Or connect it yourself, then sign in when it asks:

- **ChatGPT:** open the [Lobu app](https://chatgpt.com/plugins/plugin_asdk_app_6a73b856e4348191a97dc8e3a1e58a94) and connect it.
- **Claude Code:** run `claude mcp add --transport http lobu https://lobu.ai/mcp`, then open `/mcp` to sign in.
- **Codex:** run `codex mcp add lobu --url https://lobu.ai/mcp`, then `codex mcp login lobu`.
- **Anything else that speaks MCP:** add `https://lobu.ai/mcp`. There are guides for [Grok](https://lobu.ai/connect-from/grok/) and [other clients](https://lobu.ai/mcp/).

Then [connect a source](https://lobu.ai/connectors/), such as Slack, GitHub or your browser, and ask about something in it.

### On your machine: let your coding agent do it

Paste this into Claude Code, Codex or another coding agent. You need [Node.js 26](https://nodejs.org/), but no Lobu account or model API key.

```text
Set up Lobu on this machine so my AI agents can share context. If a step fails, stop and show me the exact error.

1. Check that `node --version` is 26. If it isn't, ask me before you install or switch anything.
2. Run `npx @lobu/cli@latest init my-lobu --yes`. Note the port in the API docs address it prints.
3. In the my-lobu folder, start `npx @lobu/cli@latest run` in the background and leave it running. The first start downloads packages and can take a few minutes. Wait until http://localhost:<port>/health answers.
4. Run `npx @lobu/cli@latest connect <agent> --url http://localhost:<port>/mcp` for yourself, using claude-code or codex as the agent name. Ask me which other agents to connect. I will approve access in the browser.
5. Tell me the web address, how to stop and restart Lobu, and whether I need to restart you to see the new tools.
```

<details>
<summary><b>On your machine: by hand</b></summary>

You need [Node.js 26](https://nodejs.org/). Your own agents do the thinking, and Lobu runs with its own Postgres.

```bash
npx @lobu/cli@latest init my-lobu --yes
cd my-lobu
npx @lobu/cli@latest run
```

Leave that running. In a second terminal, connect the agents you use. Each one opens your browser once, so you can approve its access.

The addresses on this page use port 8787. If it was already taken, `init` chose another port and printed it in the API docs address. Use that port everywhere below instead.

```bash
npx @lobu/cli@latest connect claude-code --url http://localhost:8787/mcp
npx @lobu/cli@latest connect codex --url http://localhost:8787/mcp
```

Tell one agent something:

> We moved the Atlas launch to Thursday because the security review needs two more days. Save that to Lobu.

Then ask the other one:

> Check Lobu: when does Atlas launch, and did the date change?

Open `http://localhost:8787` (or the port `init` chose) to see what was saved and to connect more sources. Apps that use a browser sign-in, such as Gmail, get it [through a Lobu Cloud account](docs/managed-auth.md), while their data stays in your local install.

</details>

## See it in ChatGPT

ChatGPT finds information through Lobu and uses connected tools without leaving the conversation (86 seconds, no sound).

https://github.com/user-attachments/assets/26e6329a-1bc6-4480-8e57-e9388e38dde9

## What you can do with it

- **Give every agent the same background.** [Connect](https://lobu.ai/connectors/) work apps, databases, webhooks, your browser and your Mac. Agents you allow can search all of it, with the source and time of each record.
- **Settle conflicting facts.** Jira says Tuesday and Slack says Thursday. Lobu keeps both, and a correction replaces the old value without erasing it. [Watch two agents agree on a launch date](https://youtu.be/0L3WC-KIVnY) (90 seconds).
- **Let agents act, within limits.** For each action, [choose](https://lobu.ai/guides/policies/) whether it runs, waits for your approval or is blocked.
- **Run work on a schedule or when something happens.** [Automations](https://lobu.ai/getting-started/automations/) can start from a time, a webhook or a new record, and continue after a restart.

## How it works

```mermaid
flowchart TD
    Sources["Connectors / webhooks / devices / APIs"] --> Log[("append-only event log")]
    Log -->|"resolve identities<br/>attach provenance"| Graph["context graph + ontology<br/>entities · relationships · segments · metrics<br/>current + history"]
    Graph -->|"query / subscribe"| Agents["ChatGPT · Claude · Codex · custom agents · specialists"]
    Agents -->|"sandbox + scoped tools / MCP<br/>policies + approvals"| Actions["actions on systems"]
    Actions -->|"action events"| Log
```

Everything that comes in is added to a log that is never overwritten. Lobu links those records to the people, companies and projects they mention. If your company needs its own definitions, such as what counts as a customer or how revenue is measured, you can write that [ontology](https://lobu.ai/ontology-for-ai-agents/) in `lobu.config.ts`, and every agent you allow gets the same definitions. See the [config reference](https://lobu.ai/reference/lobu-config/) and the [examples](examples).

## What is open source, and what leaves your machine

| Part | Source |
| --- | --- |
| Server, connectors, MCP endpoint, Automations, CLI and SDKs | In this repository, Apache-2.0 |
| Web UI | Private. Ships compiled with the CLI and the Docker image, free to use |
| [Lobu for Mac](https://github.com/lobu-ai/lobu/releases/latest/download/Lobu.dmg) and the [Chrome extension](https://chromewebstore.google.com/detail/lobu/jhgcecbdpnoehfnhpdfihlchjddapepi) | Private. Free to use, and optional |

A local install keeps its records in Postgres on your machine. Data leaves it when an agent, model provider or connector you set up uses it. An installed server also sends one anonymous ping a day with its version and rough usage counts, and no content. Set `DO_NOT_TRACK=1` to turn it off. [See exactly what is sent](docs/DOCKER.md#anonymous-usage-telemetry).

For apps you sign in to, connector code gets a temporary placeholder instead of your access token. Other settings, and connectors that run on your own device, [work differently](docs/SECURITY.md#credentials). Read the [security guide](https://lobu.ai/guides/security/) before you connect anything sensitive.

## Benchmarks

In our own single runs, Lobu scored 77.0% on LoCoMo, against 75.2% for plain SQLite full-text search and 64.1% for the next memory product. On LongMemEval Oracle, SQLite was slightly ahead, 87.4% to 87.2%. Lobu also sent more text to the model than some of the others. These tests measure finding facts in past conversations, not connecting sources, permissions or approvals. The [reports, code and caveats](https://github.com/lobu-ai/agent-memory-benchmark) are public.

## When something simpler is enough

If one app needs to remember its own chats, use a memory library or SQLite. If you only need to give an agent some tools, use an MCP gateway. Lobu is for when several agents or people need the same, current information. See the [comparisons](https://lobu.ai/getting-started/comparison/).

## Build on it

- [Teach your coding agent to build with Lobu](https://lobu.ai/getting-started/skills/): `npx skills add lobu-ai/lobu --skill lobu`
- [CLI](https://lobu.ai/reference/cli/) and [API](https://lobu.ai/reference/api-reference/) reference
- [Write a connector](https://lobu.ai/guides/author-a-connector/)
- [Chat with agents](https://lobu.ai/connectors/chat/) in Slack, Telegram, WhatsApp, Discord, Teams or Google Chat
- [Self-host with Docker](https://lobu.ai/deployment/docker/)

## Questions and contributing

Ask anything in [Discussions](https://github.com/lobu-ai/lobu/discussions), or open an [issue](https://github.com/lobu-ai/lobu/issues) if something breaks. Pull requests are welcome.
