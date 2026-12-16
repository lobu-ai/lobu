import { orgFromMcpUrl, resolveToolMcpUrl } from "./memory-auth.js";
import { printText } from "../../../internal/output.js";
import { mcpRpc } from "./mcp.js";

export interface HealthOptions {
  url?: string;
  org?: string;
  context?: string;
}

export async function checkMemoryHealth(
  opts: HealthOptions = {}
): Promise<void> {
  const endpoint = await resolveToolMcpUrl(opts);
  const result = (await mcpRpc(
    endpoint,
    "tools/list",
    {},
    { requireAuth: true }
  )) as { tools?: unknown[] } | undefined;
  const toolsCount = Array.isArray(result?.tools) ? result.tools.length : 0;

  printText("ok: true");
  printText(`mcpUrl: ${endpoint.url}`);
  printText(`org: ${endpoint.org || orgFromMcpUrl(endpoint.url) || "(none)"}`);
  printText(`tools: ${toolsCount}`);
}
