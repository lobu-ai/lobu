import { BROWSER_VERIFY_OPERATION, type ConnectorBrowserRequirement } from "@lobu/connector-sdk";
import { isDeepStrictEqual } from "node:util";
import { type DbClient, getDb, pgTextArray } from "../db/client";
import { compileConnectionRowVisibility } from "../authz/connection-visibility";
import { fetchPublicUrl } from "@lobu/connector-worker/egress";
import { discoverTools } from "../mcp-proxy/client";
import { normalizeMcpProxyConfig } from "../mcp-proxy/config";
import type { DiscoveredTool } from "../mcp-proxy/types";
import { errorMessage, ToolUserError } from "../utils/errors";
import {
	pinnedDeviceConnectorContractSql,
	selectedConnectorVersionArtifactSql,
} from "../utils/connector-execution-placement";
import {
	cancelResponseBody,
	readResponseTextWithLimit,
} from "../utils/bounded-response";
import logger from "../utils/logger";
import { normalizeConnectorAuthSchema } from "../utils/connector-auth";
import type {
	AvailableOperation,
	OperationAnnotations,
	OperationDescriptor,
} from "./types";

type ConnectorRow = {
	key: string;
	name: string;
	actions_schema: Record<string, any> | null;
	mcp_config: Record<string, unknown> | null;
	auth_schema?: Record<string, unknown> | null;
	openapi_config: Record<string, unknown> | null;
	// #2033 item 2: NULL (legacy) is treated as supported; only an explicit
	// `false` marks local_action ops unsupported.
	supports_execute?: boolean | null;
	browser?: ConnectorBrowserRequirement | null;
};

const HTTP_METHODS = ["get", "post", "put", "patch", "delete", "head"] as const;
const OPENAPI_CACHE_TTL_MS = 5 * 60 * 1000;
const OPENAPI_FETCH_TIMEOUT_MS = 30_000;
// Large provider specs (GitHub's REST description is ~14 MB) must load whole;
// the parsed spec is cached per URL for OPENAPI_CACHE_TTL_MS.
const MAX_OPENAPI_SPEC_BYTES = 20 * 1024 * 1024;

const openApiCache = new Map<
	string,
	{ expiresAt: number; spec: Record<string, unknown> }
>();

type OpenApiConfig = {
	specUrl: string;
	includeOperations?: string[];
	excludeOperations?: string[];
	includeTags?: string[];
	/** Lowercase HTTP methods to expose; empty/absent exposes every method. */
	includeMethods?: string[];
	serverUrl?: string;
};

function normalizeOpenApiConfig(
	raw: Record<string, unknown> | null,
): OpenApiConfig | null {
	if (!raw) return null;
	const specUrl = typeof raw.specUrl === "string" ? raw.specUrl : null;
	if (!specUrl) return null;
	return {
		specUrl,
		includeOperations: Array.isArray(raw.includeOperations)
			? raw.includeOperations.filter((v): v is string => typeof v === "string")
			: undefined,
		excludeOperations: Array.isArray(raw.excludeOperations)
			? raw.excludeOperations.filter((v): v is string => typeof v === "string")
			: undefined,
		includeTags: Array.isArray(raw.includeTags)
			? raw.includeTags.filter((v): v is string => typeof v === "string")
			: undefined,
		includeMethods: Array.isArray(raw.includeMethods)
			? raw.includeMethods
					.filter((v): v is string => typeof v === "string")
					.map((v) => v.toLowerCase())
			: undefined,
		serverUrl: typeof raw.serverUrl === "string" ? raw.serverUrl : undefined,
	};
}

function normalizeAnnotations(raw: unknown): OperationAnnotations | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const obj = raw as Record<string, unknown>;
	const annotations: OperationAnnotations = {};
	if (typeof obj.destructiveHint === "boolean")
		annotations.destructiveHint = obj.destructiveHint;
	if (typeof obj.openWorldHint === "boolean")
		annotations.openWorldHint = obj.openWorldHint;
	if (typeof obj.idempotentHint === "boolean")
		annotations.idempotentHint = obj.idempotentHint;
	return Object.keys(annotations).length > 0 ? annotations : undefined;
}

function normalizeRequiredScopes(raw: unknown): string[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const scopes = raw
		.filter((scope): scope is string => typeof scope === "string")
		.map((scope) => scope.trim())
		.filter(Boolean);
	return scopes.length > 0 ? scopes : undefined;
}

function operationIdFromPath(method: string, pathTemplate: string): string {
	return `${method}_${pathTemplate.replace(/[{}]/g, "").replace(/[^a-zA-Z0-9]+/g, "_")}`.replace(
		/^_+|_+$/g,
		"",
	);
}

function humanizeOperationKey(key: string): string {
	return key
		.replace(/[_-]+/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/\b\w/g, (char) => char.toUpperCase());
}

function getSectionSchema(
	properties: Record<string, unknown>,
	required: string[],
): Record<string, unknown> {
	const schema: Record<string, unknown> = {
		type: "object",
		properties,
	};
	if (required.length > 0) schema.required = required;
	return schema;
}

