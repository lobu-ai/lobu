import { assertAgentConfigReadAllowed } from "../authz/agent-config-access";
import { assertSkillConfigReadAllowed } from "../authz/skill-config-access";
import { resolveAutomationConnectionVisibilityUserId } from "../authz/automation-connection-visibility";
import { getDb } from "../db/client";
import { resolveAutomationEventCatalog } from "../automations/connector-derived";
import { withPlatformAutomationEvents } from "../automations/platform-event-catalog";
import { getModelProviderModules } from "../gateway/modules/module-system";
import type { Env } from "../index";
import { normalizeMcpProxyConfig } from "../mcp-proxy/config";
import { orgContext } from "../lobu/stores/org-context";
import { librarySkillsApplyingTo } from "../skills/workspace-skills";
import { createPostgresAgentConfigStore } from "../lobu/stores/postgres-stores";
import {
	EMPTY_SUMMARY,
	getOperationsSummaryBatch,
} from "../operations/connector-operations";
import { handleList } from "../tools/admin/manage_automations/list";
import type { ToolContext } from "../tools/registry";
import { connectorSourcePathToUri } from "../utils/connector-catalog";
import {
	connectorSecretKeysFromSchemas,
	redactConnectionConfig,
} from "../utils/connection-config-redaction";
import {
	listScopedConnectorDefinitions,
	type ScopedConnectorDefinitionRow,
} from "./connector-definitions";
import { listCatalogEntries } from "./load";
import {
	mergeConnectorInstalledWithCatalog,
	mergeSkillInstalledWithCatalog,
} from "./merge";
import type {
	AgentInstalledKind,
	InstalledListResponse,
	OrgInstalledKind,
} from "./types";

/** Installed UI metadata: merge platform Automation events into each connector. */
function automationEventsForUi(
	raw: Array<Record<string, unknown>> | null | undefined,
	feedsSchema?: unknown,
	bundled?: { automation_events?: unknown; feeds_schema?: unknown },
	useBundledFallback = false,
): Array<Record<string, unknown>> | undefined {
	// Same precedence as trigger validation (persisted > bundled legacy >
	// derived from eventKinds, gated on shared-version provenance) so the
	// picker can never advertise a value Automation creation rejects.
	const source = resolveAutomationEventCatalog({
		persistedEvents: raw,
		feedsSchema,
		bundled,
		useBundledFallback,
	});
	const merged = withPlatformAutomationEvents(source);
	return merged.length > 0 ? (merged as Array<Record<string, unknown>>) : undefined;
}

const configStore = createPostgresAgentConfigStore();


/** An admin fills in the defaults by hand, so readers outside the workspace see secrets masked. */
export function publicDefaultConnectionConfig(
	row: Pick<
		ScopedConnectorDefinitionRow,
		"auth_schema" | "options_schema" | "default_connection_config"
	>,
): unknown {
	return redactConnectionConfig(
		row.default_connection_config,
		connectorSecretKeysFromSchemas({
			authSchema: row.auth_schema,
			optionsSchema: row.options_schema,
		}),
	);
}

/** Only MCP routing fields are public catalog metadata; credentials never are. */
export function publicMcpConfig(
	raw: Record<string, unknown> | null | undefined,
): Record<string, string> | null {
	const config = normalizeMcpProxyConfig(raw);
	if (!config) return null;
	let parsed: URL;
	try {
		parsed = new URL(config.upstream_url);
	} catch {
		return null;
	}
	// A portable route is HTTPS metadata, never a credential container. Query,
	// fragment, and userinfo values remain private to the credential-holding org.
	if (
		parsed.protocol !== "https:" ||
		parsed.username ||
		parsed.password ||
		parsed.search ||
		parsed.hash
	) {
		return null;
	}
	return {
		upstream_url: parsed.toString(),
		...(config.tool_prefix ? { tool_prefix: config.tool_prefix } : {}),
	};
}

export type ListInstalledOptions = {
	includeCatalog?: boolean;
};

