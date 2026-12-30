import type { Context } from "hono";
import { type HumanMintedPatScope, isTokenDerivedSession, POLICY_WRITE_SCOPE } from "../auth/oauth/scopes";
import {
	canonicalConnectorPolicyScope,
	CONNECTOR_POLICY_CATEGORIES,
	type ConnectorPolicyCategory,
	POLICY_AUDIENCES,
	type PolicyAudience,
} from "../authz/connector-policy";
import {
	deleteEntityApprovalPolicy,
	type EntityApprovalPolicy,
	type EntityApprovalPolicyInput,
	isWriteResourceClass,
	listEntityApprovalPolicies,
	policyCoverageKey,
	resolveActingPrincipal,
	resolveConnectorPolicy,
	upsertEntityApprovalPolicy,
	validatePolicyKindAndNote,
} from "../authz/entity-policy";
import {
	configKeyHeldElsewhere,
	configKeyTaken,
	managedInCode,
	parseConfigKey,
	scopeConflict,
	writesConfigKeys,
} from "../authz/policy-config-key";
import { appKeyProblem } from "../authz/policy-principal";
import { defaultEffectFor, isLegalActionEffect, isWriteEffect, WRITE_ACTION_MANIFEST, type WriteAction, type WriteEffect } from "../authz/write-action-manifest";
import { getDb } from "../db/client";
import * as invalidationEmitter from "../events/emitter";
import { getOperationForConnection, listOperations } from "../operations/connector-operations";
import { limitsForTargets } from "../authz/operation-quota-usage";
import { resolvePolicyPerson } from "../authz/policy-person";
import { compileConnectionRowVisibility } from "../authz/connection-visibility";
import type { PolicyCallFacts, PolicyCodeResult } from "../authz/policy-code";
import { TARGET_FIELD } from "../authz/policy-conditions";
import { evaluatePolicyCodeConditions } from "../policies/custom";
import { qualifiedOperationKey } from "../tools/admin/manage_operations/handlers/shared";
import { policyDryRun, policyWriteTransaction } from "./policy-dry-run";

export function serializeEntityApprovalPolicy(policy: EntityApprovalPolicy) {
	return {
		id: policy.id,
		organization_id: policy.organizationId,
		resource_class: policy.resourceClass,
		principal_kind: policy.principalKind,
		principal_id: policy.principalId,
		operation_key: policy.operationKey,
		connector_key: policy.connectorKey,
		connection_id: policy.connectionId,
		operation_category: policy.operationCategory,
		target_agent_id: policy.targetAgentId,
		entity_type_slug: policy.entityTypeSlug,
		field_path: policy.fieldPath,
		entity_id: policy.entityId,
		create_mode: policy.createMode,
		update_mode: policy.updateMode,
		delete_mode: policy.deleteMode,
		// The full per-action effect map (incl. deny/execute), for the
		// agent Permissions UI which the create/update/delete triple can't express.
		effects: policy.effects,
		kind: policy.kind,
		note: policy.note,
		...(policy.audience === null ? {} : { audience: policy.audience }),
		...(policy.condition === null ? {} : { when: policy.condition }),
		...(policy.configKey === null ? {} : { config_key: policy.configKey }),
		approval_connection_id: policy.deliveryTarget.connectionId,
		approval_channel_id: policy.deliveryTarget.channelId,
		approval_team_id: policy.deliveryTarget.teamId,
		approval_channel_name: policy.deliveryTarget.channelName,
	};
}

export async function requireOrganizationSettingsAdmin(c: Context) {
	const organizationId = c.get("organizationId");
	const memberRole = c.get("memberRole");

	if (!organizationId) {
		return c.json({ error: "Organization context required" }, 401);
	}

	if (memberRole !== "owner" && memberRole !== "admin") {
		return c.json(
			{
				error: "forbidden",
				message: "Workspace settings require owner or admin access.",
			},
			403,
		);
	}

	const authSource = c.get("authSource");
	if (authSource === "pat") {
		return c.json(
			{
				error: "forbidden",
				message: "Use OAuth or a web session to change workspace settings.",
			},
			403,
		);
	}

	const scopes = c.get("mcpAuthInfo")?.scopes ?? [];
	if (authSource === "oauth" && !scopes.includes("mcp:admin")) {
		return c.json(
			{
				error: "forbidden",
				message: "Workspace settings changes require mcp:admin scope.",
			},
			403,
		);
	}

	return null;
}

