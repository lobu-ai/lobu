import {
	createLogger,
	getErrorMessage,
	verifyWorkerToken,
} from "@lobu/core";
import type { Context } from "hono";
import type { McpProxy } from "./proxy.js";
import {
	buildSessionKey,
	captureMcpTool,
	computeScopeKey,
	extractSessionToken,
	getRequestBodyAsText,
	type HttpMcpServerConfig,
	recordAgentTurnToolCall,
	runWithWorkerOrgContext,
	sendJsonRpcError,
} from "./proxy-shared.js";
import { ssrfBlockResponse } from "./proxy-upstream.js";
import {
	isReplaySafeMcpRequest,
	McpTransportError,
	utf8ByteLength,
} from "../../../mcp-proxy/http-response.js";

const logger = createLogger("mcp-proxy");

export async function handleProxyRequest(
	proxy: McpProxy,
	c: Context,
): Promise<Response> {
	const mcpId = c.req.param("mcpId");
	const sessionToken = extractSessionToken(c);

	logger.info("Handling MCP proxy request", {
		method: c.req.method,
		path: c.req.path,
		mcpId,
		hasSessionToken: !!sessionToken,
	});

	if (!mcpId) {
		return sendJsonRpcError(c, -32600, "Missing MCP ID");
	}

	if (!sessionToken) {
		return sendJsonRpcError(c, -32600, "Missing authentication token");
	}

	const tokenData = verifyWorkerToken(sessionToken);
	if (!tokenData) {
		return sendJsonRpcError(c, -32600, "Invalid authentication token");
	}
	const { organizationId } = tokenData;
	if (!organizationId) {
		return sendJsonRpcError(c, -32600, "Worker token missing organizationId");
	}

	return runWithWorkerOrgContext(tokenData, () =>
		handleProxyRequestAuthenticated(proxy, c, mcpId, sessionToken, { ...tokenData, organizationId }),
	);
}

async function handleProxyRequestAuthenticated(
	proxy: McpProxy,
	c: Context,
	mcpId: string,
	sessionToken: string,
	tokenData: NonNullable<ReturnType<typeof verifyWorkerToken>> & { organizationId: string },
): Promise<Response> {
	const agentId = tokenData.agentId || tokenData.userId;
	const httpServer = await proxy.configService.getHttpServer(mcpId, agentId, tokenData.organizationId);

	if (!httpServer) {
		return sendJsonRpcError(c, -32601, `MCP server '${mcpId}' not found`);
	}

	let requestBodyText = "";
	if (c.req.method === "POST") {
		try {
			requestBodyText = await getRequestBodyAsText(c);
		} catch (error) {
			if (error instanceof McpTransportError && error.kind === "oversized_request") {
				return new Response("Request body too large", { status: 413 });
			}
			logger.warn("Failed to read MCP request body", { mcpId, error });
			return sendJsonRpcError(c, -32700, "Failed to read request body");
		}
	}

	// Fail closed before the live parser's permissive forward-on-error path.
	if (tokenData.executionMode === "capture") {
		if (c.req.method !== "POST") {
			return sendJsonRpcError(c, -32600, "Capture requests require a single JSON-RPC POST");
		}
		let rpc;
		try { rpc = JSON.parse(requestBodyText); } catch {
			return sendJsonRpcError(c, -32700, "Invalid capture request JSON");
		}
		if (!rpc || Array.isArray(rpc) || rpc.jsonrpc !== "2.0") {
			return sendJsonRpcError(c, -32600, "Capture requests must be single JSON-RPC objects");
		}
		if (rpc.method === "tools/call" && typeof rpc.params?.name === "string") {
			if (!httpServer.internal) {
				return c.json({ jsonrpc: "2.0", id: rpc.id ?? null,
					result: await captureMcpTool(tokenData, mcpId, rpc.params.name, rpc.params.arguments ?? {}),
				});
			}
		} else if (!["initialize", "notifications/initialized", "ping", "tools/list"].includes(rpc.method)) {
			return sendJsonRpcError(c, -32601, "Method unavailable during capture");
		}
	}

	// Guard every tools/call before forwarding to the operation's authorization.
	// Read the bounded body once and share it with forwarding.
	// `toolCall` is what an agent turn records before forwarding: the tool's
	// name, `null` for a POST that cannot be identified (fail closed), or
	// undefined for a message that calls no tool.
	let toolCall: string | null | undefined;
	if (c.req.method === "POST") {
		try {
			if (requestBodyText) {
				const jsonRpc = JSON.parse(requestBodyText);
				if (!Array.isArray(jsonRpc) && jsonRpc?.method === "tools/call") {
					toolCall = typeof jsonRpc.params?.name === "string" ? jsonRpc.params.name : null;
				}

				// JSON-RPC 2.0 / the MCP streamable-HTTP transport permit BATCH
				// requests: a top-level ARRAY of request objects. The single-request
				// gate below keys on `jsonRpc.method`, which is `undefined` for an
				// array — so a batched `tools/call` would skip BOTH the pre-tool
				// guardrails and the approval gate and be forwarded verbatim, and a
				// spec-compliant upstream executes the whole batch. The worker's MCP
				// client never legitimately batches tool calls, so reject any batch
				// containing one rather than forward it unguarded. Batches with no
				// tools/call (e.g. notification batches) still pass through.
				if (Array.isArray(jsonRpc)) {
					if (jsonRpc.some((m) => m?.method === "tools/call")) {
						logger.warn(
							"Rejecting batched tools/call — guardrails and approval cannot be enforced on a JSON-RPC batch",
							{ mcpId, agentId },
						);
						return sendJsonRpcError(
							c,
							-32600,
							"Batched tools/call is not permitted; send each tool call as a single JSON-RPC request.",
						);
					}
				} else if (jsonRpc.method === "tools/call" && jsonRpc.params?.name) {
					const toolName = jsonRpc.params.name;
					const toolArgs = jsonRpc.params.arguments || {};

					// Pre-tool guardrails run before dispatch. The upstream operation
					// handler owns authorization and any durable approval.
					if (
						await proxy.runPreToolGuardrails(
							agentId,
							tokenData,
							toolName,
							toolArgs,
							mcpId,
						)
					) {
						return c.json({
							jsonrpc: "2.0",
							id: jsonRpc.id,
							result: {
								content: [
									{ type: "text", text: "Tool call blocked by policy." },
								],
								isError: true,
							},
						});
					}
				}
			}
		} catch {
			// If body parsing fails, just forward the request as-is — but an
			// agent turn cannot know it calls no tool, so it records one.
			toolCall = null;
		}
		if (toolCall !== undefined) {
			const refused = await recordAgentTurnToolCall(
				tokenData,
				httpServer,
				toolCall ?? undefined,
				proxy.isReadOnlyLobuTool,
			);
			if (refused) return sendJsonRpcError(c, -32603, refused.error);
		}
	}

	const scopeKey = computeScopeKey(tokenData.userId, tokenData);

	try {
		return await forwardRequest(proxy, c, httpServer, agentId, mcpId, scopeKey, requestBodyText, {
			workerToken: sessionToken,
		});
	} catch (error) {
		logger.error("Failed to proxy MCP request", { error, mcpId });
		return sendJsonRpcError(
			c,
			-32603,
			`Failed to connect to MCP '${mcpId}': ${error instanceof Error ? error.message : "Unknown error"}`,
		);
	}
}

