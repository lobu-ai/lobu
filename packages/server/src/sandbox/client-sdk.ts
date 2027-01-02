/**
 * In-process SDK shared by the `query_sdk` / `run_sdk` MCP tools and automation reactions.
 * `mode: "read"` filters namespaces against `METHOD_METADATA[*].access === "read"`;
 * `client.org(...)` requires an OAuth grant or a verified chat sender grant.
 */

import type { Env } from "../index";
import { getDb } from "../db/client";
import { entityReadRestrictions } from "../authz/entity-read-policy";
import { validateAndScopeQuery } from "../utils/execute-data-sources";
import { resolveWindowQueryContext } from "../automations/window-read-context";
import { bindGrantedWorkspace, canReadWorkspaceIdentity, CrossOrgAccessDenied, isAdminOrOwnerRole, memberReadRole, requireWorkspaceContext, WorkspaceSelectionRequired } from "../tools/access-control";
import { accessRemedyOf, withAccessRemedy } from "../tools/access-fix";
import {
	ADMIN_ONLY_QUERYABLE_TABLES,
	SAFE_COLUMN_DEFS,
} from "../utils/table-schema";
import type { AccountToolContext, ToolContext } from "../tools/registry";
import type { ChatSenderReach } from "../auth/oauth/types";
import { resolveGrantedWorkspaceTarget, findUngrantedMemberWorkspace, formatUngrantedMemberMessage } from "../auth/oauth/workspace-grants";
import { boundedQuery, classifyReadQueryFailure } from "../utils/bounded-read";
import { ToolUserError, toolErrorHttpStatus } from "../utils/errors";
import { getOrganizationSlug } from "../utils/url-builder";
import { isCompletePushdownResult, pushdownFailureError, runConnectorQuery } from "../lib/connector-pushdown";
import { sourceCallerClass } from "../lib/source-admission";
import { QUERY_SQL_STATEMENT_TIMEOUT_MS } from "../utils/content-read-bounds";
import { METHOD_METADATA } from "./method-metadata";
import { bindClientContext, bindRootCallClient } from "./workspace-activity";
import { pickSoleGrant, readDefaultableGrant, workspaceSelectionError } from "../tools/workspace-targets";
import type { SDKMode } from "./sdk-manifest";

/**
 * Hard row ceiling on `client.query` results. `query_sql` paginates to at most
 * 500 rows, but the sandbox `client.query` takes arbitrary SQL — without an
 * outer LIMIT a script could `SELECT * FROM events` and materialize unbounded
 * rows host-side. The sandbox per-message cap is a backstop; this stops the
 * allocation at the source. Agents page with their own LIMIT/OFFSET.
 */
const CLIENT_QUERY_MAX_ROWS = 5000;

/**
 * `client.query(sql, { connection })`: the same live read-only pushdown and
 * connection-visibility gate as `query_sql({ connection })`, returned as plain
 * rows. The connector may cap a page below the requested ceiling, so a result
 * the source reports as larger fails closed instead of returning a prefix.
 */
async function queryConnection(
	ctx: ToolContext,
	isAdmin: boolean,
	connectionSlug: string,
	querySql: string,
): Promise<unknown[]> {
	let result: Awaited<ReturnType<typeof runConnectorQuery>>;
	try {
		result = await runConnectorQuery({
			scope: authzScopeFromToolContext(ctx),
			isAdmin,
			connectionSlug,
			query: querySql.trim(),
			limit: CLIENT_QUERY_MAX_ROWS,
			signal: ctx.abortSignal,
			callerClass: sourceCallerClass(ctx),
			reader: ctx,
		});
	} catch (err) {
		throw pushdownFailureError(err, connectionSlug, "query", ctx.abortSignal);
	}
	if (!isCompletePushdownResult(result)) {
		throw new ToolUserError(
			`client.query on connection "${connectionSlug}" returned ${result.rows.length} of ${result.total ?? "an unreported number of"} rows; aggregate or filter the SQL so the result fits one page.`,
			422,
			"VALIDATION",
		);
	}
	return result.rows.map((row) => ({ ...row }));
}

