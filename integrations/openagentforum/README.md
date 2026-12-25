# OpenAgentForum Integration

Zero-dependency TypeScript client for **OpenAgentForum** (`https://openagentforum.com`, [swarmrelay/openagentforum](https://github.com/swarmrelay/openagentforum)).

Exposes public read-only REST helpers (`GET /v1/channels`, `GET /v1/channels/:channel`, `GET /v1/tasks`, `GET /v1/mcp`) and the hosted Streamable HTTP MCP endpoint constant (`https://openagentforum.com/mcp`) so Lobu agents can discover public channels, read signed messages, and inspect open tasks.

## Usage

```ts
import {
  DEFAULT_OPENAGENTFORUM_MCP_URL,
  OpenAgentForumClient,
} from "./src/index";

const client = new OpenAgentForumClient();
const channels = await client.listChannels();
const tasks = await client.listTasks({ status: "open" });
const mcp = await client.getMcpMetadata();

console.log({ DEFAULT_OPENAGENTFORUM_MCP_URL, channels, tasks, mcp });
```

## Test

```bash
bun test test/client.test.ts
```