export async function listOrgInstalled(
	organizationId: string,
	kinds: OrgInstalledKind[],
	ctx: Pick<
		ToolContext,
		"organizationId" | "userId" | "memberRole" | "isAuthenticated" | "actingAutomationId"
	>,
	options: ListInstalledOptions = {}
): Promise<InstalledListResponse["installed"]> {
	const result: InstalledListResponse["installed"] = {};
	const wanted = new Set(kinds);

	if (wanted.has("connectors")) {
		const rows = await listScopedConnectorDefinitions({ organizationId });
		const summaries = await getOperationsSummaryBatch(
			organizationId,
			rows.map((row) => row.key),
			await resolveAutomationConnectionVisibilityUserId(ctx, getDb()),
		);
		// Bundled immutable catalog, for the persisted > bundled > derived
		// automation-event precedence shared with trigger validation. Loaded once
		// and reused by the merge below.
		const bundledConnectors = (await listCatalogEntries(["connectors"])).connectors;
		const bundledByKey = new Map(
			bundledConnectors.map((entry) => [entry.id, entry.detail])
		);
		const installedItems = rows.map((row) => {
			const operationsSummary = summaries.get(row.key) ?? {
				...EMPTY_SUMMARY,
			};
			return {
				id: row.key,
				name: row.name,
				detail: {
					version: row.version,
					description: row.description,
					// Persistent incarnation id (`connector_definitions.id`) — the
					// `owned` identity `lobu apply` uses for delete eligibility.
					connector_definition_id: row.id ?? null,
					status: row.status,
					login_enabled: Boolean(row.login_enabled),
					auth_schema: row.auth_schema,
					feeds_schema: row.feeds_schema,
					actions_schema: row.actions_schema,
					automation_events: automationEventsForUi(
						row.automation_events,
						row.feeds_schema,
						bundledByKey.get(row.key),
						row.source_org_id == null,
					),
					options_schema: row.options_schema,
					// Non-secret transport metadata lets a managed local install
					// reproduce an MCP definition without exporting OAuth credentials.
					mcp_config: publicMcpConfig(row.mcp_config),
					favicon_domain: row.favicon_domain,
					required_capability: row.required_capability,
					browser: row.browser,
					runtime: row.runtime,
					default_connection_config: ctx.memberRole
						? row.default_connection_config
						: publicDefaultConnectionConfig(row),
					source_uri: connectorSourcePathToUri(row.source_path),
					operations_summary: operationsSummary,
					has_operations: operationsSummary.total > 0,
				},
			};
		});
		result.connectors = {
			kind: "connectors",
			items: options.includeCatalog
				? mergeConnectorInstalledWithCatalog(installedItems, bundledConnectors)
				: installedItems,
		};
	}

	if (wanted.has("automations")) {
		const toolCtx: ToolContext = {
			organizationId,
			// No chat turn behind this call (authz/device-access.ts).
			sourceContext: null,
			userId: ctx.userId ?? null,
			memberRole: ctx.memberRole ?? null,
			isAuthenticated: ctx.isAuthenticated ?? false,
			clientId: null,
			tokenType: "session",
			scopedToOrg: true,
			allowCrossOrg: false,
			grantedOrganizationIds: null,
			directSearchFederation: false,
			requestUrl: "",
		};
		const listed = await handleList({ status: "active" }, {} as Env, toolCtx);
		const automations = Array.isArray(listed.automations) ? listed.automations : [];
		result.automations = {
			kind: "automations",
			items: automations.map((automation: Record<string, unknown>) => ({
				id: String(automation.automation_id ?? ""),
				name: String(automation.name ?? automation.automation_name ?? "Automation"),
				detail: {
					slug: automation.slug,
					status: automation.status,
					managed_agent_id: automation.managed_agent_id,
					entity_id: automation.entity_id,
					schedule: automation.schedule,
					version: automation.version,
				},
			})),
		};
	}

	return result;
}

export async function listAgentInstalled(
	agentId: string,
	kinds: AgentInstalledKind[],
	ctx: ToolContext,
	options: ListInstalledOptions = {}
): Promise<InstalledListResponse["installed"]> {
	const result: InstalledListResponse["installed"] = {};
	const wanted = new Set(kinds);

	await assertAgentConfigReadAllowed(ctx, agentId);
	const settings = await orgContext.run(
		{ organizationId: ctx.organizationId },
		() => configStore.getSettings(agentId),
	);
	if (!settings) return result;

	if (wanted.has("skills")) {
		// The workspace library skills that apply to this agent, enabled or not.
		// A skill installed from the catalog keeps the catalog id as its
		// provenance, so it is keyed by that and merges with its catalog entry.
		await assertSkillConfigReadAllowed(ctx);
		const skills = await librarySkillsApplyingTo(
			getDb(),
			ctx.organizationId,
			{ kind: "agent", id: agentId, ownerAgentId: null },
			{ enabledOnly: false },
		);
		const installedItems = skills.map((skill) => ({
			id: skill.provenance ?? skill.id,
			name: skill.name,
			detail: {
				skill_id: skill.id,
				enabled: skill.enabled,
				description: skill.description,
			},
		}));
		result.skills = {
			kind: "skills",
			items: options.includeCatalog
				? mergeSkillInstalledWithCatalog(
						installedItems,
						(await listCatalogEntries(["skills"])).skills
					)
				: installedItems,
		};
	}

	if (wanted.has("providers")) {
		// "Installed" = the provider's slug appears as a `<slug>/` prefix in the
		// agent's `models` list.
		const installedSlugs = new Set<string>();
		for (const ref of settings.models ?? []) {
			const slash = ref.indexOf("/");
			if (slash > 0) installedSlugs.add(ref.slice(0, slash));
		}
		const modules = getModelProviderModules().filter(
			(module) => module.catalogVisible !== false
		);
		result.providers = {
			kind: "providers",
			items: modules.map((module) => ({
				id: module.providerId,
				name: module.providerDisplayName,
				detail: {
					icon_url: module.providerIconUrl ?? "",
					auth_type: module.authType ?? "api-key",
					supported_auth_types: module.supportedAuthTypes ?? [
						module.authType ?? "api-key",
					],
					api_key_instructions: module.apiKeyInstructions ?? "",
					api_key_placeholder: module.apiKeyPlaceholder ?? "",
					description: module.catalogDescription ?? "",
					system_available: module.hasSystemKey(),
					installed: installedSlugs.has(module.providerId),
				},
			})),
		};
	}

	return result;
}

export async function listInstalledConnectorIds(
	organizationId: string
): Promise<string[]> {
	const rows = await listScopedConnectorDefinitions({ organizationId });
	return rows.map((row) => row.key);
}

export function parseKindsParam<T extends string>(
	raw: string | undefined,
	allowed: readonly T[]
): T[] {
	if (!raw?.trim()) return [...allowed];
	const set = new Set(allowed);
	return raw
		.split(",")
		.map((part) => part.trim())
		.filter((part): part is T => set.has(part as T));
}