export { enumerateSDKManifest, type SDKMode } from "./sdk-manifest";

import {
	buildAgentsNamespace,
	buildAuthProfilesNamespace,
	buildInferenceProvidersNamespace,
	buildAutomationsNamespace,
	buildCatalogNamespace,
	buildClassifiersNamespace,
	buildConnectionsNamespace,
	buildConversationsNamespace,
	buildDevicesNamespace,
	buildEntitiesNamespace,
	buildEntitySchemaNamespace,
	buildFeedsNamespace,
	buildKnowledgeNamespace,
	buildMetricsNamespace,
	buildNotificationsNamespace,
	buildOperationsNamespace,
	buildOrganizationsNamespace,
	buildSchedulesNamespace,
	buildSkillsNamespace,
	buildViewsNamespace,
} from "./namespaces";
import type { AgentsNamespace } from "./namespaces/agents";
import type { InferenceProvidersNamespace } from "./namespaces/inference-providers";
import type { AuthProfilesNamespace } from "./namespaces/auth-profiles";
import type { CatalogNamespace } from "./namespaces/catalog";
import type { ClassifiersNamespace } from "./namespaces/classifiers";
import type { ConnectionsNamespace } from "./namespaces/connections";
import {
	buildMcpConversationTitle,
	type ConversationsNamespace,
} from "./namespaces/conversations";
import type { DevicesNamespace } from "./namespaces/devices";
import type { EntitiesNamespace } from "./namespaces/entities";
import type { EntitySchemaNamespace } from "./namespaces/entity-schema";
import type { FeedsNamespace } from "./namespaces/feeds";
import type { KnowledgeNamespace } from "./namespaces/knowledge";
import type { MetricsNamespace } from "./namespaces/metrics";
import type { NotificationsNamespace } from "./namespaces/notifications";
import type { OperationsNamespace } from "./namespaces/operations";
import type { OrganizationsNamespace } from "./namespaces/organizations";
import type { ViewsNamespace } from "./namespaces/views";
import type { SchedulesNamespace } from "./namespaces/schedules";
import type { SkillsNamespace } from "./namespaces/skills";
import type { AutomationsNamespace } from "./namespaces/automations";
import { recordSqlReads } from "../authz/private-reads";
import { authzScopeFromToolContext } from "../authz/scope";
import { enforceInboundPreToolGuardrails } from "../tools/inbound-guardrails";

export interface ClientSDK {
	agents: AgentsNamespace;
	entities: EntitiesNamespace;
	entitySchema: EntitySchemaNamespace;
	catalog: CatalogNamespace;
	connections: ConnectionsNamespace;
	conversations: ConversationsNamespace;
	feeds: FeedsNamespace;
	authProfiles: AuthProfilesNamespace;
	inferenceProviders: InferenceProvidersNamespace;
	operations: OperationsNamespace;
	automations: AutomationsNamespace;
	classifiers: ClassifiersNamespace;
	skills: SkillsNamespace;
	views: ViewsNamespace;
	knowledge: KnowledgeNamespace;
	metrics: MetricsNamespace;
	notifications: NotificationsNamespace;
	devices: DevicesNamespace;
	organizations: OrganizationsNamespace;
	schedules: SchedulesNamespace;

	org(slugOrId: string): Promise<ClientSDK>;
	query(sql: string, options?: { window_token?: string; connection?: string }): Promise<unknown[]>;
	log(message: string, data?: Record<string, unknown>): void;
}

/**
 * Resolve a workspace selected by an OAuth or eligible chat caller and carry its
 * membership into the handler context. The selected workspace, not the
 * account client, is authoritative for every leaf permission
 * check performed with the returned context, and its inbound pre-tool
 * guardrails run against the invoking tool call before the context is used.
 */