/**
 * Workspace changes only a person may make: an owner/admin's own web session,
 * not one exchanged from a token. OAuth apps, PATs, and agent/worker tokens are
 * refused even with `mcp:admin`, so a connected app cannot widen its own
 * access. `acceptScopedToken` also admits an org-bound PAT carrying that
 * human-minted scope (such as `policies:write` for organization connector rules), which only such a session can
 * mint; it never reaches other settings.
 */
export function requireHumanWorkspaceAdmin(
	c: Context,
	{ acceptScopedToken }: { acceptScopedToken?: HumanMintedPatScope } = {},
) {
	const org = c.get("organizationId");
	if (!org || !c.get("user")?.id) return c.json({ error: "unauthorized" }, 401);
	if (!["owner", "admin"].includes(c.get("memberRole") ?? "")) return c.json({ error: "forbidden" }, 403);
	const auth = c.get("mcpAuthInfo");
	if (c.get("authSource") === "session" && !auth && !isTokenDerivedSession(c.get("session"))) return null;
	if (acceptScopedToken && c.get("authSource") === "pat" && auth?.organizationId === org &&
		auth.scopes.includes(acceptScopedToken) && !auth.agentId && !auth.workerId &&
		!auth.scopes.includes("device_worker:run")) return null;
	return c.json({
		error: "forbidden",
		message: acceptScopedToken
			? `Use an owner/admin web session or an explicitly granted ${acceptScopedToken} token.`
			: "This requires an owner/admin web session; connected apps and tokens cannot use it.",
	}, 403);
}

export async function agentExists(organizationId: string, agentId: string) {
	const rows = await getDb()`
    SELECT id FROM agents
    WHERE organization_id = ${organizationId} AND id = ${agentId}
    LIMIT 1
  `;
	return rows.length > 0;
}

function invalid(c: Context, message: string) {
	return c.json({ error: "invalid_request", message }, 400);
}

function optionalString(value: unknown, name: string): string | null {
	if (value === undefined || value === null) return null;
	if (typeof value !== "string" || !value.trim())
		throw new Error(`${name} must be a non-empty string or omitted.`);
	return value.trim();
}

