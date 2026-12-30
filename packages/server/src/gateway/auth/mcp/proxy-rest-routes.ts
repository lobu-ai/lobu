import { createLogger } from "@lobu/core";
import { TURN_INPUT_RUN_HEADER } from "@lobu/core/agent-tooling";
import type { Context } from "hono";
import {
	McpTransportError,
	parseJsonRpcResponse,
} from "../../../mcp-proxy/http-response.js";
import type { McpProxy } from "./proxy.js";
import {
	authenticateRequest,
	captureMcpTool,
	buildSessionKey,
	computeScopeKey,
	getRequestBodyAsText,
	type JsonRpcResponse,
	recordAgentTurnToolCall,
	runWithWorkerOrgContext,
	upstreamJsonRpcRequest,
} from "./proxy-shared.js";
import {
	McpUpstreamRefusal,
	readUpstreamRefusal,
	ssrfBlockResponse,
	upstreamErrorMessage,
} from "./proxy-upstream.js";
import type { McpTool } from "./tool-cache.js";
import { routeFailure } from "../../../diagnostics.js";

const logger = createLogger("mcp-proxy");

export async function handleListTools(
	proxy: McpProxy,
	c: Context,
): Promise<Response> {
	const mcpId = c.req.param("mcpId");
	if (!mcpId) return c.json({ error: "Missing MCP server id" }, 400);
	const auth = await authenticateRequest(c);
	if (!auth) return c.json({ error: "Invalid authentication token" }, 401);
	if (!auth.tokenData.organizationId) {
		return c.json({ error: "Worker token missing organizationId" }, 401);
	}

	return runWithWorkerOrgContext(auth.tokenData, () =>
		handleListToolsAuthenticated(proxy, c, auth, mcpId),
	);
}

async function handleListToolsAuthenticated(
	proxy: McpProxy,
	c: Context,
	auth: NonNullable<Awaited<ReturnType<typeof authenticateRequest>>>,
	mcpId: string,
): Promise<Response> {
	const agentId = auth.tokenData.agentId || auth.tokenData.userId;
	const requesterUserId = auth.tokenData.userId;
	if (!agentId || !requesterUserId) {
		return c.json({ error: "Invalid authentication token" }, 401);
	}
	const httpServer = await proxy.configService.getHttpServer(mcpId, agentId, auth.tokenData.organizationId);
	if (!httpServer) {
		return c.json({ error: `MCP server '${mcpId}' not found` }, 404);
	}

	// The curl-facing introspection endpoint must surface a hard SSRF block as
	// 403 — fetchToolsForMcp fails soft for agent-boot discovery and would
	// otherwise drain the blocked response and return an empty 200.
	const ssrfBlock = await ssrfBlockResponse(httpServer, mcpId, agentId);
	if (ssrfBlock) return ssrfBlock;

	try {
		const { tools, instructions } = await proxy.fetchToolsForMcp(
			mcpId,
			agentId,
			auth.tokenData,
			httpServer.internal === true ? auth.token : undefined,
			{ surfaceErrors: true, callerSignal: c.req.raw.signal },
		);
		return c.json({ tools, instructions });
	} catch (error) {
		throw routeFailure(c, c.json(
			{
				error: `Failed to connect to MCP '${mcpId}': ${error instanceof Error ? error.message : "Unknown error"}`,
			},
			502,
		), error, "Failed to list tools", { mcpId });
	}
}

export async function handleCallTool(
	proxy: McpProxy,
	c: Context,
): Promise<Response> {
	const mcpId = c.req.param("mcpId");
	const toolName = c.req.param("toolName");
	if (!mcpId || !toolName) {
		return c.json({ error: "Missing MCP server id or tool name" }, 400);
	}
	const auth = await authenticateRequest(c);
	if (!auth) return c.json({ error: "Invalid authentication token" }, 401);
	const { organizationId } = auth.tokenData;
	if (!organizationId) {
		return c.json({ error: "Worker token missing organizationId" }, 401);
	}

	return runWithWorkerOrgContext(auth.tokenData, () =>
		handleCallToolAuthenticated(proxy, c, auth, organizationId, mcpId, toolName),
	);
}