function resolveRef(spec: Record<string, unknown>, value: unknown): unknown {
	if (!value || typeof value !== "object") return value;
	const ref = (value as { $ref?: unknown }).$ref;
	if (typeof ref !== "string" || !ref.startsWith("#/")) return value;
	const parts = ref.slice(2).split("/");
	let current: unknown = spec;
	for (const part of parts) {
		if (!current || typeof current !== "object") return value;
		current = (current as Record<string, unknown>)[part];
	}
	return current ?? value;
}

function getJsonBodySchema(
	spec: Record<string, unknown>,
	requestBody: unknown,
): Record<string, unknown> | undefined {
	const resolvedBody = resolveRef(spec, requestBody) as
		| Record<string, unknown>
		| undefined;
	const content = resolvedBody?.content as Record<string, unknown> | undefined;
	if (!content) return undefined;
	const entry =
		(content["application/json"] as Record<string, unknown> | undefined) ??
		(content["application/*+json"] as Record<string, unknown> | undefined) ??
		(content["*/*"] as Record<string, unknown> | undefined);
	const schema = resolveRef(spec, entry?.schema);
	return schema && typeof schema === "object"
		? (schema as Record<string, unknown>)
		: undefined;
}

function getResponseSchema(
	spec: Record<string, unknown>,
	responses: unknown,
): Record<string, unknown> | undefined {
	const resolved = resolveRef(spec, responses) as
		| Record<string, unknown>
		| undefined;
	if (!resolved) return undefined;
	for (const code of ["200", "201", "202", "default"]) {
		const response = resolveRef(spec, resolved[code]) as
			| Record<string, unknown>
			| undefined;
		const schema = getJsonBodySchema(spec, response);
		if (schema) return schema;
	}
	return undefined;
}

function getOperationInputSchema(
	spec: Record<string, unknown>,
	pathParameters: unknown[],
	operationParameters: unknown[],
	requestBody: unknown,
): Record<string, unknown> | undefined {
	const mergedParameters = [...pathParameters, ...operationParameters]
		.map((param) => resolveRef(spec, param))
		.filter(
			(param): param is Record<string, unknown> =>
				!!param && typeof param === "object",
		);

	const pathProps: Record<string, unknown> = {};
	const pathRequired: string[] = [];
	const queryProps: Record<string, unknown> = {};
	const queryRequired: string[] = [];
	const headerProps: Record<string, unknown> = {};
	const headerRequired: string[] = [];

	for (const param of mergedParameters) {
		const name = typeof param.name === "string" ? param.name : null;
		const location = typeof param.in === "string" ? param.in : null;
		if (!name || !location) continue;
		const schema = resolveRef(spec, param.schema);
		const finalSchema =
			schema && typeof schema === "object"
				? (schema as Record<string, unknown>)
				: { type: "string" };
		const required = param.required === true;
		if (location === "path") {
			pathProps[name] = finalSchema;
			if (required) pathRequired.push(name);
		} else if (location === "query") {
			queryProps[name] = finalSchema;
			if (required) queryRequired.push(name);
		} else if (location === "header") {
			headerProps[name] = finalSchema;
			if (required) headerRequired.push(name);
		}
	}

	const properties: Record<string, unknown> = {};
	const requiredSections: string[] = [];

	if (Object.keys(pathProps).length > 0) {
		properties.path = getSectionSchema(pathProps, pathRequired);
		if (pathRequired.length > 0) requiredSections.push("path");
	}
	if (Object.keys(queryProps).length > 0) {
		properties.query = getSectionSchema(queryProps, queryRequired);
	}
	if (Object.keys(headerProps).length > 0) {
		properties.headers = getSectionSchema(headerProps, headerRequired);
	}

	const bodySchema = getJsonBodySchema(spec, requestBody);
	if (bodySchema) {
		properties.body = bodySchema;
		const resolvedRequestBody = resolveRef(spec, requestBody) as
			| Record<string, unknown>
			| undefined;
		if (resolvedRequestBody?.required === true) requiredSections.push("body");
	}

	if (Object.keys(properties).length === 0) return undefined;
	const schema: Record<string, unknown> = {
		type: "object",
		properties,
	};
	if (requiredSections.length > 0) schema.required = requiredSections;
	return schema;
}

