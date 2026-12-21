import { MCP_PROTOCOL_VERSION } from "@lobu/core";
import { VIEW_WORKSPACE_META_KEY } from "@lobu/core/contracts/tools/view-runtime";
import { toolApiOriginForMcpUrl } from "../../../internal/context.js";
import { extractApiError } from "../../../internal/http.js";
import { ApiError, ValidationError } from "./errors.js";
import {
  getUsableToken,
  type McpEndpoint,
  orgFromMcpUrl,
} from "./memory-auth.js";

const JSON_MCP_ACCEPT = "application/json";

function uniqueStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

function getMcpUrlCandidates(rawUrl: string): string[] {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return [rawUrl];
  }

  const candidates = [parsed.toString()];
  const hostname = parsed.hostname.toLowerCase();
  if (hostname === "localhost" || hostname === "::1" || hostname === "[::1]") {
    const ipv4 = new URL(parsed.toString());
    ipv4.hostname = "127.0.0.1";
    candidates.push(ipv4.toString());

    const dockerHost = new URL(parsed.toString());
    dockerHost.hostname = "host.docker.internal";
    candidates.push(dockerHost.toString());
  }

  return uniqueStrings(candidates);
}

function formatNetworkErrorMessage(
  error: unknown,
  triedUrls: string[]
): string {
  const baseMessage = error instanceof Error ? error.message : String(error);
  return `MCP fetch failed (${baseMessage}). Tried: ${triedUrls.join(", ")}`;
}

async function fetchMcpWithFallback(
  mcpUrl: string,
  init: RequestInit,
  exact = false
): Promise<{ response: Response; usedUrl: string }> {
  // A bound identifier must not be redirected or retried on any alternate host.
  const candidates = exact ? [mcpUrl] : getMcpUrlCandidates(mcpUrl);
  if (exact) init = { ...init, redirect: "error" };
  let lastError: unknown = null;

  for (const candidate of candidates) {
    try {
      const response = await fetch(candidate, init);
      return { response, usedUrl: candidate };
    } catch (error) {
      lastError = error;
    }
  }

  throw new Error(formatNetworkErrorMessage(lastError, candidates));
}

type JsonRpcError = { message: string; code: number };
type JsonRpcResponse<T = unknown> = {
  result?: T;
  error?: JsonRpcError;
};

interface McpRequest {
  endpoint: McpEndpoint;
  auth: Awaited<ReturnType<typeof getUsableToken>>;
  rawJson?: boolean;
}

async function mcpFetch(
  request: McpRequest,
  body: Record<string, unknown>,
  sessionId?: string,
  protocolVersion?: string
): Promise<{ data: JsonRpcResponse; usedUrl: string; response: Response }> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  const { endpoint, auth: tokenResult } = request;
  if (request.rawJson) headers["x-mcp-format"] = "json";
  if (tokenResult) {
    headers.Authorization = `Bearer ${tokenResult.token}`;
  }
  headers.Accept = JSON_MCP_ACCEPT;
  if (sessionId) {
    headers["mcp-session-id"] = sessionId;
    headers["MCP-Protocol-Version"] = protocolVersion ?? MCP_PROTOCOL_VERSION;
  }

  const { response: res, usedUrl } = await fetchMcpWithFallback(
    endpoint.url,
    {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    },
    endpoint.source === "binding"
  );

  if (!res.ok) {
    const authContext = tokenResult
      ? ` using context "${tokenResult.contextName}"`
      : " without an access token";
    const hint =
      res.status === 401
        ? `${authContext}. Try --context <name> or run \`lobu context use <name>\`.`
        : authContext;
    throw new ApiError(
      `MCP request failed via ${usedUrl}: ${res.status} ${res.statusText}${hint}`,
      res.status
    );
  }

  const raw = await res.text();
  const data = raw.length > 0 ? (JSON.parse(raw) as JsonRpcResponse) : {};
  return { data, usedUrl, response: res };
}

async function initializeMcpSession(
  request: McpRequest
): Promise<{ sessionId: string; protocolVersion: string; usedUrl: string }> {
  const { data, usedUrl, response } = await mcpFetch(request, {
    jsonrpc: "2.0",
    id: "__init__",
    method: "initialize",
    params: {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "lobu-memory", version: "1.0.0" },
    },
  });

  if (data.error) {
    throw new ApiError(
      `MCP error: ${data.error.message} (code ${data.error.code})`
    );
  }

  const sessionId = response.headers.get("mcp-session-id");
  if (!sessionId) {
    throw new ApiError(
      `MCP initialize via ${usedUrl} did not return an mcp-session-id header`
    );
  }

  const protocolVersion = (
    data.result as { protocolVersion?: unknown } | undefined
  )?.protocolVersion;
  if (typeof protocolVersion !== "string" || protocolVersion.length === 0) {
    throw new ApiError(
      `MCP initialize via ${usedUrl} did not return a protocolVersion`
    );
  }

  await mcpFetch(
    request,
    {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    },
    sessionId,
    protocolVersion
  );

  return { sessionId, protocolVersion, usedUrl };
}