async function handleCallToolAuthenticated(
	proxy: McpProxy,
	c: Context,
	auth: NonNullable<Awaited<ReturnType<typeof authenticateRequest>>>,
	organizationId: string,
	mcpId: string,
	toolName: string,
): Promise<Response> {
	const agentId = auth.tokenData.agentId || auth.tokenData.userId;
	const requesterUserId = auth.tokenData.userId;
	if (!agentId || !requesterUserId) {
		return c.json({ error: "Invalid authentication token" }, 401);
	}
	const httpServer = await proxy.configService.getHttpServer(mcpId, agentId, auth.tokenData.organizationId);
	if (!httpServer) {
		return c.json({ error: `MCP server '${mcpId}' not found` }, 404);
	}
	const scopeKey = computeScopeKey(requesterUserId, auth.tokenData);

	// Parse the body before guardrail evaluation.
	let toolArguments: Record<string, unknown> = {};
	try {
		const body = await getRequestBodyAsText(c);
		if (body) {
			toolArguments = JSON.parse(body);
		}
	} catch (error) {
		if (error instanceof McpTransportError && error.kind === "oversized_request") {
			return c.json({ error: "Request body too large" }, 413);
		}
		return c.json({ error: "Invalid JSON body" }, 400);
	}

	if (auth.tokenData.executionMode === "capture" && !httpServer.internal) {
		return c.json(await captureMcpTool(auth.tokenData, mcpId, toolName, toolArguments));
	}

	// Pre-tool guardrails — same enforcement as the JSON-RPC path so this REST
	// entrypoint can't bypass the stage. Operation handlers own authorization.
	if (
		await proxy.runPreToolGuardrails(
			agentId,
			{ ...auth.tokenData, organizationId },
			toolName,
			toolArguments,
			mcpId,
		)
	) {
		return c.json({
			content: [{ type: "text", text: "Tool call blocked by policy." }],
			isError: true,
		});
	}
	// Recorded before it can act, so a dead turn that made this call is never
	// re-run (`recordAgentTurnToolCall`).
	const refused = await recordAgentTurnToolCall(
		auth.tokenData,
		httpServer,
		toolName,
		proxy.isReadOnlyLobuTool,
	);
	if (refused) {
		return c.json({ content: [], isError: true, error: refused.error }, refused.status);
	}
	try {
		const sessionKey = buildSessionKey(agentId, mcpId, scopeKey);
		if (!proxy.upstream.getSession(sessionKey)) {
			await proxy.upstream.reinitializeSession(
				httpServer,
				agentId,
				mcpId,
				scopeKey,
				auth.token,
				c.req.raw.signal,
			);
		}

		const jsonRpcBody = upstreamJsonRpcRequest("tools/call", {
			name: toolName,
			arguments: toolArguments,
		});

		// Forward the caller's `x-mcp-format` opt-in so internal MCPs (the
		// embedded lobu-memory server) can return raw JSON instead of formatted
		// markdown. The worker uses this for retrieval tools to surface
		// structured `result_summary` (event ids + snippet text) through the
		// `tool_use` SSE event.
		const callerFormat = c.req.header("x-mcp-format");
		// The steered input a turn's call answers rides only to the embedded
		// MCP, which verifies it against the turn's stored inputs. Never
		// forwarded to a third-party server.
		const turnInputRun = httpServer.internal ? c.req.header(TURN_INPUT_RUN_HEADER) : undefined;
		const extraHeaders =
			callerFormat || turnInputRun !== undefined
				? {
						...(callerFormat ? { "x-mcp-format": callerFormat } : {}),
						...(turnInputRun !== undefined ? { [TURN_INPUT_RUN_HEADER]: turnInputRun } : {}),
					}
				: undefined;

		const response = await proxy.upstream.sendUpstreamRequest(
			httpServer,
			agentId,
			mcpId,
			"POST",
			jsonRpcBody,
			scopeKey,
			auth.token,
			extraHeaders,
			c.req.raw.signal,
			false,
		);

		const refusal = await readUpstreamRefusal(response, mcpId);
		if (refusal) throw refusal;

		const data = (await parseJsonRpcResponse(response)) as JsonRpcResponse;

		if (data?.error) {
			const errorMsg = upstreamErrorMessage(data) ?? "Upstream error";
			logger.error("Upstream returned JSON-RPC error on tool call", {
				mcpId,
				toolName,
				error: data.error,
			});

			return c.json(
				{
					content: [],
					isError: true,
					error: errorMsg,
				},
				502,
			);
		}

		const result = data?.result || {};
		return c.json({
			content: result.content || [],
			isError: result.isError || false,
		});
	} catch (error) {
		// The upstream refused the caller or request (on the handshake or the
		// call itself), so the gateway did not fail: keep the upstream status,
		// as the JSON-RPC forward path does. 502 stays reserved for an upstream
		// that failed or answered unusably.
		if (error instanceof McpUpstreamRefusal) {
			logger.warn("Upstream refused tool call", {
				mcpId,
				toolName,
				status: error.status,
				error: error.message,
			});
			return c.json(
				{ content: [], isError: true, error: error.message },
				error.status,
			);
		}
		throw routeFailure(c, c.json(
			{
				content: [],
				isError: true,
				error: `Failed to connect to MCP '${mcpId}': ${error instanceof Error ? error.message : "Unknown error"}`,
			},
			502,
		), error, "Failed to call tool", { mcpId, toolName });
	}
}

export async function handleListAllTools(
	proxy: McpProxy,
	c: Context,
): Promise<Response> {
	const auth = await authenticateRequest(c);
	if (!auth) return c.json({ error: "Invalid authentication token" }, 401);
	if (!auth.tokenData.organizationId) {
		return c.json({ error: "Worker token missing organizationId" }, 401);
	}

	return runWithWorkerOrgContext(auth.tokenData, () =>
		handleListAllToolsAuthenticated(proxy, c, auth),
	);
}

async function handleListAllToolsAuthenticated(
	proxy: McpProxy,
	c: Context,
	auth: NonNullable<Awaited<ReturnType<typeof authenticateRequest>>>,
): Promise<Response> {
	const agentId = auth.tokenData.agentId || auth.tokenData.userId;

	const allHttpServers = await proxy.configService.getAllHttpServers(agentId, auth.tokenData.organizationId);
	const allMcpIds = Array.from(allHttpServers.keys());

	const mcpServers: Record<string, { tools: McpTool[] }> = {};

	// Fetch tools in parallel, tolerate failures
	const results = await Promise.allSettled(
		allMcpIds.map(async (mcpId) => {
			const { tools } = await proxy.fetchToolsForMcp(
				mcpId,
				agentId,
				auth.tokenData,
				auth.token,
				{ callerSignal: c.req.raw.signal },
			);
			return { mcpId, tools };
		}),
	);

	for (const result of results) {
		if (result.status === "fulfilled" && result.value.tools.length > 0) {
			mcpServers[result.value.mcpId] = { tools: result.value.tools };
		}
	}

	return c.json({ mcpServers });
}