async function fetchOpenApiSpec(
	specUrl: string,
	limits: { timeoutMs?: number; maxBytes?: number } = {},
): Promise<Record<string, unknown>> {
	const cached = openApiCache.get(specUrl);
	if (cached && cached.expiresAt > Date.now()) return cached.spec;
	const timeoutMs = limits.timeoutMs ?? OPENAPI_FETCH_TIMEOUT_MS;
	const maxBytes = limits.maxBytes ?? MAX_OPENAPI_SPEC_BYTES;
	const controller = new AbortController();
	const timeout = setTimeout(
		() =>
			controller.abort(
				new Error(`OpenAPI spec fetch timed out after ${timeoutMs}ms`),
			),
		timeoutMs,
	);
	try {
		const response = await fetchPublicUrl(specUrl, {
			signal: controller.signal,
		});
		if (!response.ok) {
			await cancelResponseBody(response);
			throw new Error(
				`Failed to fetch OpenAPI spec from ${specUrl}: ${response.status}`,
			);
		}
		const text = await readResponseTextWithLimit(
			response,
			maxBytes,
			"OpenAPI spec too large",
		);
		const parsed = JSON.parse(text) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new Error(`OpenAPI spec from ${specUrl} was not a JSON object.`);
		}
		const spec = parsed as Record<string, unknown>;
		openApiCache.set(specUrl, {
			spec,
			expiresAt: Date.now() + OPENAPI_CACHE_TTL_MS,
		});
		return spec;
	} catch (error) {
		if (!cached) throw error;
		logger.warn(
			{ specUrl, error: errorMessage(error) },
			"OpenAPI spec refresh failed; using the last loaded copy",
		);
		return cached.spec;
	} finally {
		clearTimeout(timeout);
	}
}

export const __connectorOperationsTestOnly = {
	fetchOpenApiSpec,
	MAX_OPENAPI_SPEC_BYTES,
};

function getServerUrl(
	spec: Record<string, unknown>,
	config: OpenApiConfig,
): string | null {
	if (config.serverUrl) return config.serverUrl;
	const servers = spec.servers;
	if (!Array.isArray(servers)) return null;
	const first = servers.find(
		(entry): entry is Record<string, unknown> =>
			!!entry && typeof entry === "object" && typeof entry.url === "string",
	);
	return first?.url ? String(first.url) : null;
}

async function getOpenApiOperations(
	connectorKey: string,
	connectorName: string,
	rawConfig: Record<string, unknown> | null,
): Promise<OperationDescriptor[]> {
	const config = normalizeOpenApiConfig(rawConfig);
	if (!config) return [];
	const spec = await fetchOpenApiSpec(config.specUrl);
	const serverUrl = getServerUrl(spec, config);
	if (!serverUrl) return [];

	const paths = spec.paths as Record<string, unknown> | undefined;
	if (!paths || typeof paths !== "object") return [];

	const includeOperations = new Set(config.includeOperations ?? []);
	const excludeOperations = new Set(config.excludeOperations ?? []);
	const includeTags = new Set(config.includeTags ?? []);
	const includeMethods = new Set(config.includeMethods ?? []);
	const operations: OperationDescriptor[] = [];

	for (const [pathTemplate, pathItem] of Object.entries(paths)) {
		if (!pathItem || typeof pathItem !== "object") continue;
		const pathRecord = pathItem as Record<string, unknown>;
		const pathParameters = Array.isArray(pathRecord.parameters)
			? pathRecord.parameters
			: [];

		for (const method of HTTP_METHODS) {
			if (includeMethods.size > 0 && !includeMethods.has(method)) continue;
			const operation = pathRecord[method];
			if (!operation || typeof operation !== "object") continue;
			const opRecord = operation as Record<string, unknown>;
			const operationKey =
				typeof opRecord.operationId === "string"
					? opRecord.operationId
					: operationIdFromPath(method, pathTemplate);
			if (includeOperations.size > 0 && !includeOperations.has(operationKey))
				continue;
			if (excludeOperations.has(operationKey)) continue;
			const tags = Array.isArray(opRecord.tags)
				? opRecord.tags.filter((tag): tag is string => typeof tag === "string")
				: [];
			if (includeTags.size > 0 && !tags.some((tag) => includeTags.has(tag)))
				continue;

			const multiSegmentPathParams = [...pathParameters, ...(Array.isArray(opRecord.parameters) ? opRecord.parameters : [])]
				.map((param) => resolveRef(spec, param) as Record<string, unknown> | undefined)
				.filter((param) => param?.in === "path" && param["x-multi-segment"] === true && typeof param.name === "string")
				.map((param) => String(param?.name));
			const kind = method === "get" || method === "head" ? "read" : "write";
			operations.push({
				connector_key: connectorKey,
				connector_name: connectorName,
				operation_key: operationKey,
				name:
					typeof opRecord.summary === "string" &&
					opRecord.summary.trim().length > 0
						? opRecord.summary
						: humanizeOperationKey(operationKey),
				description:
					typeof opRecord.description === "string"
						? opRecord.description
						: typeof opRecord.summary === "string"
							? opRecord.summary
							: undefined,
				kind,
				backend: "http_operation",
				annotations:
					kind === "read"
						? { idempotentHint: true }
						: {
								openWorldHint: true,
								...(method === "delete" ? { destructiveHint: true } : {}),
							},
				input_schema: getOperationInputSchema(
					spec,
					pathParameters,
					Array.isArray(opRecord.parameters) ? opRecord.parameters : [],
					opRecord.requestBody,
				),
				output_schema: getResponseSchema(spec, opRecord.responses),
				backend_config: {
					backend: "http_operation",
					method: method.toUpperCase(),
					pathTemplate,
					serverUrl,
					...(multiSegmentPathParams.length > 0 ? { multiSegmentPathParams } : {}),
				},
			});
		}
	}

	return operations;
}