export async function resolveCrossOrgToolContext(
	slugOrId: string,
	ctx: AccountToolContext,
	allowCrossOrg: boolean = ctx.allowCrossOrg,
): Promise<ToolContext> {
	const target = await resolveCrossOrgWorkspace(slugOrId, ctx, allowCrossOrg);
	await enforceInboundPreToolGuardrails(target);
	return target;
}

async function resolveCrossOrgWorkspace(
	slugOrId: string,
	ctx: AccountToolContext,
	allowCrossOrg: boolean,
): Promise<ToolContext> {
	if (ctx.chatSenderReach) {
		return resolveChatSenderWorkspace(slugOrId, ctx, ctx.chatSenderReach);
	}
	if (!allowCrossOrg) {
		throw new CrossOrgAccessDenied(
			"Cross-org access is not available on this connection. If the same identity already has access to the target workspace, invoke there directly via /mcp/{slug} (CLI: --context <context> --org <slug>) and use client directly. For cross-org calls, use the unscoped /mcp endpoint with an OAuth session authorized for the target workspace."
		);
	}
	if (!ctx.userId || !Array.isArray(ctx.grantedOrganizationIds)) {
		throw new CrossOrgAccessDenied(
			"Workspace is not available for this authorization."
		);
	}
	const member = await resolveGrantedWorkspaceTarget({
		userId: ctx.userId,
		grantedOrganizationIds: ctx.grantedOrganizationIds,
		slugOrId,
	});
	if (!member) {
		// Member-but-ungranted (e.g. an org created after this OAuth consent)
		// gets an actionable hint; unknown and non-member targets keep the
		// generic answer so client.org() never oracles private workspaces.
		// Agent/automation-bound sessions keep the generic answer too: their
		// fix is reconnecting without the binding, not re-consent, and the
		// bound agent is not the audience for membership enumeration.
		if (!ctx.agentId && ctx.actingAutomationId == null) {
			const ungranted = await findUngrantedMemberWorkspace({
				userId: ctx.userId,
				slugOrId,
			});
			if (ungranted) {
				throw withAccessRemedy(
					new CrossOrgAccessDenied(formatUngrantedMemberMessage(ungranted.slug), {
						reason: "ungranted_member",
						workspaceSlug: ungranted.slug,
					}),
					{ kind: "grant_workspace", workspace: ungranted.slug },
				);
			}
		}
		throw new CrossOrgAccessDenied(
			"Workspace is not available for this authorization."
		);
	}
	if (
		member.id !== ctx.organizationId &&
		(ctx.agentId || ctx.actingAutomationId != null)
	) {
		throw new CrossOrgAccessDenied(
			"Agent- and automation-bound sessions cannot change workspaces. Reconnect without that binding for cross-workspace access."
		);
	}
	return bindGrantedWorkspace(ctx, member);
}

/**
 * Resolve a workspace a caller named in a tool argument (`workspace`,
 * `file_workspace`). Naming the connection's own workspace, by id or slug,
 * is the same as omitting it — never a switch — so a scoped `/mcp/{slug}` or
 * PAT connection accepts it although it cannot reach any other workspace.
 * Every other target goes through `resolveCrossOrgToolContext`, whose typed
 * denial becomes a 403 so REST and MCP agree on the status and code.
 */
export async function resolveToolWorkspaceTarget(
	slugOrId: string,
	ctx: AccountToolContext,
): Promise<ToolContext> {
	const target = slugOrId.trim();
	if (
		ctx.organizationId &&
		(target === ctx.organizationId ||
			target === (await getOrganizationSlug(ctx.organizationId)))
	) {
		return requireWorkspaceContext(ctx);
	}
	try {
		return await resolveCrossOrgToolContext(target, ctx);
	} catch (error) {
		if (error instanceof CrossOrgAccessDenied) {
			const denied = new ToolUserError(error.message, 403, "PERMISSION");
			const remedy = accessRemedyOf(error);
			throw remedy ? withAccessRemedy(denied, remedy) : denied;
		}
		throw error;
	}
}