export async function mcpRpc(
  endpoint: McpEndpoint,
  method: string,
  params: Record<string, unknown> = {},
  options: { rawJson?: boolean; requireAuth?: boolean } = {}
) {
  const auth = await getUsableToken(
    endpoint.url,
    endpoint.context,
    endpoint.source === "binding"
  );
  if (!auth && options.requireAuth)
    throw new ValidationError("Not logged in. Run: lobu login");
  const request = { endpoint, auth, rawJson: options.rawJson };
  const { sessionId, protocolVersion } = await initializeMcpSession(request);
  // A bare resource can have several grants. The gateway resolves this hint
  // against live membership for one call, without rewriting the audience.
  if (
    endpoint.source === "binding" &&
    endpoint.org &&
    !orgFromMcpUrl(endpoint.url) &&
    method === "tools/call"
  ) {
    params = { ...params, _meta: { [VIEW_WORKSPACE_META_KEY]: endpoint.org } };
  }
  const { data } = await mcpFetch(
    request,
    { jsonrpc: "2.0", id: 1, method, params },
    sessionId,
    protocolVersion
  );

  if (data.error) {
    throw new ApiError(
      `MCP error: ${data.error.message} (code ${data.error.code})`
    );
  }

  return data.result;
}

/**
 * Shared REST-proxy call against `{tool API origin}/api/{orgSlug}/{path}`, reusing the
 * same auth resolution and localhost/docker-host fallback as `mcpRpc`. Returns
 * the raw handler result as parsed JSON (no MCP envelope). Throws `ApiError` on
 * non-2xx, surfacing the server's `{ error }` message when present.
 *
 * `restToolCall` is a thin POST wrapper used by the CLI call path.
 */
async function restCall<T>(
  mcpUrl: string,
  path: string,
  opts: {
    method: "GET" | "POST";
    body?: Record<string, unknown>;
    failureLabel: string;
    noOrgMessage: (mcpUrl: string) => string;
  },
  contextName?: string
): Promise<T> {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const tokenResult = await getUsableToken(mcpUrl, contextName);
  if (tokenResult) {
    headers.Authorization = `Bearer ${tokenResult.token}`;
  }

  // Prefer the org slug pinned in the URL (`/mcp/{slug}`). Fall back to the
  // session's bound org so callers using a bare `/mcp` URL still resolve.
  const orgSlug = orgFromMcpUrl(mcpUrl) ?? tokenResult?.session.org ?? null;
  if (!orgSlug) {
    throw new ApiError(opts.noOrgMessage(mcpUrl));
  }

  const endpoint = `${toolApiOriginForMcpUrl(mcpUrl)}/api/${orgSlug}/${path}`;

  const { response: res, usedUrl } = await fetchMcpWithFallback(endpoint, {
    method: opts.method,
    headers,
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });

  const raw = await res.text();
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    if (raw) {
      try {
        message = extractApiError(
          JSON.parse(raw),
          res.status,
          res.statusText
        ).message;
      } catch {
        message = raw;
      }
    }
    const authContext = tokenResult
      ? ` using context "${tokenResult.contextName}"`
      : " without an access token";
    const hint =
      res.status === 401
        ? `${authContext}. Try --context <name> or run \`lobu context use <name>\`.`
        : authContext;
    throw new ApiError(
      `${opts.failureLabel} failed via ${usedUrl}: ${message}${hint}`,
      res.status
    );
  }

  return (raw.length > 0 ? JSON.parse(raw) : {}) as T;
}

/**
 * Call a Lobu memory tool over the REST proxy at `POST /api/{orgSlug}/{toolName}`.
 */
export function restToolCall<T = unknown>(
  mcpUrl: string,
  toolName: string,
  args: Record<string, unknown>,
  contextName?: string
): Promise<T> {
  return restCall<T>(
    mcpUrl,
    toolName,
    {
      method: "POST",
      body: args,
      failureLabel: toolName,
      noOrgMessage: (url) =>
        `Cannot call ${toolName}: no org slug on MCP URL ${url}. Use --org or run: lobu memory org set <org>`,
    },
    contextName
  );
}