function getMcpToolKind(tool: DiscoveredTool): "read" | "write" {
	// Upstream-declared: organization policy categories (Reads, Writes) match on it.
	return tool.annotations?.readOnlyHint ? "read" : "write";
}

async function getMcpOperations(
	connectorKey: string,
	connectorName: string,
	rawConfig: Record<string, unknown> | null,
	organizationId: string,
	connectionId?: number,
): Promise<OperationDescriptor[]> {
	const config = normalizeMcpProxyConfig(rawConfig);
	if (!config) return [];
	const tools = await discoverTools(
		connectorKey,
		config,
		organizationId,
		connectionId,
	);
	return tools.map((tool) => ({
		...(connectionId === undefined ? {} : { discovery_connection_ids: [connectionId] }),
		connector_key: connectorKey,
		connector_name: connectorName,
		operation_key: tool.originalName,
		name: humanizeOperationKey(tool.originalName),
		description: tool.description || undefined,
		kind: getMcpToolKind(tool),
		backend: "mcp_tool",
		annotations:
			tool.annotations ??
			(getMcpToolKind(tool) === "read"
				? { idempotentHint: true }
				: { openWorldHint: true }),
		input_schema: tool.inputSchema,
		output_schema: undefined,
		backend_config: {
			backend: "mcp_tool",
			toolName: tool.originalName,
			upstreamUrl: tool.upstreamUrl,
		},
	}));
}

export function getLocalActionKind(def: Record<string, any>): "read" | "write" {
	return def.kind === "read" || def.annotations?.readOnlyHint === true
		? "read"
		: "write";
}

/** An action definition's `outputFiles` declaration; only executable local actions have one. */
function localActionOutputFiles(def: Record<string, any> | undefined): "source-copy" | undefined {
	return def?.delivery !== "chat_transport" && def?.outputFiles === "source-copy"
		? "source-copy"
		: undefined;
}

function getLocalActionOperations(
	connectorKey: string,
	connectorName: string,
	actionsSchema: Record<string, any> | null,
	supportsExecute: boolean | null | undefined,
	hasBrowser: boolean,
): OperationDescriptor[] {
	if (!actionsSchema) return [];
	// NULL/undefined (legacy definition installed before the flag) is treated as
	// supported so nothing regresses; only an explicit `false` marks the op
	// unsupported (#2033 item 2).
	const executeSupported = supportsExecute !== false;
	return Object.entries(actionsSchema).map(([key, def]): OperationDescriptor => {
		const outputFiles = localActionOutputFiles(def);
		const common = {
			connector_key: connectorKey,
			connector_name: connectorName,
			operation_key: key,
			name: def.name ?? humanizeOperationKey(key),
			description: def.description,
			kind: getLocalActionKind(def),
			required_scopes: normalizeRequiredScopes(def.requiredScopes),
			annotations: normalizeAnnotations(def.annotations),
			input_schema: def.input_schema ?? def.inputSchema,
			output_schema: def.output_schema ?? def.outputSchema,
		};
		// The chat transport delivers it; only an agent's send_message runs it.
		if (def.delivery === "chat_transport") {
			return {
				...common,
				backend: "chat_transport",
				supports_execute: false,
				backend_config: { backend: "chat_transport", actionKey: key },
			};
		}
		return {
			...common,
			backend: "local_action",
			// Verification runs in the gateway; ordinary actions still need execute().
			supports_execute: executeSupported || (hasBrowser && key === BROWSER_VERIFY_OPERATION),
			backend_config: {
				backend: "local_action",
				actionKey: key,
				...(outputFiles ? { outputFiles } : {}),
				...(hasBrowser ? { browser: true as const } : {}),
			},
		};
	});
}

function dedupeOperations(
	operations: OperationDescriptor[],
): OperationDescriptor[] {
	const priority: Record<OperationDescriptor["backend"], number> = {
		local_action: 0,
		chat_transport: 0,
		mcp_tool: 1,
		http_operation: 2,
	};
	const byKey = new Map<string, OperationDescriptor[]>();
	for (const operation of operations) {
		const existing = byKey.get(operation.operation_key);
		if (!existing || priority[operation.backend] < priority[existing[0].backend]) {
			byKey.set(operation.operation_key, [operation]);
		} else if (
			operation.backend === existing[0].backend &&
			(operation.backend === "mcp_tool" || operation.discovery_connection_ids !== undefined)
		) {
			// Accounts and pinned devices can expose different contracts under one
			// operation key. Merge only identical descriptors and retain their targets.
			const { discovery_connection_ids, ...descriptor } = operation;
			const matching = existing.find(({ discovery_connection_ids: _ids, ...candidate }) =>
				isDeepStrictEqual(candidate, descriptor),
			);
			if (matching) {
				matching.discovery_connection_ids = [
					...new Set([...(matching.discovery_connection_ids ?? []), ...(discovery_connection_ids ?? [])]),
				];
			} else {
				existing.push(operation);
			}
		}
	}
	return [...byKey.values()].flat();
}