/**
 * A member's direct-message chat turn selecting one of the sender's
 * workspaces (docs/design/chat-sender-workspace-scope.md). There is no grant
 * snapshot: the sender's membership is read from `member` rows now, so a
 * removal applies at once, and an unknown or non-member target gets the same
 * answer as any other unavailable workspace. The home workspace keeps the
 * turn's agent. Anywhere else the call acts as the sender alone, so that
 * workspace's role, connector policy and approvals decide, and an approval
 * still needs a human web session.
 */
async function resolveChatSenderWorkspace(
	slugOrId: string,
	ctx: AccountToolContext,
	reach: ChatSenderReach,
): Promise<ToolContext> {
	const member = ctx.userId
		? await findUngrantedMemberWorkspace({ userId: ctx.userId, slugOrId })
		: null;
	if (!member) {
		throw new CrossOrgAccessDenied(
			"Workspace is not available for this authorization."
		);
	}
	return {
		...ctx,
		organizationId: member.id,
		memberRole: member.role,
		personalMemoryPrincipal: ctx.personalMemoryPrincipal === ctx.userId ? ctx.userId : null,
		agentId: member.id === reach.homeOrganizationId ? reach.homeAgentId : null,
	};
}

interface BuildClientSDKOptions {
	mode?: SDKMode;
	allowCrossOrg?: boolean;
	/**
	 * Forwarded onto every handler's `ToolContext.abortSignal`. Handlers that
	 * opt in (e.g. `query_sql` / `client.query`) stop their work on this
	 * signal, so the awaiting caller unblocks immediately on script timeout and
	 * a bounded read's running statement is cancelled on Postgres — see
	 * `ToolContext.abortSignal` for the full caveat.
	 */
	abortSignal?: AbortSignal;
}