/** `/explain`'s optional sample call input: a JSON object, at most 16 KB. */
function sampleInput(value: string | undefined): Record<string, unknown> | undefined {
	if (value === undefined) return undefined;
	let parsed: unknown;
	try {
		if (Buffer.byteLength(value, "utf8") > 16 * 1024) throw new Error();
		parsed = JSON.parse(value);
	} catch {
		throw new Error("input must be a JSON object of at most 16 KB.");
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
		throw new Error("input must be a JSON object of at most 16 KB.");
	if (Object.hasOwn(parsed, TARGET_FIELD)) throw new Error(`input can't contain "${TARGET_FIELD}", which Lobu sets itself.`);
	return parsed as Record<string, unknown>;
}

function optionalId(value: unknown, name: string): number | null {
	if (value === undefined || value === null) return null;
	const id = typeof value === "number" ? value : typeof value === "string" && /^[0-9]+$/.test(value) ? Number(value) : NaN;
	if (!Number.isSafeInteger(id) || id <= 0)
		throw new Error(`${name} must be a positive integer or omitted.`);
	return id;
}

export function parsePolicy(input: Record<string, unknown>, deleting: boolean): EntityApprovalPolicyInput {
	const resourceClass =
		deleting && typeof input.resource_class === "string"
			? input.resource_class.trim()
			: input.resource_class;
	if (!isWriteResourceClass(resourceClass))
		throw new Error(
			`resource_class must be one of ${Object.keys(WRITE_ACTION_MANIFEST).join(", ")}.`,
		);
	const policy: EntityApprovalPolicyInput = {
		resourceClass,
		preserveDelivery: true,
	};
	const fields = [
		["entity_type_slug", "entityTypeSlug", "entity"],
		["target_agent_id", "targetAgentId", "agent_config"],
		["operation_key", "operationKey", "connector_action"],
		["connector_key", "connectorKey", "connector_action"],
	] as const;
	for (const [wire, field, owner] of fields) {
		const value = optionalString(input[wire], wire);
		if (value !== null && resourceClass !== owner)
			throw new Error(`${wire} is only valid for resource_class '${owner}'.`);
		policy[field] = value;
	}
	policy.connectionId = optionalId(input.connection_id, "connection_id");
	const category = optionalString(input.operation_category, "operation_category");
	if (category !== null && !CONNECTOR_POLICY_CATEGORIES.includes(category as ConnectorPolicyCategory))
		throw new Error(`operation_category must be one of ${CONNECTOR_POLICY_CATEGORIES.join(", ")}.`);
	policy.operationCategory = category as ConnectorPolicyCategory | null;
	if ((policy.connectionId !== null || category !== null) && resourceClass !== "connector_action")
		throw new Error("connection_id and operation_category are only valid for resource_class 'connector_action'.");
	const audience = optionalString(input.audience, "audience");
	if (audience !== null && !POLICY_AUDIENCES.includes(audience as PolicyAudience))
		throw new Error(`audience must be one of ${POLICY_AUDIENCES.join(", ")}.`);
	policy.audience = audience as PolicyAudience | null;
	if (policy.connectorKey && policy.connectionId)
		throw new Error("Specify connector_key or connection_id, not both.");
	if (policy.operationKey && policy.operationCategory)
		throw new Error("Specify operation_key or operation_category, not both.");
	if (resourceClass === "connector_action") Object.assign(policy, canonicalConnectorPolicyScope(policy));
	if (deleting) return policy;
	const effects = input.effects;
	if (!effects || typeof effects !== "object" || Array.isArray(effects))
		throw new Error("effects must be a JSON object.");
	// PUT replaces the entire effect map: reject invalid entries instead of
	// silently dropping restrictions already stored for this scope.
	policy.effects = {};
	for (const [action, effect] of Object.entries(effects)) {
		if (
			!isWriteEffect(effect) ||
			!isLegalActionEffect(resourceClass, action as WriteAction, effect)
		) {
			throw new Error(`Illegal effect for ${resourceClass}: '${action}' = '${String(effect)}'.`);
		}
		policy.effects[action as WriteAction] = effect;
	}
	return policy;
}

export async function validateConnectorPolicyTarget(
	organizationId: string,
	policy: EntityApprovalPolicyInput,
	discoveryUserId: string | null,
): Promise<string | null> {
	const sql = getDb();
	if (policy.connectorKey) {
		const rows = await sql`SELECT key FROM connector_definitions
        WHERE organization_id = ${organizationId} AND key = ${policy.connectorKey} AND status = 'active' LIMIT 1`;
		if (!rows.length) return "Connector not found in this workspace.";
	}
	if (policy.connectionId) {
		const rows = await sql`SELECT c.id FROM connections c
        JOIN connector_definitions cd ON cd.organization_id = c.organization_id AND cd.key = c.connector_key AND cd.status = 'active'
        WHERE c.organization_id = ${organizationId} AND c.id = ${policy.connectionId} AND c.deleted_at IS NULL LIMIT 1`;
		if (!rows.length) return "Connection not found in this workspace.";
	}
	if (policy.operationKey) {
		const catalog = await listOperations({
			organizationId,
			discoveryUserId,
			connectorKey: policy.connectorKey ?? undefined,
			connectionId: policy.connectionId ?? undefined,
			includeInputSchema: false,
			includeOutputSchema: false,
			limit: Number.MAX_SAFE_INTEGER,
		});
		if (
			!catalog.operations.some(
				(op) => qualifiedOperationKey(op.connector_key, op.operation_key) === policy.operationKey,
			)
		) {
			return `Unknown connector operation '${policy.operationKey}' for this workspace.`;
		}
	}
	return null;
}

/**
 * The organization's policy floor. An owner/admin session or OAuth admin reads it,
 * and so does a policies:write token, which `lobu apply` uses to diff schema rules.
 */
export async function requirePolicyFloorReader(c: Context) {
	return c.get("authSource") === "pat"
		? requireHumanWorkspaceAdmin(c, { acceptScopedToken: POLICY_WRITE_SCOPE })
		: requireOrganizationSettingsAdmin(c);
}

/** Both org and agent policy writes share validation, authority, and persistence. */
export async function writePermissionPolicy(c: Context) {
	const deleting = c.req.method === "DELETE";
	let input: unknown;
	try {
		// A DELETE names its rule in the query, beside `dry_run`.
		const { dry_run: _dryRun, ...query } = deleting ? c.req.query() : {};
		input = deleting ? query : await c.req.json();
	} catch {
		input = undefined;
	}
	const agentId = c.req.param("agentId") ?? null;
	// A schema rule declared in lobu.config is written by a policies:write token.
	const keyed = !!input && typeof input === "object" && !Array.isArray(input) && "config_key" in input;
	const authError = requireHumanWorkspaceAdmin(c, keyed && !agentId ? { acceptScopedToken: POLICY_WRITE_SCOPE } : {});
	if (authError) return authError;
	const organizationId = c.get("organizationId");
	if (!organizationId) return c.json({ error: "Organization context required" }, 401);
	// Only the organization's rules take a dry run (`?dry_run=1`); an agent's are unchanged.
	const dryRun = agentId ? false : policyDryRun(c);
	if (dryRun instanceof Response) return dryRun;
	if (input === undefined) return invalid(c, "Request body must be JSON.");
	if (!input || typeof input !== "object" || Array.isArray(input))
		return invalid(c, "Request body must be a JSON object.");
	// Conditions are set only through the connector rule collection; never drop one silently here.
	if ("when" in input) return invalid(c, "when is only accepted by /write-permissions/connector-actions.");
	let policy: EntityApprovalPolicyInput;
	try {
		policy = parsePolicy(input as Record<string, unknown>, deleting);
		// This path writes grants only, so it refuses guardrail-only fields with a 400.
		validatePolicyKindAndNote(policy);
		if (keyed) {
			if (policy.resourceClass !== "entity_schema" || agentId)
				throw new Error("config_key is accepted here only on organization schema rules.");
			policy.configKey = parseConfigKey((input as Record<string, unknown>).config_key, "config_key");
		}
	} catch (error) {
		return invalid(c, (error as Error).message);
	}
	if (policy.resourceClass === "connector_action" && !agentId) {
		return invalid(c, "Manage organization connector rules through /write-permissions/connector-actions.");
	}
	policy.principalKind = agentId ? "agent" : null;
	policy.principalId = agentId;
	if (policy.configKey && !writesConfigKeys(c)) return managedInCode(c, policy.configKey);
	// Deletes must remain possible after a target disappears from the catalog.
	if (!deleting) {
		if (agentId && !(await agentExists(organizationId, agentId))) {
			return c.json(
				{
					error: "not_found",
					message: `Agent '${agentId}' not found in this workspace.`,
				},
				404,
			);
		}
		if (policy.targetAgentId && !(await agentExists(organizationId, policy.targetAgentId))) {
			return invalid(c, `Unknown target agent '${policy.targetAgentId}' for this workspace.`);
		}
		const targetError = await validateConnectorPolicyTarget(organizationId, policy, c.get("user")?.id ?? null);
		if (targetError) return invalid(c, targetError);
	}
	const result = await policyWriteTransaction(c, organizationId, dryRun, async (tx) => {
		// A rule declared in lobu.config and one set here never decide the same action of one scope.
		if (!deleting) {
			const coverage = policyCoverageKey(policy);
			for (const twin of await listEntityApprovalPolicies(organizationId, policy.resourceClass, tx)) {
				if ((twin.configKey === null) === (policy.configKey == null) || policyCoverageKey(twin) !== coverage) continue;
				const [keyed, page] = policy.configKey ? [policy.effects ?? {}, twin.effects] : [twin.effects, policy.effects ?? {}];
				const shared = sharedActions(twin.resourceClass, keyed, page);
				if (!shared.length) continue;
				return twin.configKey === null
					? scopeConflict(c, policy.configKey!, pageRuleTitle(twin.resourceClass, twin.effects, shared))
					: scopeConflict(c, twin.configKey!, null);
			}
		}
		// Checked last, as in every policy collection: a key that another
		// collection holds is the only conflict lobu apply's dry run expects,
		// for an entry it moves there first.
		if (policy.configKey) {
			const taken = await configKeyHeldElsewhere(tx, organizationId, [policy.configKey], (row) =>
				row.resource_class === "entity_schema" && row.principal_kind === null);
			if (taken !== null) return configKeyTaken(c, taken);
		}
		return c.json(deleting
			? { deleted: await deleteEntityApprovalPolicy({ ...policy, organizationId }, tx) }
			: { policy: serializeEntityApprovalPolicy(await upsertEntityApprovalPolicy(organizationId, policy, tx)) });
	});
	if (result.status === 200 && !dryRun) {
		invalidationEmitter.emit(organizationId, {
			keys: ["write-permissions", "agent-permissions"],
		});
	}
	return result;
}

type Effects = Partial<Record<WriteAction, WriteEffect>>;

/**
 * Actions a lobu.config rule decides that a rule set in the page also decides.
 * A page rule that leaves an action at its default decides nothing for it: the
 * page saves every action of a schema rule, and the default never tightens.
 */
function sharedActions(resourceClass: EntityApprovalPolicy["resourceClass"], keyed: Effects, page: Effects): WriteAction[] {
	return (Object.keys(keyed) as WriteAction[]).filter((action) =>
		keyed[action] !== undefined && page[action] !== undefined && page[action] !== defaultEffectFor(resourceClass, action));
}

const SCHEMA_ACTION_WHAT: Partial<Record<WriteAction, string>> = {
	create_type: "create record types",
	update_type: "edit record types",
	delete_type: "delete record types",
	create_relationship_type: "create relationship types",
	update_relationship_type: "edit relationship types",
	delete_relationship_type: "delete relationship types",
};

function listOf(items: string[]): string {
	return items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} or ${items[items.length - 1]}`;
}

/**
 * The title the Policies page lists a page rule under: its actions that share
 * the effect of the first `shared` action, the ones it departs from the default on.
 */
function pageRuleTitle(resourceClass: EntityApprovalPolicy["resourceClass"], effects: Effects, shared: WriteAction[]): string {
	const effect = effects[shared[0]!];
	const actions = (Object.keys(effects) as WriteAction[]).filter((action) =>
		effects[action] === effect && effect !== defaultEffectFor(resourceClass, action));
	const what = listOf(actions.map((action) => SCHEMA_ACTION_WHAT[action] ?? action));
	return what.charAt(0).toUpperCase() + what.slice(1);
}

const CATEGORY_WHAT: Record<string, string> = {
	read: "reads",
	write: "any write",
	destructive: "destructive writes",
	non_destructive: "non-destructive writes",
	unknown: "unlabelled writes",
};
const AUDIENCE_WHERE: Record<string, string> = {
	workspace: "where the whole workspace can see",
	external: "where people outside the workspace can see",
};

/** A connector rule's title as the Policies page lists it: who · what · where. */
export async function connectorRuleTitle(organizationId: string, userId: string | null, who: string, rule: EntityApprovalPolicy) {
	const catalog = await permissionPolicyCatalog(organizationId, userId);
	const connectorName = (key: string) => catalog.connectors.find((connector) => connector.key === key)?.name ?? key;
	const what = rule.operationKey
		? catalog.connector_operations.find((op) => op.operation_key === rule.operationKey)?.name ??
			rule.operationKey.slice(rule.operationKey.lastIndexOf("::") + 2)
		: rule.operationCategory ? CATEGORY_WHAT[rule.operationCategory] ?? rule.operationCategory : "any action";
	const connection = rule.connectionId === null ? undefined : catalog.connections.find((c) => c.id === rule.connectionId);
	const where = rule.connectionId !== null
		? `on ${connection ? connection.display_name || connectorName(connection.connector_key) : `connection ${rule.connectionId}`}`
		: rule.connectorKey ? `on ${connectorName(rule.connectorKey)}` : "on any connector";
	return [who, what, rule.audience ? `${where}, ${AUDIENCE_WHERE[rule.audience]}` : where].join(" · ");
}

/** Metadata stays inspectable even when policy blocks execution. */
export async function permissionPolicyCatalog(organizationId: string, discoveryUserId: string | null) {
	const sql = getDb();
	const visible = compileConnectionRowVisibility({organizationId,principal:discoveryUserId},"c");
	const [catalog, connectors, connections] = await Promise.all([
		listOperations({ organizationId, discoveryUserId, includeInputSchema: false, includeOutputSchema: false, limit: Number.MAX_SAFE_INTEGER }),
		sql<{ key: string; name: string }>`SELECT key, name FROM connector_definitions
      WHERE organization_id = ${organizationId} AND status = 'active' ORDER BY name, key`,
		sql<{ id: number; connector_key: string; display_name: string | null }>`SELECT c.id, c.connector_key, c.display_name FROM connections c
      WHERE c.organization_id = ${organizationId} AND c.deleted_at IS NULL ${sql.unsafe(visible)} ORDER BY c.id`,
	]);
	return {
		connector_operations: catalog.operations.map((op) => ({
			operation_key: qualifiedOperationKey(op.connector_key, op.operation_key),
			name: op.name,
			connector_key: op.connector_key,
			connector_name: op.connector_name,
			kind: op.kind,
			destructive: op.annotations?.destructiveHint ?? null,
		})),
		connectors,
		connections: connections.map((connection) => ({ ...connection, id: Number(connection.id) })),
		operation_categories: CONNECTOR_POLICY_CATEGORIES,
	};
}

/** Everything a permission matrix can offer as an exception: entity types, the connector catalog and agents. */
export async function permissionMatrixOptions(organizationId: string, discoveryUserId: string | null) {
	// Types the org can create/update entities for: its own PLUS any public-catalog
	// org's (visibility='public') — the same local-or-public resolution entity
	// creation uses. The write gate keys on the slug, so a catalog-backed type
	// (e.g. `company`) must be offerable as a per-type exception. Dedupe by slug,
	// preferring the org-owned row. `$`-prefixed types are platform-managed
	// system types, so omit them from operator-authored entity mutation policies.
	const entityTypes = await getDb()<{ slug: string; name: string; icon: string | null }>`
    SELECT slug, name, icon FROM (
      SELECT DISTINCT ON (et.slug) et.slug, et.name, et.icon
      FROM entity_types et
      LEFT JOIN organization o ON o.id = et.organization_id
      WHERE et.deleted_at IS NULL
        AND et.slug NOT LIKE '$%'
        AND (et.organization_id = ${organizationId} OR o.visibility = 'public')
      ORDER BY et.slug, (et.organization_id = ${organizationId}) DESC, et.id ASC
    ) t
    ORDER BY name ASC
  `;
	const catalog = await permissionPolicyCatalog(organizationId, discoveryUserId);
	const agents = await getDb()<{ id: string; name: string }>`
    SELECT id, name FROM agents
    WHERE organization_id = ${organizationId}
    ORDER BY name ASC, id ASC
  `;
	return { entity_types: entityTypes, ...catalog, agents };
}

/** Admin inspection resolves stored metadata; query parameters cannot relabel operations. */
export async function explainPermissionPolicy(c: Context) {
	const authError = await requireOrganizationSettingsAdmin(c);
	if (authError) return authError;
	const organizationId = c.get("organizationId");
	if (!organizationId) return c.json({ error: "Organization context required" }, 401);
	let connectionId: number | null;
	let automationId: number | null;
	let operationKey: string | null;
	let agentId: string | null;
	let appKey: string | null;
	let input: Record<string, unknown> | undefined;
	try {
		connectionId = optionalId(c.req.query("connection_id"), "connection_id");
		input = sampleInput(c.req.query("input"));
		automationId = optionalId(c.req.query("automation_id"), "automation_id");
		operationKey = optionalString(c.req.query("operation_key"), "operation_key");
		agentId = optionalString(c.req.query("agent_id"), "agent_id");
		appKey = optionalString(c.req.query("app_key"), "app_key");
	} catch (error) {
		return invalid(c, (error as Error).message);
	}
	if (!connectionId || !operationKey || [agentId, automationId, appKey].filter((requester) => requester).length > 1)
		return invalid(c, "Specify connection_id and operation_key, with at most one agent_id, automation_id or app_key.");
	const appKeyError = appKey ? appKeyProblem(appKey, "app_key") : null;
	if (appKeyError) return invalid(c, appKeyError);
  const sql=getDb();
  const visibility=compileConnectionRowVisibility({organizationId,principal:c.get("user")?.id??null},"c");
  const visible=await sql`SELECT c.id FROM connections c WHERE c.organization_id=${organizationId} AND c.id=${connectionId} AND c.deleted_at IS NULL ${sql.unsafe(visibility)}`;
  if (!visible.length) return c.json({error:"not_found",message:"Operation not found on this connection."},404);
	const resolved = await getOperationForConnection(organizationId, connectionId, operationKey);
	if (!resolved) return c.json({ error: "not_found", message: "Operation not found on this connection." }, 404);
	const actor = await resolveActingPrincipal(getDb(), {
		organizationId,
		userId: c.get("user")?.id,
		agentId,
		sessionAutomationId: automationId,
		appId: appKey,
	});
	// "A person" is previewed as a person in the web app, whom rules never stop (`isPersonInWebApp`).
	const exempt = actor.kind === "user";
	// The sample call's person: an Automation's creator, otherwise the admin asking.
	const person=await resolvePolicyPerson(sql,{organizationId,userId:c.get("user")?.id??null},actor);
	const caller = { kind: actor.kind, id: actor.id };
	// With a sample input, code conditions run live on it with the evaluator admission uses. An
	// agent's preview call starts a conversation with nothing in it yet; other callers have none.
	const facts: Omit<PolicyCallFacts, "target"> | null = input === undefined ? null : {
		connector: resolved.connection.connector_key, operation: resolved.operation.operation_key, connection_id: connectionId,
		input, caller, person, conversation: actor.kind === "agent" ? { id: "preview", operations: [], truncated: false } : null,
	};
	const results: PolicyCodeResult[] = [];
	const decide = { organizationId, connectionId, operation: resolved.operation, actor, person: exempt, input, sql };
	const result = await resolveConnectorPolicy({ ...decide, ...(facts ? { code: { mode: "live" as const, results, facts: async () => facts,
		evaluate: (requests: Parameters<typeof evaluatePolicyCodeConditions>[1], known: PolicyCallFacts) =>
			evaluatePolicyCodeConditions(organizationId, requests, known) } } : {}) });
	// A condition this preview could not decide (no input, an unanswered classify condition, or
	// code that could not run) leaves the result conditional: the strict side above, and the
	// lenient side below. A code condition that ran and failed is decided, as a fixed outcome in
	// both passes: it fails closed and never shadows, exactly as enforcement treats it.
	const otherwise = await resolveConnectorPolicy({ ...decide, unknownConditions: "lenient",
		...(facts ? { code: { mode: "replay" as const, facts: async () => facts, results } } : {}) });
	// Custom usage limits are evaluated for the sample input; nothing is charged.
	const [limits]=await limitsForTargets(sql,organizationId,[{key:qualifiedOperationKey(resolved.connection.connector_key,resolved.operation.operation_key),connectionId}],"manager",
		{person,...(input === undefined ? {} : { sample: { input, caller } })});
	return c.json({
		effect: result.effect, rule_ids: result.ruleIds, reason: result.reason, rules: result.rules, limits,
		...(exempt ? { exemption: "person_in_web_app", message: "People acting in the web app aren't stopped by rules." } : {}),
		...(otherwise.effect !== result.effect ? { conditional: true, effect_otherwise: otherwise.effect } : {}),
		...(results.length ? { conditions: results.map((entry) => ({ rule_id: entry.rule, index: entry.condition, result: entry.result,
			...(entry.error ? { error: entry.error } : {}) })) } : {}),
	});
}
