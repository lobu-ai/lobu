import type { HttpResponse, ZObject } from "zapier-platform-core";
import { mcpResource } from "./config.js";

const PROTOCOL_VERSION = "2025-06-18";
const CLIENT_INFO = { name: "lobu-zapier", version: "1.0.0" };

interface JsonRpcMessage {
  result?: unknown;
  error?: { code?: number; message?: string };
}

interface ToolResult {
  isError?: boolean;
  structuredContent?: unknown;
  content?: Array<{ type?: string; text?: string }>;
}

function readMessage(z: ZObject, response: HttpResponse): JsonRpcMessage {
  let message: unknown;
  try {
    // Slow responses start with whitespace heartbeats; JSON.parse skips them.
    message = JSON.parse(response.content);
  } catch {
    throw new z.errors.Error(
      `Lobu returned an unreadable response (HTTP ${response.status}).`,
      "invalid_response",
      response.status
    );
  }
  return (message ?? {}) as JsonRpcMessage;
}

function readResult(z: ZObject, response: HttpResponse): unknown {
  const message = readMessage(z, response);
  if (message.error || response.status >= 400) {
    throw new z.errors.Error(
      message.error?.message ?? `Lobu returned HTTP ${response.status}.`,
      "lobu_error",
      response.status
    );
  }
  return message.result;
}

function toolErrorText(result: ToolResult): string {
  const text = result.content
    ?.map((part) => part.text)
    .filter((part): part is string => typeof part === "string" && part !== "")
    .join("\n");
  return text || "Lobu could not complete the request.";
}

/**
 * Call one Lobu MCP tool over Streamable HTTP and return its structured
 * result. Lobu only accepts these OAuth tokens on its MCP endpoint, so every
 * operation goes through here: initialize, confirm, call, then close the
 * session. A 401 is turned into a token refresh by Zapier before this code
 * sees it.
 */
export async function callTool<T>(
  z: ZObject,
  name: string,
  args: Record<string, unknown>
): Promise<T> {
  const url = mcpResource();
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  const initialize = await z.request({
    url,
    method: "POST",
    headers,
    skipThrowForStatus: true,
    body: {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: CLIENT_INFO,
      },
    },
  });
  const session = readResult(z, initialize) as { protocolVersion?: string };
  const sessionId = initialize.getHeader("mcp-session-id");
  if (sessionId) headers["mcp-session-id"] = sessionId;
  headers["mcp-protocol-version"] = session.protocolVersion ?? PROTOCOL_VERSION;

  try {
    await z.request({
      url,
      method: "POST",
      headers,
      body: { jsonrpc: "2.0", method: "notifications/initialized" },
    });
    const response = await z.request({
      url,
      method: "POST",
      headers,
      skipThrowForStatus: true,
      body: {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name, arguments: args },
      },
    });
    const result = readResult(z, response) as ToolResult;
    if (result.isError) {
      throw new z.errors.Error(toolErrorText(result), "tool_error", 400);
    }
    return result.structuredContent as T;
  } finally {
    if (sessionId) {
      // Closing is a courtesy: Lobu expires idle sessions on its own, and a
      // failed close must not hide the call's own result or error.
      await z
        .request({ url, method: "DELETE", headers, skipThrowForStatus: true })
        .catch(() => undefined);
    }
  }
}

interface SdkScriptResult {
  return_value?: unknown;
  return_truncated?: unknown;
}

/**
 * Run a Lobu SDK script with values passed as JSON. `input` becomes a JSON
 * literal in the script, so callers never splice raw user text into code.
 */
export async function runScript<T>(
  z: ZObject,
  options: {
    tool: "query_sdk" | "run_sdk";
    title: string;
    input: Record<string, unknown>;
    body: string;
  }
): Promise<T> {
  const script = `export default async (ctx, client) => {
  const input = ${JSON.stringify(options.input)};
${options.body}
};`;
  const result = await callTool<SdkScriptResult>(z, options.tool, {
    title: options.title,
    script,
  });
  if (result?.return_truncated) {
    throw new z.errors.Error(
      "Lobu returned more data than Zapier can read in one step.",
      "result_truncated",
      413
    );
  }
  return result?.return_value as T;
}