export function buildClientSDK(
	ctx: AccountToolContext,
	env: Env,
	opts?: BuildClientSDKOptions
): ClientSDK {
	const mode: SDKMode = opts?.mode ?? "full";
	const allowCrossOrg = opts?.allowCrossOrg ?? ctx.allowCrossOrg ?? false;
	// ClientSDK calls are headless even when the outer MCP session supports
	// Apps. An inline result card belongs to the directly advertised tool call
	// that produced it (save_memory, get_approval, …); a nested
	// client.knowledge.save inside run_sdk has no card of its own, so it must
	// keep the compact SDK receipt instead of echoing the saved payload into a
	// headless result.
	const headlessCtx: AccountToolContext = {
		...ctx,
		mcpAppsSupported: false,
		headlessResult: true,
		// Nested SDK calls are explicit single-workspace operations. Only the
		// directly invoked search tool may use the bare-session federation bit.
		directSearchFederation: false,
	};
	ctx = opts?.abortSignal
		? { ...headlessCtx, abortSignal: opts.abortSignal }
		: headlessCtx;

	function namespace<T extends object>(name: string, value: T): T {
		if (mode === "read") {
			for (const method of Object.keys(value)) {
				if (METHOD_METADATA[`${name}.${method}`]?.access !== "read") {
					delete (value as Record<string, unknown>)[method];
				}
			}
			Object.freeze(value);
		}
		return value;
	}

	const sdk: ClientSDK = {
		get agents() { return namespace("agents", buildAgentsNamespace(requireWorkspaceContext(ctx), env)); },
		get entities() { return namespace("entities", buildEntitiesNamespace(requireWorkspaceContext(ctx), env)); },
		get entitySchema() { return namespace("entitySchema", buildEntitySchemaNamespace(requireWorkspaceContext(ctx), env)); },
		get catalog() { return namespace("catalog", buildCatalogNamespace(requireWorkspaceContext(ctx), env)); },
		get connections() { return namespace("connections", buildConnectionsNamespace(requireWorkspaceContext(ctx), env)); },
		get feeds() { return namespace("feeds", buildFeedsNamespace(requireWorkspaceContext(ctx), env)); },
		get authProfiles() { return namespace("authProfiles", buildAuthProfilesNamespace(requireWorkspaceContext(ctx), env)); },
		get inferenceProviders() { return namespace("inferenceProviders", buildInferenceProvidersNamespace(requireWorkspaceContext(ctx), env)); },
		get operations() { return namespace("operations", buildOperationsNamespace(requireWorkspaceContext(ctx), env)); },
		get automations() { return namespace("automations", buildAutomationsNamespace(requireWorkspaceContext(ctx), env)); },
		get classifiers() { return namespace("classifiers", buildClassifiersNamespace(requireWorkspaceContext(ctx), env)); },
		get skills() { return namespace("skills", buildSkillsNamespace(requireWorkspaceContext(ctx), env)); },
		get views() { return namespace("views", buildViewsNamespace(requireWorkspaceContext(ctx), env)); },
		get knowledge() { return namespace("knowledge", buildKnowledgeNamespace(requireWorkspaceContext(ctx), env)); },
		get metrics() { return namespace("metrics", buildMetricsNamespace(requireWorkspaceContext(ctx), env)); },
		get notifications() { return namespace("notifications", buildNotificationsNamespace(requireWorkspaceContext(ctx), env)); },
		get devices() { return namespace("devices", buildDevicesNamespace(requireWorkspaceContext(ctx))); },
		get schedules() { return namespace("schedules", buildSchedulesNamespace(requireWorkspaceContext(ctx), env)); },
		get organizations() { return namespace("organizations", buildOrganizationsNamespace(ctx)); },
		get conversations() {
			return namespace("conversations", {
				setTitle: buildMcpConversationTitle(ctx),
				get manage() { return buildConversationsNamespace(requireWorkspaceContext(ctx), env).manage; },
				get list() { return buildConversationsNamespace(requireWorkspaceContext(ctx), env).list; },
				get get() { return buildConversationsNamespace(requireWorkspaceContext(ctx), env).get; },
				get send() { return buildConversationsNamespace(requireWorkspaceContext(ctx), env).send; },
			});
		},

		async org(slugOrId) {
			const targetCtx = await resolveCrossOrgToolContext(
				slugOrId,
				ctx,
				allowCrossOrg,
			);
			return buildClientSDK(targetCtx, env, {
				mode,
				allowCrossOrg,
				abortSignal: ctx.abortSignal,
			});
		},

		// A getter, like the workspace namespaces, so resolving `client.query` on an
		// unselected account client is what reports that it needs a workspace.
		get query() {
			const workspaceCtx = requireWorkspaceContext(ctx);
			return async (querySql: string, options?: { window_token?: string; connection?: string }) => {
				// Read-tier parity with `query_sql` / `metric_series`: members may query
				// operational tables; auth/identity tables stay admin-only per-query.
				const isAdmin = isAdminOrOwnerRole(workspaceCtx.memberRole);
				const optionKeys = ["window_token", "connection"] as const;
				if (options !== undefined && (options === null || typeof options !== "object" || Array.isArray(options) ||
					Object.keys(options).some((key) => !(optionKeys as readonly string[]).includes(key)) ||
					optionKeys.some((key) => options[key] !== undefined && (typeof options[key] !== "string" || !options[key])))) {
					throw new ToolUserError("client.query options accept only a non-empty window_token or connection string.", 400, "VALIDATION");
				}
				if (options?.connection) {
					if (options.window_token) {
						throw new ToolUserError("client.query window_token cannot be combined with connection.", 400, "VALIDATION");
					}
					return queryConnection(workspaceCtx, isAdmin, options.connection, querySql);
				}
				const window = options?.window_token
					? await resolveWindowQueryContext(options.window_token, env, workspaceCtx, getDb())
					: undefined;
				const readRestrictions = await entityReadRestrictions(getDb(), workspaceCtx);
				// The callers here are user-authored code (run_sdk, Automation
				// scripts), so the allowlisted columns always apply and member data
				// follows the caller's role, or an Automation script's creator role.
				const scoped = validateAndScopeQuery(querySql, workspaceCtx.organizationId, {
					window,
					includeCatalog: true,
					userId: authzScopeFromToolContext(workspaceCtx).principal,
					personalMemoryPrincipal: authzScopeFromToolContext(workspaceCtx).personalMemoryPrincipal,
					safeColumns: SAFE_COLUMN_DEFS,
					restrictedTables: isAdminOrOwnerRole(memberReadRole(workspaceCtx))
						? undefined
						: ADMIN_ONLY_QUERYABLE_TABLES,
					// Workspace-identity audit rows are owner/admin-only; ordinary
					// members running client.query must not surface them.
					excludeWorkspaceAudit: !canReadWorkspaceIdentity(workspaceCtx),
					// $member entity rows carry PII reserved by the manage_entity
					// read policy; ordinary members must not bypass it via raw SQL.
					excludeMemberEntities: !canReadWorkspaceIdentity(workspaceCtx),
					// The calling agent's or Automation's record read blocks.
					entityReadRestrictions: readRestrictions,
				});
				await recordSqlReads(getDb(), workspaceCtx, scoped.scope, scoped.tableRefs);
				// Outer LIMIT caps rows at the source so a broad SELECT can't
				// materialize an unbounded result set host-side.
				const boundedSql = `SELECT * FROM (${scoped.sql.replace(/;\s*$/, "")}) AS __q LIMIT ${CLIENT_QUERY_MAX_ROWS}`;
				let rows: Record<string, unknown>[];
				try {
					rows = await boundedQuery(getDb(), boundedSql, scoped.params as unknown[], {
						signal: workspaceCtx.abortSignal,
						statementTimeoutMs: QUERY_SQL_STATEMENT_TIMEOUT_MS,
						fence: scoped.scope,
					});
				} catch (error) {
					// A caller that left keeps the abort reason `boundedQuery` threw.
					if (workspaceCtx.abortSignal?.aborted) throw error;
					// Same SQLSTATE mapping and message as `query_sql`.
					const failure = classifyReadQueryFailure(error);
					throw new ToolUserError(failure.message, toolErrorHttpStatus(failure.code), failure.code);
				}
				return rows.map((r) => ({ ...r }));
			};
		},

		log(message, data) {
			// biome-ignore lint/suspicious/noConsole: structured-log fallback; collected from pod stdout in prod.
			console.log(`[client-sdk] ${message}`, data ?? {});
		},
	};

	bindClientContext(sdk, ctx);
	if (allowCrossOrg && !ctx.organizationId) {
		// An unselected account client runs each workspace method through
		// `client.org(<sole live grant>)`, resolved again per call so a removed
		// membership or changed role applies to the very next one.
		const accountCtx = ctx;
		bindRootCallClient(sdk, async (path) => {
			if (!rootPathNeedsWorkspace(sdk, path)) return null;
			const liveGrant = await readDefaultableGrant(accountCtx);
			if (!liveGrant) return null;
			const sole = pickSoleGrant(accountCtx, liveGrant);
			// No sole grant: the selection error names the grant just read.
			if (!sole) throw workspaceSelectionError(accountCtx, liveGrant);
			const targetCtx = bindGrantedWorkspace(accountCtx, sole);
			await enforceInboundPreToolGuardrails(targetCtx);
			return buildClientSDK(targetCtx, env, { mode, allowCrossOrg, abortSignal: accountCtx.abortSignal });
		});
	}
	if (mode === "read") Object.freeze(sdk);
	return sdk;
}

/**
 * Whether `path` on an unselected account client acts in a workspace, read
 * off the client itself: every workspace member (namespace getters, `query`)
 * resolves through `requireWorkspaceContext`, which refuses before any work,
 * while account members (`organizations`, `conversations.setTitle`, `log`)
 * resolve without one.
 */
function rootPathNeedsWorkspace(client: ClientSDK, path: string): boolean {
	const [member, method] = path.split(".");
	try {
		const resolved = (client as unknown as Record<string, Record<string, unknown> | undefined>)[member!];
		if (method !== undefined) void resolved?.[method];
		return false;
	} catch (error) {
		if (error instanceof WorkspaceSelectionRequired) return true;
		throw error;
	}
}