async function buildConnectorOperations(
	connector: ConnectorRow,
	organizationId: string,
	options: {
		connectionIds: Array<number | undefined>;
		tolerateMcpFailure?: boolean;
		onOpenApiFailure?: () => void;
	},
): Promise<OperationDescriptor[]> {
	const mcpOperations = Promise.all(options.connectionIds.map(async (connectionId) => {
		try {
			return await getMcpOperations(connector.key, connector.name, connector.mcp_config, organizationId, connectionId);
		} catch (error) {
			if (!options.tolerateMcpFailure) throw error;
			logger.warn(
				{ connectorKey: connector.key, connectionId, error: errorMessage(error) },
				"Skipping unavailable MCP operations in broad connector catalog",
			);
			return [];
		}
	})).then((operations) => operations.flat());
	const [localActions, mcpTools, openApiOps] = await Promise.all([
		Promise.resolve(
			getLocalActionOperations(
				connector.key,
				connector.name,
				connector.actions_schema,
				connector.supports_execute,
				!!connector.browser,
			),
		),
		mcpOperations,
		getOpenApiOperations(
			connector.key,
			connector.name,
			connector.openapi_config,
		).catch((error) => {
			logger.warn(
				{ connectorKey: connector.key, error: errorMessage(error) },
				"Skipping generated operations: the OpenAPI spec could not be loaded",
			);
			options.onOpenApiFailure?.();
			return [];
		}),
	]);
	return dedupeOperations([...localActions, ...mcpTools, ...openApiOps]);
}

async function getConnectorsForListing(params: {
	organizationId: string;
	connectorKey?: string;
	connectionId?: number;
	entityId?: number;
}): Promise<ConnectorRow[]> {
	const sql = getDb();

	if (params.connectionId) {
		const rows = await sql`
      SELECT cd.key, cd.name,
        CASE WHEN selected_contract.manifest IS NOT NULL THEN COALESCE(selected_contract.manifest->'actions_schema', '{}'::jsonb) ELSE cd.actions_schema END AS actions_schema,
        COALESCE(selected_contract.manifest->'auth_schema', cd.auth_schema) AS auth_schema,
        cd.mcp_config, cd.openapi_config,
        CASE WHEN selected_contract.manifest IS NOT NULL THEN selected_contract.manifest->'actions_schema' IS NOT NULL ELSE cd.supports_execute END AS supports_execute,
        cd.browser
      FROM connections c
      JOIN connector_definitions cd
        ON cd.key = c.connector_key
       AND cd.status = 'active'
       AND cd.organization_id = ${params.organizationId}
      LEFT JOIN LATERAL (${sql.unsafe(pinnedDeviceConnectorContractSql({
        connectorKey: 'c.connector_key', organizationId: 'c.organization_id',
        deviceWorkerId: 'c.device_worker_id', defaultVersion: 'cd.version',
      }))}) selected_contract ON TRUE
      WHERE c.id = ${params.connectionId}
        AND c.organization_id = ${params.organizationId}
        AND c.deleted_at IS NULL
      ORDER BY cd.updated_at DESC
      LIMIT 1
    `;
		return rows as unknown as ConnectorRow[];
	}

	if (params.entityId) {
		const rows = await sql`
      SELECT DISTINCT ON (cd.key)
        cd.key, cd.name, cd.actions_schema, cd.auth_schema, cd.mcp_config, cd.openapi_config, cd.supports_execute, cd.browser
      FROM connections c
      JOIN feeds f ON f.connection_id = c.id
      JOIN connector_definitions cd
        ON cd.key = c.connector_key
       AND cd.status = 'active'
       AND cd.organization_id = ${params.organizationId}
      WHERE c.organization_id = ${params.organizationId}
        AND c.deleted_at IS NULL
        AND c.status = 'active'
        AND f.deleted_at IS NULL
        AND ${params.entityId} = ANY(f.entity_ids)
      ORDER BY cd.key, cd.updated_at DESC
    `;
		return rows as unknown as ConnectorRow[];
	}

	let query = sql`
    SELECT DISTINCT ON (cd.key)
      cd.key, cd.name, cd.actions_schema, cd.auth_schema, cd.mcp_config, cd.openapi_config, cd.supports_execute, cd.browser
    FROM connector_definitions cd
    WHERE cd.status = 'active'
      AND cd.organization_id = ${params.organizationId}
  `;

	if (params.connectorKey) {
		query = sql`${query} AND cd.key = ${params.connectorKey}`;
	}

	query = sql`${query} ORDER BY cd.key, cd.updated_at DESC`;
	const rows = await query;
	return rows as unknown as ConnectorRow[];
}