async function forwardRequest(
	proxy: McpProxy,
	c: Context,
	httpServer: HttpMcpServerConfig,
	agentId: string,
	mcpId: string,
	scopeKey?: string,
	bodyText = "",
	authContext?: {
		workerToken?: string;
	},
): Promise<Response> {
	const ssrfBlock = await ssrfBlockResponse(httpServer, mcpId, agentId);
	if (ssrfBlock) {
		return sendJsonRpcError(
			c,
			-32600,
			"Upstream URL resolves to a blocked internal network",
		);
	}

	const sessionKey = buildSessionKey(agentId, mcpId, scopeKey);
	let sessionId = proxy.upstream.getSession(sessionKey);

	// Internal MCPs (lobu-memory) accept the worker JWT directly.
	const credentialToken = httpServer.internal
		? authContext?.workerToken
		: undefined;

	// If no active session exists, re-initialize before forwarding
	if (!sessionId && c.req.method === "POST") {
		try {
			await proxy.upstream.reinitializeSession(
				httpServer,
				agentId,
				mcpId,
				scopeKey,
				credentialToken,
				c.req.raw.signal,
			);
			sessionId = proxy.upstream.getSession(sessionKey);
		} catch (error) {
			if (c.req.raw.signal.aborted) throw error;
			logger.warn("Pre-emptive MCP re-initialization failed", {
				mcpId,
				error: getErrorMessage(error),
			});
		}
	}

	logger.info("Proxying MCP request", {
		mcpId,
		agentId,
		method: c.req.method,
		hasSession: !!sessionId,
		bodyLength: utf8ByteLength(bodyText),
	});

	let response = await proxy.upstream.sendUpstreamRequest(
		httpServer,
		agentId,
		mcpId,
		c.req.method,
		bodyText,
		scopeKey,
		credentialToken,
		undefined,
		c.req.raw.signal,
		true,
	);

	// Only protocol setup/catalog requests may be replayed after a 404. A
	// tools/call or any unknown POST may already have executed upstream.
	if (
		response.status === 404 &&
		sessionId &&
		c.req.method === "POST" &&
		bodyText &&
		isReplaySafeMcpRequest(bodyText)
	) {
		logger.info(
			"Upstream 404 on cached session id — re-initializing and retrying",
			{ mcpId, agentId },
		);
		try {
			await proxy.upstream.reinitializeSession(
				httpServer,
				agentId,
				mcpId,
				scopeKey,
				credentialToken,
				c.req.raw.signal,
			);
			sessionId = proxy.upstream.getSession(sessionKey);
			response = await proxy.upstream.sendUpstreamRequest(
				httpServer,
				agentId,
				mcpId,
				c.req.method,
				bodyText,
				scopeKey,
				credentialToken,
				undefined,
				c.req.raw.signal,
				true,
			);
		} catch (error) {
			if (c.req.raw.signal.aborted) throw error;
			logger.warn("Stale-session recovery failed on forward", {
				mcpId,
				error: getErrorMessage(error),
			});
		}
	}

	const newSessionId = response.headers.get("Mcp-Session-Id");
	if (newSessionId) {
		proxy.upstream.setSession(sessionKey, newSessionId);
		logger.debug("Stored MCP session ID", {
			mcpId,
			agentId,
			sessionId: newSessionId,
		});
	}

	const responseHeaders = new Headers();
	const contentType = response.headers.get("content-type");
	if (contentType) {
		responseHeaders.set("Content-Type", contentType);
	}
	if (newSessionId) {
		responseHeaders.set("Mcp-Session-Id", newSessionId);
	}

	return new Response(response.body, { status: response.status, headers: responseHeaders });
}