async function buildCatalogOperations(
	connectors: ConnectorRow[],
	params: {
		organizationId: string;
		connectionId?: number;
		entityId?: number;
		discoveryUserId?: string | null;
		tolerateMcpFailure?: boolean;
	},
): Promise<OperationDescriptor[]> {
	const connectionsByKey = new Map<string, number[]>();
	const remoteKeys = connectors.filter((connector) => connector.mcp_config).map((connector) => connector.key);
	if (params.connectionId === undefined && remoteKeys.length > 0) {
		const sql = getDb();
		const visibility = compileConnectionRowVisibility({
			organizationId: params.organizationId,
			principal: params.discoveryUserId ?? null,
		}, "c");
		const rows = await sql<{ id: number; connector_key: string }>`
			SELECT c.id, c.connector_key FROM connections c
			WHERE c.organization_id = ${params.organizationId}
			  AND c.deleted_at IS NULL AND c.status = 'active'
			  AND c.connector_key = ANY(${pgTextArray(remoteKeys)}::text[])
			  ${sql.unsafe(visibility)}
			  AND (${params.entityId ?? null}::bigint IS NULL OR EXISTS (
			    SELECT 1 FROM feeds f WHERE f.connection_id = c.id
			      AND f.deleted_at IS NULL AND ${params.entityId ?? null}::bigint = ANY(f.entity_ids)
			  ))
			ORDER BY c.id
		`;
		for (const row of rows) {
			const ids = connectionsByKey.get(row.connector_key) ?? [];
			ids.push(Number(row.id));
			connectionsByKey.set(row.connector_key, ids);
		}
	}
	return (await Promise.all(connectors.map((connector) =>
		buildConnectorOperations(connector, params.organizationId, {
			connectionIds: params.connectionId !== undefined
				? [params.connectionId]
				: connectionsByKey.get(connector.key) ??
					(normalizeConnectorAuthSchema(connector.auth_schema).methods.some((method) => method.type === "none") ? [undefined] : []),
			tolerateMcpFailure: params.tolerateMcpFailure ?? params.connectionId === undefined,
		}),
	))).flat();
}

/** Keep native operation schemas scoped to the exact connection contract. */
async function withPinnedDeviceOperations(
	operations: OperationDescriptor[],
	params: {
		organizationId: string;
		discoveryUserId?: string | null;
		connectorKey?: string;
		connectionId?: number;
		entityId?: number;
	},
): Promise<OperationDescriptor[]> {
	// Direct discovery already projects this connection's manifest in its SQL.
	if (params.connectionId !== undefined) return operations;
	const sql = getDb();
	const visibility = compileConnectionRowVisibility({
		organizationId: params.organizationId,
		principal: params.discoveryUserId ?? null,
	}, "c");
	const rows = await sql<{ id: number; connector_key: string; manifest: Record<string, any> | null }>`
    SELECT c.id, c.connector_key, selected_contract.manifest
    FROM connections c
    JOIN connector_definitions cd ON cd.organization_id = c.organization_id
      AND cd.key = c.connector_key AND cd.status = 'active'
    LEFT JOIN LATERAL (${sql.unsafe(pinnedDeviceConnectorContractSql({
      connectorKey: 'c.connector_key', organizationId: 'c.organization_id',
      deviceWorkerId: 'c.device_worker_id', defaultVersion: 'cd.version',
    }))}) selected_contract ON TRUE
    WHERE c.organization_id = ${params.organizationId} AND c.deleted_at IS NULL
      ${sql.unsafe(visibility)}
      AND (${params.connectorKey ?? null}::text IS NULL OR c.connector_key = ${params.connectorKey ?? null})
      AND (${params.entityId ?? null}::bigint IS NULL OR EXISTS (
        SELECT 1 FROM feeds f WHERE f.connection_id = c.id AND f.deleted_at IS NULL
          AND ${params.entityId ?? null}::bigint = ANY(f.entity_ids)
      ))
  `;
	const nativeKeys = new Set(rows.filter((row) => row.manifest !== null).map((row) => row.connector_key));
	const declared = (op: OperationDescriptor) => op.backend === "local_action" || op.backend === "chat_transport";
	const retained = operations.filter((op) => !declared(op) || !nativeKeys.has(op.connector_key));
	for (const key of nativeKeys) {
		const base = operations.filter((op) => op.connector_key === key && declared(op));
		const candidates: OperationDescriptor[] = [];
		for (const row of rows.filter((target) => target.connector_key === key)) {
			const local = row.manifest
				? getLocalActionOperations(
					key, base[0]?.connector_name ?? String(row.manifest.name),
					row.manifest.actions_schema ?? {}, true, false,
				)
				: base;
			candidates.push(...local.map((op) => ({ ...op, discovery_connection_ids: [Number(row.id)] })));
		}
		retained.push(...dedupeOperations(candidates));
	}
	return retained;
}

export async function listOperations(params: {
	organizationId: string;
	/** Requesting user for remote discovery; null/headless sees org-shared connections only. */
	discoveryUserId?: string | null;
	connectorKey?: string;
	connectionId?: number;
	entityId?: number;
	kind?: "read" | "write";
	backend?: OperationDescriptor["backend"];
	includeInputSchema?: boolean;
	includeOutputSchema?: boolean;
	limit?: number;
	offset?: number;
}): Promise<{
	operations: OperationDescriptor[];
	total: number;
	limit: number;
	offset: number;
}> {
	const connectors = await getConnectorsForListing(params);
	const operations = await withPinnedDeviceOperations(await buildCatalogOperations(connectors, params), params);

	const filtered = operations.filter((operation) => {
		if (params.kind && operation.kind !== params.kind) return false;
		if (params.backend && operation.backend !== params.backend) return false;
		return true;
	});

	const total = filtered.length;
	const limit = params.limit ?? 100;
	const offset = params.offset ?? 0;

	return {
		operations: filtered.slice(offset, offset + limit).map((operation) => ({
			...operation,
			...(params.includeInputSchema === false
				? { input_schema: undefined }
				: {}),
			...(params.includeOutputSchema === true
				? {}
				: { output_schema: undefined }),
		})),
		total,
		limit,
		offset,
	};
}

type ConnectionConnectorRow = ConnectorRow & {
	id: number;
	connector_key: string;
	connector_version: string;
	status: string;
	auth_profile_id: number | null;
	app_auth_profile_id: number | null;
	display_name: string | null;
	config: Record<string, unknown> | null;
	device_worker_id: string | null;
	device_platform: string | null;
	connector_runtime: Record<string, unknown> | null;
	connector_manifest_backed: boolean;
	connector_manifest_hash: string | null;
	device_query_action: string | null;
	connector_artifact_source_path: string | null;
};

/** The connection with the connector contract it runs (a device-pinned manifest wins). */
async function readConnectionConnectorRow(
	organizationId: string,
	connectionId: number,
	sql: DbClient,
): Promise<ConnectionConnectorRow | null> {
	const rows = await sql`
    SELECT
      c.id,
      c.connector_key,
      selected_contract.version AS connector_version,
      c.status,
      c.auth_profile_id,
      c.app_auth_profile_id,
      c.display_name,
      c.config,
      c.device_worker_id,
      dw.platform AS device_platform,
      cd.name,
      CASE WHEN selected_contract.manifest IS NOT NULL THEN COALESCE(selected_contract.manifest->'actions_schema', '{}'::jsonb) ELSE cd.actions_schema END AS actions_schema,
      cd.mcp_config,
      cd.openapi_config,
      CASE WHEN selected_contract.manifest IS NOT NULL THEN selected_contract.manifest->'actions_schema' IS NOT NULL ELSE cd.supports_execute END AS supports_execute,
      cd.browser,
      COALESCE(selected_contract.manifest->'runtime', cd.runtime) AS connector_runtime,
      COALESCE(cv.manifest_backed, false) AS connector_manifest_backed,
      CASE WHEN cv.manifest_backed THEN cv.artifact_hash ELSE NULL END AS connector_manifest_hash,
      selected_contract.manifest->>'query_action' AS device_query_action,
      cv.artifact_source_path AS connector_artifact_source_path
    FROM connections c
    JOIN connector_definitions cd
      ON cd.key = c.connector_key
     AND cd.status = 'active'
     AND cd.organization_id = ${organizationId}
    LEFT JOIN device_workers dw ON dw.id = c.device_worker_id
    LEFT JOIN LATERAL (${sql.unsafe(pinnedDeviceConnectorContractSql({
      connectorKey: 'c.connector_key', organizationId: 'c.organization_id',
      deviceWorkerId: 'c.device_worker_id', defaultVersion: 'cd.version',
    }))}) selected_contract ON TRUE
    LEFT JOIN LATERAL (
      ${selectedConnectorVersionArtifactSql(sql, {
        connectorKey: sql`cd.key`,
        version: sql`selected_contract.version`,
        organizationId: sql`cd.organization_id`,
      })}
    ) cv ON true
    WHERE c.id = ${connectionId}
      AND c.organization_id = ${organizationId}
      AND c.deleted_at IS NULL
    ORDER BY cd.updated_at DESC
    LIMIT 1
  `;
	return (rows[0] as unknown as ConnectionConnectorRow | undefined) ?? null;
}

/**
 * A local action's `outputFiles` declaration, read from the connection's
 * contract alone. Run completion uses this instead of
 * {@link getOperationForConnection} so an upstream MCP outage can never stop a
 * finished action from completing.
 */
export async function getLocalActionOutputFiles(
	organizationId: string,
	connectionId: number,
	actionKey: string,
	sql: DbClient = getDb(),
): Promise<"source-copy" | undefined> {
	const row = await readConnectionConnectorRow(organizationId, connectionId, sql);
	const def = row?.actions_schema?.[actionKey];
	return def && typeof def === "object" ? localActionOutputFiles(def) : undefined;
}

export async function getOperationForConnection(
	organizationId: string,
	connectionId: number,
	operationKey: string,
	sql: DbClient = getDb(),
): Promise<{
	connection: {
		id: number;
		connector_key: string;
		connector_version: string;
		status: string;
		auth_profile_id: number | null;
		app_auth_profile_id: number | null;
		display_name: string | null;
		config: Record<string, unknown> | null;
		device_worker_id: string | null;
		device_platform: string | null;
		connector_runtime: Record<string, unknown> | null;
		connector_manifest_backed: boolean;
		connector_manifest_hash: string | null;
	device_query_action: string | null;
		connector_artifact_source_path: string | null;
		name: string;
	};
	operation: OperationDescriptor;
} | null> {
	const row = await readConnectionConnectorRow(organizationId, connectionId, sql);
	if (!row) return null;
	let openApiFailed = false;
	const operations = await buildConnectorOperations(
		{
			key: row.connector_key,
			name: row.name,
			actions_schema: row.actions_schema,
			mcp_config: row.mcp_config,
			openapi_config: row.openapi_config,
			supports_execute: row.supports_execute,
			browser: row.browser,
		},
		organizationId,
		{ connectionIds: [connectionId], onOpenApiFailure: () => { openApiFailed = true; } },
	);
	const operation = operations.find(
		(entry) => entry.operation_key === operationKey,
	);
	if (!operation && openApiFailed) {
		// Null means "no such operation", which cancels held runs for good.
		throw new ToolUserError(
			`The API description of '${row.name}' could not be loaded, so operation '${operationKey}' is unavailable right now. Retry shortly.`,
			503,
			"UPSTREAM_UNAVAILABLE",
		);
	}
	if (!operation) return null;
	return {
		connection: {
			id: row.id,
			connector_key: row.connector_key,
			connector_version: row.connector_version,
			status: row.status,
			auth_profile_id: row.auth_profile_id,
			app_auth_profile_id: row.app_auth_profile_id,
			display_name: row.display_name,
			config: row.config,
			device_worker_id: row.device_worker_id,
			device_platform: row.device_platform,
			connector_runtime: row.connector_runtime,
			connector_manifest_backed: row.connector_manifest_backed,
			connector_manifest_hash: row.connector_manifest_hash,
			device_query_action: row.device_query_action,
			connector_artifact_source_path: row.connector_artifact_source_path,
			name: row.name,
		},
		operation,
	};
}

type OperationsSummary = {
	total: number;
	reads: number;
	writes: number;
	local_action: number;
	chat_transport: number;
	mcp_tool: number;
	http_operation: number;
};

export const EMPTY_SUMMARY: OperationsSummary = {
	total: 0,
	reads: 0,
	writes: 0,
	local_action: 0,
	chat_transport: 0,
	mcp_tool: 0,
	http_operation: 0,
};

function summarizeOperations(
	operations: AvailableOperation[],
): OperationsSummary {
	return operations.reduce(
		(summary, operation) => {
			summary.total += 1;
			if (operation.kind === "read") summary.reads += 1;
			else summary.writes += 1;
			summary[operation.backend] += 1;
			return summary;
		},
		{ ...EMPTY_SUMMARY },
	);
}

export async function getOperationsSummary(
	organizationId: string,
	connectorKey: string,
	connectionId?: number,
): Promise<OperationsSummary> {
	const connectors = await getConnectorsForListing({
		organizationId,
		connectorKey,
		connectionId,
	});
	if (connectors.length === 0) return { ...EMPTY_SUMMARY };
	const params = { organizationId, connectorKey, connectionId };
	const operations = await withPinnedDeviceOperations(
		await buildCatalogOperations(connectors, { ...params, tolerateMcpFailure: true }),
		params,
	);
	return summarizeOperations(operations);
}

/**
 * Builds one authorized catalog and counts its rows per connector, matching
 * list_available for the same principal. Identical account descriptors merge;
 * different schemas or read/write annotations remain separate rows, so
 * reads + writes and the backend counts each sum to total.
 * Per-row connection lists use `getOperationsSummariesByConnection`.
 */
export async function getOperationsSummaryBatch(
	organizationId: string,
	connectorKeys: string[],
	discoveryUserId?: string | null,
): Promise<Map<string, OperationsSummary>> {
	if (connectorKeys.length === 0) return new Map();

	const connectors = await getConnectorsForListing({ organizationId });
	const relevant = connectors.filter((c) => connectorKeys.includes(c.key));

	const params = { organizationId, discoveryUserId };
	const operations = await withPinnedDeviceOperations(
		await buildCatalogOperations(relevant, params), params,
	);
	return new Map(connectorKeys.map((key) => [
		key, summarizeOperations(operations.filter((operation) => operation.connector_key === key)),
	]));
}

/**
 * Per-connection summaries use the same selected contract as direct discovery,
 * including account-specific MCP tools and pinned-device actions.
 */
export async function getOperationsSummariesByConnection(
	organizationId: string,
	connections: Array<{ id: number; connectorKey: string }>,
): Promise<Map<number, OperationsSummary>> {
	if (connections.length === 0) return new Map();

	const entries = await Promise.all(
		connections.map(async (connection) => [
			connection.id,
			await getOperationsSummary(organizationId, connection.connectorKey, connection.id),
		] as const),
	);

	return new Map(entries);
}
