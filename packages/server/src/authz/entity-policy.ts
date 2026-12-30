/**
 * Entity mutation policy — the single decision layer for whether an agent or
 * automation write to an entity applies immediately or queues a durable approval.
 *
 * Two inputs, one decision:
 *  - Built-in invariants that no org policy can disable: writes never cross
 *    organizations, and a non-human write to a human-owned field always needs
 *    approval (field ownership is how a user pins a value).
 *  - The org's persisted `write_approval_policies` rows: per-action
 *    auto/approval modes, scoped global → entity type → field → single entity
 *    (entity_id), most specific row wins. Rows also carry the Slack delivery
 *    target for approval notifications.
 *
 * Human edits are never gated here — role restrictions for humans live in the
 * tool-access tier (e.g. manage_entity delete is owner/admin).
 *
 * The `user` policy principal represents account authority, including unbound
 * OAuth/PAT clients acting under that account's grant. It does not prove a
 * manual edit: field ownership and classifier ground truth separately check
 * authenticated transport context. Reclassifying those clients as agents here
 * would also change configuration, operation cancellation, and delete policy.
 *
 * Gated paths: manage_entity create/update/delete and automation window promotion
 * (promote-keyed-entities). Ingestion-infrastructure writes (entity-link-upsert
 * identity stubs, classifier extraction) are exempt BY DESIGN — they are
 * high-volume provenance plumbing, not collaboration edits; gating them would
 * flood approvals. Any new user-facing entity write path MUST call this module.
 */
import { type DbClient, getDb, pgBigintArray, pgTextArray } from "../db/client";
import { loadCallerActionAllowlists } from "./caller-action-allowlist";
import {
	type ConditionOutcome,
	type ConnectorPolicyCategory,
	type ConnectorPolicyKind,
	type ConnectorPolicyScope,
	canonicalConnectorPolicyScope,
	destinationAudienceMatters,
	evaluateConnectorPolicy,
	type PolicyAudience,
} from "./connector-policy";
import { classifyDestination, type DestinationLookup } from "./destination-audience";
import {
	classifiedFrom,
	classifyPolicyConditions,
	type PolicyClassifyLookup,
	type PolicyClassifyRequest,
} from "./policy-classify";
import {
	codeConditionError,
	knownCodeResult,
	type PolicyCodeLookup,
	type PolicyCodeRequest,
	type PolicyCodeResult,
} from "./policy-code";
import { parsePolicyConditions, policyConditionsKey, readsTarget, type StoredPolicyConditions, TARGET_FIELD } from "./policy-conditions";
import { parsePolicyToolPatterns, type PolicyHook } from "./policy-hooks";
import { resolveCallTarget } from "../operations/review-target";
import { resolveEntityCreator } from "../utils/resolve-entity-creator";
import {
	WRITE_ACTION_MANIFEST,
	type WriteAction,
	type WriteEffect,
	defaultEffectFor,
	isLegalActionEffect,
	isWriteEffect,
	writeEffectRank,
} from "./write-action-manifest";

export type EntityPolicyDecision = "allow" | "deny" | "require_approval";
export type EntityPolicyPrincipalKind = "user" | "agent" | "automation" | "app";
export type EntityMutationAction = "read" | "create" | "update" | "delete";

/**
 * Which class of write a policy row governs. `entity` is the original class;
 * `agent_config` gates manage_agents read/list/get + create/update/delete;
 * `connector_action` gates connector operation execution; `skill_config` gates
 * the workspace skill library (manage_skills). The setup classes are mapped to
 * tool actions in `action-governance.ts`: `connection` (connections and feeds),
 * `connector` (installed connector code), `credential` (sign-ins and model
 * provider keys), `workspace_config` (schedules, views, navigation,
 * classifiers), `relationship` (record links), `memory` (saved notes) and
 * `message` (notifications and messages sent). All share this
 * table + resolver so a new class is a value, not a schema change (see
 * docs/plans/write-gate-generalization.md).
 */
export type WriteResourceClass =
	| "entity"
	| "agent_config"
	| "connector_action"
	| "entity_schema"
	| "skill_config"
	| "connection"
	| "connector"
	| "credential"
	| "workspace_config"
	| "relationship"
	| "memory"
	| "message";

export function isWriteResourceClass(
	value: unknown,
): value is WriteResourceClass {
	return typeof value === "string" && Object.hasOwn(WRITE_ACTION_MANIFEST, value);
}

/**
 * A non-human principal a policy row may target. NULL principal = any of this kind.
 * `app` ids come only from `deriveAppPrincipalId` (`auth/app-principal.ts`).
 */
export type PolicyPrincipalKind = "agent" | "automation" | "app";

export interface EntityApprovalDeliveryTarget {
	connectionId: string | null;
	channelId: string | null;
	teamId: string | null;
	channelName: string | null;
}

export interface EntityApprovalPolicy extends Required<ConnectorPolicyScope> {
	id: number;
	organizationId: string;
	resourceClass: WriteResourceClass;
	/** Non-human principal this row targets; NULL = any principal of its kind. */
	principalKind: PolicyPrincipalKind | null;
	principalId: string | null;
	/** Connector operation this row scopes to (connector_action only); NULL = the
	 * blanket row governing every operation. */
	operationKey: string | null;
	/** agent_config exception: target agents.id; NULL = any target. */
	targetAgentId: string | null;
	entityTypeSlug: string | null;
	fieldPath: string | null;
	entityId: number | null;
	createMode: WriteEffect;
	updateMode: WriteEffect;
	deleteMode: WriteEffect;
	/**
	 * The effect this policy attaches to each action it declares, from the child
	 * write_policy_action_effects rows. The create/update/delete convenience
	 * fields above mirror this map (entity/agent_config); connector_action carries
	 * only `execute` here and leaves the mode fields at their class defaults.
	 */
	effects: Partial<Record<WriteAction, WriteEffect>>;
	/** Grants fold narrowest-wins; guardrails (connector_action only) can only tighten. */
	kind: ConnectorPolicyKind;
	/** Human reason shown when this rule decides a held or blocked run. */
	note: string | null;
	/** Guardrails only: applies where at least this audience sees the write; null = every destination. */
	audience: PolicyAudience | null;
	/**
	 * connector_action only: conditions on the operation input that must all
	 * hold for the rule to apply (`when`); null = always. Kept as stored, so a
	 * condition this runtime cannot read is evaluated as unknown, never dropped.
	 */
	condition: StoredPolicyConditions;
	hook: PolicyHook;
	toolPatterns: string[] | null;
	/** The key of the lobu.config entry that manages this rule; null = set in the Policies page. */
	configKey: string | null;
	deliveryTarget: EntityApprovalDeliveryTarget;
}

export interface EntityApprovalPolicyInput extends ConnectorPolicyScope {
	resourceClass?: WriteResourceClass;
	principalKind?: PolicyPrincipalKind | null;
	principalId?: string | null;
	/** Scopes a connector_action row to one operation (e.g. 'slack.send_message');
	 * null = the blanket row for every operation. */
	operationKey?: string | null;
	/** agent_config exception: target agent id; null = any target. */
	targetAgentId?: string | null;
	entityTypeSlug?: string | null;
	fieldPath?: string | null;
	entityId?: number | null;
	createMode?: WriteEffect;
	updateMode?: WriteEffect;
	deleteMode?: WriteEffect;
	/**
	 * A raw per-action effect map. When present it is the source of truth for the
	 * persisted child rows (clamped to what the manifest declares legal for the
	 * class), letting a caller express `deny`/`execute` that the
	 * create/update/delete triple can't. When absent, effects derive from the mode
	 * triple (the legacy entity-settings path). Only actions the class governs are
	 * written; an illegal (action, effect) is clamped to the class default.
	 */
	effects?: Partial<Record<WriteAction, WriteEffect>>;
	/** Defaults to `grant`. `guardrail` is connector_action only and never `auto`. */
	kind?: ConnectorPolicyKind;
	/** Omitted keeps the stored note on update; null or blank clears it. */
	note?: string | null;
	/** Part of a guardrail's identity; only a guardrail may set it. */
	audience?: PolicyAudience | null;
	/** connector_action only, part of the rule's identity: the rule's `when`. */
	condition?: StoredPolicyConditions;
	hook?: PolicyHook;
	toolPatterns?: string[] | null;
	/** A lobu.config entry's key. A keyed rule is identified by this key alone, not its scope. */
	configKey?: string | null;
	approvalConnectionId?: string | null;
	approvalChannelId?: string | null;
	approvalTeamId?: string | null;
	approvalChannelName?: string | null;
	/**
	 * When true, an UPDATE of an existing header PRESERVES its stored approval
	 * delivery target instead of overwriting it with the (omitted → null) delivery
	 * fields above. The effect-only permissions PUT sets this: it never carries
	 * delivery, so without preservation each save would silently erase a configured
	 * Slack connection/channel/team/name. The entity-settings path leaves it unset —
	 * it always sends the delivery it wants and MEANS to write it (including clears).
	 * On INSERT this flag is a no-op (a brand-new row has no prior target to keep).
	 */
	preserveDelivery?: boolean;
}

/**
 * A header row from write_approval_policies, with its child action→effect rows
 * read together in `effects`, or attached by {@link attachEffects}. The header no longer carries
 * mode columns; every per-action decision reads `effects`.
 */
type EntityApprovalPolicyRow = {
	connector_key: string | null;
	connection_id: number | null;
	operation_category: ConnectorPolicyCategory | null;
	id: number;
	organization_id: string;
	resource_class: string;
	principal_kind: string | null;
	principal_id: string | null;
	/** Connector operation this row scopes to (e.g. 'slack.send_message'); NULL =
	 * the blanket row governing every operation. Only set for connector_action. */
	operation_key: string | null;
	target_agent_id: string | null;
	entity_type_slug: string | null;
	field_path: string | null;
	entity_id: number | null;
	kind: string;
	note: string | null;
	audience: string | null;
	condition: unknown;
	hook: PolicyHook;
	tool_patterns: string[] | null;
	config_key?: string | null;
	approval_connection_id: string | null;
	approval_channel_id: string | null;
	approval_team_id: string | null;
	approval_channel_name: string | null;
	/** Child rows from write_policy_action_effects. */
	effects: Partial<Record<WriteAction, WriteEffect>>;
};

/**
 * Coerce user INPUT to a caller-chosen default when it isn't a legal mode.
 * (Stored effects READ from the DB fail closed differently — see
 * {@link normalizeStoredEffect}, which pins an illegal stored effect to `deny`.)
 */
function normalizeMode(
	value: unknown,
	fallback: WriteEffect,
): WriteEffect {
	return isWriteEffect(value) ? value : fallback;
}

function normalizeResourceClass(value: unknown): WriteResourceClass {
	return isWriteResourceClass(value) ? value : "entity";
}

function normalizePrincipalKind(value: unknown): PolicyPrincipalKind | null {
	return value === "agent" || value === "automation" || value === "app" ? value : null;
}

function normalizePolicyKind(value: unknown): ConnectorPolicyKind {
	if (value === undefined || value === null || value === "grant") return "grant";
	if (value === "guardrail") return value;
	throw new Error("kind must be 'grant' or 'guardrail'.");
}

/** undefined = keep the stored note; null or blank = clear it. */
function normalizePolicyNote(value: unknown): string | null | undefined {
	if (value === undefined) return undefined;
	if (value === null) return null;
	if (typeof value !== "string") throw new Error("note must be a string.");
	const note = value.trim();
	if (note.length > 280) throw new Error("note must be at most 280 characters.");
	return note || null;
}

/**
 * Validate a rule's kind and note. Only connector action rules can be
 * guardrails, and a guardrail can only tighten, so it never stores `auto`.
 * An audience narrows where a guardrail applies, so a grant cannot carry one.
 */
export function validatePolicyKindAndNote(
	input: Pick<EntityApprovalPolicyInput, "resourceClass" | "kind" | "note" | "effects" | "audience" | "condition" | "hook">,
): { kind: ConnectorPolicyKind; note: string | null | undefined } {
	const kind = normalizePolicyKind(input.kind);
	if (kind === "guardrail" && input.resourceClass !== "connector_action")
		throw new Error("Only connector action rules can be guardrails.");
	if (input.condition != null && input.resourceClass !== "connector_action")
		throw new Error("when is only valid on a connector action rule.");
	if (input.audience != null && kind !== "guardrail")
		throw new Error("audience is only valid on a guardrail.");
	const execute = input.effects?.execute;
	if (input.hook && input.hook !== "operation" && (kind !== "guardrail" || (execute !== "log" && execute !== "deny"))) {
		throw new Error("Loop rules must be guardrails with a Log only or Block effect.");
	}
	if (kind === "guardrail" && execute === "auto")
		throw new Error("A guardrail can only log, check, require approval or block; use a grant to allow.");
	if (kind === "grant" && (execute === "log" || execute === "check"))
		throw new Error("Log only and Check are guardrail modes.");
	return { kind, note: normalizePolicyNote(input.note) };
}

/**
 * The stored effect a policy attaches to `action`, or the class default if the
 * policy declares no row for that action. A policy is a SPARSE override: a scope
 * that sets only `execute` (or only `delete`) leaves the other actions at their
 * class default rather than implicitly `auto`.
 */
function effectForRowAction(
	row: EntityApprovalPolicyRow,
	resourceClass: WriteResourceClass,
	action: WriteAction,
): WriteEffect {
	const stored = row.effects[action];
	if (stored !== undefined) return stored;
	return defaultEffectFor(resourceClass, action);
}

function rowToPolicy(row: EntityApprovalPolicyRow): EntityApprovalPolicy {
	const resourceClass = normalizeResourceClass(row.resource_class);
	return {
		id: Number(row.id),
		organizationId: row.organization_id,
		resourceClass,
		principalKind: normalizePrincipalKind(row.principal_kind),
		principalId: row.principal_id,
		operationKey: row.operation_key,
		connectorKey: row.connector_key,
		connectionId: row.connection_id === null ? null : Number(row.connection_id),
		operationCategory: row.operation_category,
		targetAgentId: row.target_agent_id ?? null,
		entityTypeSlug: row.entity_type_slug,
		fieldPath: row.field_path,
		entityId: row.entity_id === null ? null : Number(row.entity_id),
		createMode: effectForRowAction(row, resourceClass, "create"),
		updateMode: effectForRowAction(row, resourceClass, "update"),
		deleteMode: effectForRowAction(row, resourceClass, "delete"),
		effects: { ...row.effects },
		// Fail closed: a kind this runtime does not recognise is read as a
		// guardrail, which can only tighten a decision, never as a grant.
		kind: row.kind === "grant" ? "grant" : "guardrail",
		note: row.note ?? null,
		// Fail closed: an audience this runtime does not recognise matches every
		// destination the workspace sees, the wider of the two.
		audience: row.audience == null ? null : row.audience === "external" ? "external" : "workspace",
		// Anything stored that is not a list still conditions the rule; the
		// evaluator reads it as unknown and decides strictly.
		condition: row.condition == null ? null : Array.isArray(row.condition) ? row.condition : [row.condition],
		hook: row.hook,
		toolPatterns: row.tool_patterns,
		configKey: row.config_key ?? null,
		deliveryTarget: {
			connectionId: row.approval_connection_id || null,
			channelId: row.approval_channel_id,
			teamId: row.approval_team_id,
			channelName: row.approval_channel_name,
		},
	};
}

export function defaultEntityApprovalPolicy(
	organizationId: string,
): EntityApprovalPolicy {
	return {
		id: 0,
		organizationId,
		resourceClass: "entity",
		principalKind: null,
		principalId: null,
		operationKey: null,
		connectorKey: null,
		connectionId: null,
		operationCategory: null,
		targetAgentId: null,
		entityTypeSlug: null,
		fieldPath: null,
		entityId: null,
		createMode: defaultEffectFor("entity", "create"),
		updateMode: defaultEffectFor("entity", "update"),
		deleteMode: defaultEffectFor("entity", "delete"),
		effects: {
			create: defaultEffectFor("entity", "create"),
			update: defaultEffectFor("entity", "update"),
			delete: defaultEffectFor("entity", "delete"),
		},
		kind: "grant",
		note: null,
		audience: null,
		condition: null,
		hook: "operation",
		toolPatterns: null,
		configKey: null,
		deliveryTarget: {
			connectionId: null,
			channelId: null,
			teamId: null,
			channelName: null,
		},
	};
}

/**
 * Who is performing this mutation, for policy purposes. Precedence is DELIBERATE
 * and security-relevant: a real agent run (trusted `agentId` on the context) is
 * classified as an agent EVEN IF the request also carries a `automation_source`.
 * `automation_source` is a caller-supplied arg (attribution, e.g. for card labels);
 * letting it override the trusted agent identity would let an agent escape its
 * own per-principal policy by tagging its write as an automation's. A genuine automation
 * promotion runs with no agentId, so it still classifies as an automation. A real
 * user session (userId, no agentId) is a human; everything else is an agent.
 */
export function classifyMutationPrincipal(args: {
	userId?: string | null;
	agentId?: string | null;
	automationSource?: unknown;
}): EntityPolicyPrincipalKind {
	// Trusted agent identity wins over the caller-supplied automation tag.
	if (args.agentId) return "agent";
	if (args.automationSource) return "automation";
	if (args.userId) return "user";
	return "agent";
}

/**
 * Stable identity of the acting non-human principal, for per-principal policy
 * matching. Mirrors {@link classifyMutationPrincipal}'s precedence: a trusted
 * `agentId` wins — an agent run resolves to its own agent id even when a
 * `automationId` (from a caller-supplied automation_source) is also present, so it
 * can't spoof `automation:<id>` to dodge its agent policy. Only a genuine automation
 * path (agentId null) resolves to `automation:<id>`; no id → null ("any agent").
 */
export function mutationPrincipalId(args: {
	agentId?: string | null;
	automationId?: number | null;
}): string | null {
	if (args.agentId) return args.agentId;
	if (args.automationId != null) return `automation:${args.automationId}`;
	return null;
}

/** Inverse of {@link mutationPrincipalId} for an automation: `automation:<id>` → id, else null. */
export function automationIdFromPrincipalId(
	principalId: string | null | undefined,
): number | null {
	if (!principalId?.startsWith("automation:")) return null;
	const digits = principalId.slice("automation:".length);
	const id = Number(digits);
	// Only the canonical form {@link mutationPrincipalId} writes names an Automation.
	return Number.isSafeInteger(id) && id > 0 && String(id) === digits ? id : null;
}

/**
 * Resolve the optional managed agent attached to an Automation.
 *
 * The Automation itself is always the write principal (`automation:<id>`). When
 * `managed_agent_id` is present, its agent policy is folded in as a restrictive
 * ancestor. Automations with no managed agent are still valid principals and
 * resolve with no ancestor. Only a missing Automation row, or a
 * `managed_agent_id` whose agent row no longer exists, is unresolved and must
 * fail closed.
 *
 * `IS NULL` is the complete test for "no managed agent" because
 * `automations_managed_agent_id_nonempty` forbids the empty string. Before that
 * constraint existed, `agent_id = ''` read as a named owner, missed the `agents`
 * lookup, and deny-listed every entity write the Automation declared.
 */
export async function resolveAutomationOwner(
	sql: DbClient,
	automationId: number,
	organizationId: string,
): Promise<{ ownerAgentId: string | null; resolved: boolean }> {
	const rows = await sql<{
		managed_agent_id: string | null;
		owner_resolved: boolean;
	}>`
    SELECT
      w.managed_agent_id,
      CASE
        WHEN w.managed_agent_id IS NULL THEN true
        ELSE EXISTS (
          SELECT 1
          FROM agents a
          WHERE a.id = w.managed_agent_id
            AND a.organization_id = w.organization_id
        )
      END AS owner_resolved
    FROM automations w
    WHERE w.id = ${automationId}
      AND w.organization_id = ${organizationId}
    LIMIT 1
  `;
	if (rows.length === 0) return { ownerAgentId: null, resolved: false };
	return {
		ownerAgentId: rows[0].managed_agent_id ?? null,
		resolved: rows[0].owner_resolved === true,
	};
}

/** The fully-resolved acting principal for one write, ready to hand to the gate. */
export interface ActingPrincipal {
	kind: EntityPolicyPrincipalKind;
	/** `automation:<id>` / agent id / null ("any of this kind"). */
	id: string | null;
	/** Optional attached agent, folded max-restrictive for an Automation. */
	ownerAgentId: string | null;
	/**
	 * False only when an Automation row is missing, its non-empty attached agent no longer
	 * exists, or an authenticated agent session points at a deleted agent. The gate must
	 * fail closed in those cases. An existing agentless Automation is resolved and carries
	 * no agent ancestor.
	 */
	ownerResolved: boolean;
}

/**
 * Resolve WHO is performing a write, from the two channels an acting automation can
 * arrive on, in ONE place — so no call site has to merge them. An automation is
 * identified by `ctx.actingAutomationId` (the reaction session's own automation, stamped
 * by the reaction executor) OR by an explicit `automation_source.automation_id` (a tag
 * the caller passed, e.g. a keyed-promotion). The trusted SESSION automation wins:
 * a reaction script can't retag itself with a different (nonexistent or
 * less-restricted) automation to dodge its owning agent's envelope. Any automation
 * channel makes this an automation — which is strictly MORE restrictive, since it
 * folds the owning agent's rows in on top (an automation can only tighten, never
 * loosen, its agent), so there's no way to "spoof an automation tag" to escape agent
 * policy.
 *
 * When an Automation acts, this resolves its optional attached agent and folds that
 * agent's policy max-restrictively. This is THE seam every write surface
 * (manage_entity/agents/operations/automations,
 * promotion) resolves identity through.
 */
/** An automation acting principal, folding its (already-resolved) owner agent. */
function automationPrincipal(
	automationId: number,
	owner: { ownerAgentId: string | null; resolved: boolean },
): ActingPrincipal {
	return {
		kind: "automation",
		id: mutationPrincipalId({ automationId }),
		ownerAgentId: owner.ownerAgentId,
		ownerResolved: owner.resolved,
	};
}

export async function resolveActingPrincipal(
	sql: DbClient,
	args: {
		organizationId: string;
		userId?: string | null;
		agentId?: string | null;
		explicitAutomationId?: number | null;
		sessionAutomationId?: number | null;
		/** The verified token's connected-app key (`ToolContext.appPrincipalId`). */
		appId?: string | null;
	},
): Promise<ActingPrincipal> {
	// The trusted SESSION automation (stamped by the reaction executor) always wins and
	// folds its owning agent. An EXPLICIT automation_source is caller-controlled, so it
	// can't override an authenticated agent's identity: honor it only when there is
	// no agent (the system/keyed-promotion path) OR when it genuinely belongs to that
	// agent (an agent tagging its own automation). Otherwise a restricted agent could
	// tag a foreign/nonexistent automation to null out ownerAgentId and skip its own
	// deny/approval rows — so we fall through to the agent as the principal.
	if (args.sessionAutomationId != null) {
		return automationPrincipal(
			args.sessionAutomationId,
			await resolveAutomationOwner(
				sql,
				args.sessionAutomationId,
				args.organizationId,
			),
		);
	}
	if (args.explicitAutomationId != null) {
		const owner = await resolveAutomationOwner(
			sql,
			args.explicitAutomationId,
			args.organizationId,
		);
		if (!args.agentId || owner.ownerAgentId === args.agentId) {
			return automationPrincipal(args.explicitAutomationId, owner);
		}
		// Caller-controlled tag that isn't this agent's own automation — ignore it.
	}
	// An OAuth or PAT caller with no agent and no Automation acts as its app, which
	// keeps its user's baseline: only rules naming apps can restrict it.
	if (!args.agentId && args.appId) {
		return { kind: "app", id: args.appId, ownerAgentId: null, ownerResolved: true };
	}
	const kind = classifyMutationPrincipal({
		userId: args.userId,
		agentId: args.agentId,
	});
	// A bound agent whose row was deleted out from under a still-live session must
	// FAIL CLOSED. Its envelope rows are gone (the delete trigger cascades them), so
	// gating would find no agent-specific policy and fall back to the looser org
	// default — most dangerously connector_action → auto. Mark it unresolved so every
	// gate denies, exactly as for an automation whose owner vanished. Users are never
	// existence-checked here (they aren't gated as a principal). null agentId (the
	// system/keyed path) has no row to check and stays resolved.
	const ownerResolved =
		kind === "agent" && args.agentId != null
			? await agentExistsInOrg(sql, args.agentId, args.organizationId)
			: true;
	return {
		kind,
		id: mutationPrincipalId({ agentId: args.agentId }),
		ownerAgentId: null,
		ownerResolved,
	};
}

/**
 * The user id to stamp as `created_by` on a HEADLESS (userId == null) write to a
 * table whose `created_by` is FK → "user"(id) — `entities` is the one such write
 * surface reached from the sandbox (`entities_created_by_fkey`, ON DELETE RESTRICT).
 *
 * An automation or agent is a policy principal, NOT a "user" row, so a headless
 * automation-driven write — a script executor runs with userId == null — cannot
 * attribute the row to itself, and the "system" sentinel has no user row either, so
 * it fails the FK. Attribute to the acting automation's OWNER, the human who created
 * that automation, exactly as the approval-apply path attributes an
 * automation-proposed create to the human who approved it (`entity-field-approval.ts`).
 *
 * Only the TRUSTED session automation (stamped by the reaction/script executor) is
 * used — never a caller-supplied `automation_source` tag, which is unverified here and
 * would let any org caller select another automation's owner as the creator. The
 * lookup JOINs "user" so a dangling `automations.created_by` (a deleted user, or a
 * historical "system"/agent value — that column has no FK of its own) is never stamped
 * back into the FK-constrained column. Anything unresolved falls back to
 * {@link resolveEntityCreator} (the org's longest-standing owner/admin), the same
 * attribution every other lazily-created system entity uses, so this never yields the
 * FK-invalid "system" sentinel. Returns null only for an org with no members at all.
 */
export async function resolveWriteCreatorUserId(
	sql: DbClient,
	args: {
		organizationId: string;
		userId?: string | null;
		sessionAutomationId?: number | null;
	},
): Promise<string | null> {
	if (args.userId) return args.userId;
	if (args.sessionAutomationId != null) {
		const rows = await sql<{ created_by: string }>`
    SELECT a.created_by
    FROM automations a
    JOIN "user" u ON u.id = a.created_by
    WHERE a.id = ${args.sessionAutomationId}
      AND a.organization_id = ${args.organizationId}
    LIMIT 1
  `;
		if (rows[0]?.created_by) return rows[0].created_by;
	}
	return resolveEntityCreator(sql, args.organizationId, null);
}

/** True iff an agent row with this id exists in the org. Org-scoped so a caller
 * can't probe another tenant's agent namespace. */
async function agentExistsInOrg(
	sql: DbClient,
	agentId: string,
	organizationId: string,
): Promise<boolean> {
	const rows = await sql<{ one: number }>`
    SELECT 1 AS one FROM agents
    WHERE id = ${agentId} AND organization_id = ${organizationId}
    LIMIT 1
  `;
	return rows.length > 0;
}

/**
 * The winning mode's effect on a mutation. `deny` stops the
 * write with no approval queued; `approval` queues one; `auto` applies inline.
 * Centralized so the create/delete and per-field update paths agree — and so a
 * future mode can never be read as `allow` by omission.
 */
function modeToDecision(mode: WriteEffect): EntityPolicyDecision {
	if (mode === "deny") return "deny";
	// `check` is a connector-only effect; anywhere else it holds for a human.
	if (mode === "approval" || mode === "check") return "require_approval";
	return "allow";
}

/**
 * Target-scope specificity: entity_id > field_path > entity_type > global. Weights
 * are strictly ordered so a more-specific scope always outranks a broader one.
 */
function scopeSpecificity(row: EntityApprovalPolicyRow): number {
	return (
		(row.entity_id !== null ? 4 : 0) +
		(row.field_path !== null ? 2 : 0) +
		// operation_key (connector_action), entity_type_slug (entity), and
		// target_agent_id (agent_config) are mutually exclusive scope dimensions on
		// disjoint classes; each is that class's finest non-instance scope, so they
		// share weight 1. A row with any set outranks the blanket row for delivery
		// target ordering (decision fold is still max-restrictive).
		(row.entity_type_slug !== null ? 1 : 0) +
		(row.operation_key !== null ? 1 : 0) +
		(row.target_agent_id !== null ? 1 : 0)
	);
}

/** Principal specificity: exact id > kind-wide > any. Used only to break scope ties. */
function principalSpecificity(row: EntityApprovalPolicyRow): number {
	return row.principal_id !== null ? 2 : row.principal_kind !== null ? 1 : 0;
}

/** Restrictive rank of a single stored mode — higher = more restrictive. */
function modeRestrictiveness(mode: WriteEffect): number {
	return writeEffectRank(mode);
}

/** The more restrictive effect wins within a principal's restrictions. */
function moreRestrictive(a: WriteEffect, b: WriteEffect): WriteEffect {
	return modeRestrictiveness(a) >= modeRestrictiveness(b) ? a : b;
}

/**
 * The effective effect for one action, folded MAX-RESTRICTIVE across the matched
 * rows that ADDRESS this action — the org-floor rule generalized. Two rules,
 * both deliberate (see the write-gate v1.1 design):
 *
 *  1. The class default is a STARTING POINT, not a floor. If ANY row explicitly
 *     sets this action, the default drops out entirely — an admin who sets
 *     `agent_config update = auto` gets auto even though the default is approval.
 *     Only when NO row addresses the action does the class default apply.
 *  2. Among the rows that DO set the action, the MOST RESTRICTIVE wins,
 *     regardless of scope. A broad org `approval` is never loosened by a narrow
 *     agent `auto`; a per-type `auto` never opens a hole a per-agent `approval`
 *     meant to close. This is the OPPOSITE of SQL GRANT precedence (where a
 *     more-specific grant widens) — the floor must hold.
 *
 * A row "addresses" the action only when it stored an explicit effect for it
 * (`row.effects[action]` present). A sparse override that names other actions
 * does NOT pull this action toward its class default — it simply abstains.
 */
function foldEffectForAction(
	candidates: EntityApprovalPolicyRow[],
	resourceClass: WriteResourceClass,
	action: WriteAction,
): WriteEffect {
	let folded: WriteEffect | null = null;
	for (const row of candidates) {
		const stored = row.effects[action];
		if (stored === undefined) continue; // row abstains on this action
		folded = folded === null ? stored : moreRestrictive(folded, stored);
	}
	return folded ?? defaultEffectFor(resourceClass, action);
}

/** Effective effect for one action (single envelope for all agent runs). */
function foldEffectForDecision(
	candidates: EntityApprovalPolicyRow[],
	resourceClass: WriteResourceClass,
	action: WriteAction,
): WriteEffect {
	return foldEffectForAction(candidates, resourceClass, action);
}

/**
 * A connected app starts from its user's baseline (everything allowed). Unlike the
 * class defaults that bind agents and Automations, only rows naming apps and storing
 * this action can tighten it, so an app with no app rules behaves exactly as today.
 * A `bindsApps` class does not come here: its workspace rules reach apps too.
 */
function foldAppEffect(
	candidates: EntityApprovalPolicyRow[],
	action: WriteAction,
): WriteEffect {
	let folded: WriteEffect = "auto";
	for (const row of candidates) {
		const stored = row.principal_kind === "app" ? row.effects[action] : undefined;
		if (stored !== undefined) folded = moreRestrictive(folded, stored);
	}
	return folded;
}

/**
 * Order candidate rows most-specific first — used ONLY to choose the delivery
 * target (which Slack channel an approval card lands in), NOT the decision. The
 * decision is a max-restrictive fold ({@link foldEffectForAction}); specificity
 * would let a narrow `auto` mask a broad `approval`, so it must not drive it.
 * TARGET SCOPE specificity first, then principal specificity, then id for
 * determinism.
 */
function compareCandidates(
	a: EntityApprovalPolicyRow,
	b: EntityApprovalPolicyRow,
): number {
	return (
		scopeSpecificity(b) - scopeSpecificity(a) ||
		principalSpecificity(b) - principalSpecificity(a) ||
		Number(b.id) - Number(a.id)
	);
}

/**
 * All policy rows that could match this write, most specific first. Filters by
 * resource class (default `entity`) and by principal: a row applies when it
 * targets no principal (any), or targets this principal's kind and either no
 * specific id (any of that kind) or exactly this id.
 */
type ActionEffectRow = { policy_id: number; action: string; effect: string };

/**
 * Attach each header row's child action→effect rows in one batched query (keyed
 * by policy_id, no N+1).
 *
 * Fail-closed on a bad STORED value: when a child row exists for an action but
 * carries an effect this build can't recognize or the manifest declares illegal
 * for the class (a value a future build introduced mid-rolling-upgrade, or
 * corrupt data from manual SQL), the action is pinned to `deny` — never silently
 * dropped. Dropping would let the resolver fall back to the class default (which
 * for entity create is `auto`), reading a stored-but-unknown value as `allow`.
 * An ABSENT action (no child row at all) is different: that's a sparse override,
 * and it correctly inherits the class default.
 */
async function attachEffects(
	sql: DbClient,
	rows: EntityApprovalPolicyRow[],
): Promise<EntityApprovalPolicyRow[]> {
	for (const row of rows) row.effects = {};
	if (rows.length === 0) return rows;
	const byId = new Map(rows.map((r) => [Number(r.id), r]));
	const ids = rows.map((r) => Number(r.id));
	const effects = await sql<ActionEffectRow>`
    SELECT policy_id, action, effect
    FROM write_policy_action_effects
    WHERE policy_id = ANY(${pgBigintArray(ids)})
  `;
	for (const e of effects) {
		const row = byId.get(Number(e.policy_id));
		if (!row || !isWriteAction(e.action)) continue;
		row.effects[e.action] = normalizeStoredEffect(row.resource_class, e.action, e.effect);
	}
	return rows;
}

/** Unknown/illegal stored effects deny; absent actions remain sparse overrides. */
function normalizeStoredEffect(resourceClass: string, action: WriteAction, effect: unknown): WriteEffect {
	return isWriteEffect(effect) && isLegalActionEffect(normalizeResourceClass(resourceClass), action, effect)
		? effect : "deny";
}

function isWriteAction(value: unknown): value is WriteAction {
	return (
		value === "read" ||
		value === "create" ||
		value === "update" ||
		value === "delete" ||
		value === "execute" ||
		value === "create_type" ||
		value === "update_type" ||
		value === "delete_type" ||
		value === "create_relationship_type" ||
		value === "update_relationship_type" ||
		value === "delete_relationship_type"
	);
}

async function loadCandidatePolicies(args: {
	organizationId: string;
	resourceClass?: WriteResourceClass;
	principalKind?: PolicyPrincipalKind | null;
	principalId?: string | null;
	/**
	 * The OWNING AGENT of an automation, when an automation acts under its agent's
	 * envelope. The write is then governed by BOTH the automation's own rows (the
	 * primary `principalKind='automation'`) AND the agent's rows, folded max-
	 * restrictive — so a pre-existing automation-specific `deny` can only tighten and
	 * the agent envelope can never loosen it away. Null = no owning agent (the
	 * only two-principal case in the model: `automations.managed_agent_id` is the sole
	 * principal-ownership edge, so there is never a third principal to fold).
	 */
	ownerAgentId?: string | null;
	entityTypeSlug?: string | null;
	entityId?: number | null;
	/** agent_config: target agents.id being updated/deleted. Loads blanket + that target. */
	targetAgentId?: string | null;
	/** Read envelopes load bounded policy configuration once for every record scope. */
	allEntityScopes?: boolean;
	sql?: DbClient;
}): Promise<EntityApprovalPolicyRow[]> {
	const sql = args.sql ?? getDb();
	const resourceClass = args.resourceClass ?? "entity";
	const principalKind = args.principalKind ?? null;
	const principalId = args.principalId ?? null;
	const ownerAgentId = args.ownerAgentId ?? null;
	const rows = await sql<EntityApprovalPolicyRow>`
    SELECT id, organization_id, resource_class, principal_kind, principal_id,
       operation_key, connector_key, connection_id, operation_category, target_agent_id, entity_type_slug, field_path, entity_id,
       kind, note, audience, condition, hook, to_jsonb(tool_patterns) AS tool_patterns,
       approval_connection_id, approval_channel_id, approval_team_id,
       approval_channel_name
    FROM write_approval_policies
    WHERE organization_id = ${args.organizationId}
      AND resource_class = ${resourceClass} AND hook = 'operation'
      AND (
        principal_kind IS NULL
        OR (
          principal_kind = ${principalKind}
          AND (principal_id IS NULL OR principal_id = ${principalId})
        )
        OR (
          ${ownerAgentId}::text IS NOT NULL
          AND principal_kind = 'agent'
          AND (principal_id IS NULL OR principal_id = ${ownerAgentId})
        )
      )
		AND connector_key IS NULL AND connection_id IS NULL AND operation_category IS NULL
		AND operation_key IS NULL
      AND (target_agent_id IS NULL OR target_agent_id = ${args.targetAgentId ?? null})
      AND (${args.allEntityScopes === true} OR entity_type_slug IS NULL OR entity_type_slug = ${args.entityTypeSlug ?? null})
      AND (${args.allEntityScopes === true} OR entity_id IS NULL OR entity_id = ${args.entityId ?? null})
  `;
	const list = [...rows];
	await attachEffects(sql, list);
	return list.sort(compareCandidates);
}

function pickPolicy(
	candidates: EntityApprovalPolicyRow[],
	organizationId: string,
	fieldPath: string | null,
): EntityApprovalPolicy {
	const match = candidates.find(
		(row) => row.field_path === null || row.field_path === fieldPath,
	);
	if (!match) return defaultEntityApprovalPolicy(organizationId);
	const policy = rowToPolicy(match);
	// Scoped rows don't carry their own channel — inherit the workspace
	// default's delivery target so scoped approvals still land in the
	// configured channel rather than falling back to generic admin fan-out.
	if (!policy.deliveryTarget.connectionId && !policy.deliveryTarget.channelId) {
		const global = candidates.find(
			(row) =>
				row.principal_kind === null &&
				row.entity_type_slug === null &&
				row.field_path === null &&
				row.entity_id === null,
		);
		if (global) {
			policy.deliveryTarget = rowToPolicy(global).deliveryTarget;
		}
	}
	return policy;
}

/**
 * The policy row governing one prospective mutation (used both for the
 * approval decision and for the Slack delivery target of the approval card).
 */
export async function resolveEntityApprovalPolicy(args: {
	organizationId: string;
	resourceClass?: WriteResourceClass;
	principalKind?: PolicyPrincipalKind | null;
	principalId?: string | null;
	entityTypeSlug?: string | null;
	fieldPath?: string | null;
	entityId?: number | null;
	sql?: DbClient;
}): Promise<EntityApprovalPolicy> {
	const candidates = await loadCandidatePolicies(args);
	return pickPolicy(candidates, args.organizationId, args.fieldPath ?? null);
}

/**
 * Decision for entity read/create/delete (and whole-entity update). `entityOrgId`
 * is the org of the row being touched (from the locked/fetched entity); a
 * mismatch is always a deny. `read` is the visibility gate for manage_entity
 * get/list — approval collapses to deny (you can't queue a read).
 */
export async function evaluateEntityMutation(args: {
	organizationId: string;
	principalKind: EntityPolicyPrincipalKind;
	/** Stable acting-principal id for per-principal matching; null = any of its kind. */
	principalId?: string | null;
	/**
	 * The owning agent of an automation — folds the agent's rows in alongside the
	 * automation's, max-restrictive. See {@link loadCandidatePolicies}.
	 */
	ownerAgentId?: string | null;
	action: EntityMutationAction;
	entityTypeSlug?: string | null;
	entityId?: number | null;
	entityOrgId?: string | null;
	/**
	 * False iff the acting principal is an automation whose owning agent could not be
	 * resolved (its row is gone). Fail CLOSED — the agent envelope can't be folded,
	 * so we deny rather than run the write against the looser org default. Defaults
	 * true (agent/user turns, and automations whose owner resolved).
	 */
	ownerResolved?: boolean;
	sql?: DbClient;
}): Promise<EntityPolicyDecision> {
	if (args.entityOrgId && args.entityOrgId !== args.organizationId) {
		return "deny";
	}
	if (args.principalKind === "user") return "allow";
	if (args.ownerResolved === false) return "deny";
	const candidates = await loadCandidatePolicies({
		...args,
		principalKind: args.principalKind,
		principalId: args.principalId ?? null,
		ownerAgentId: args.ownerAgentId ?? null,
	});
	// create/delete/read act on the WHOLE entity, not any one field — a field-scoped
	// row (e.g. person.ssn=deny) governs only its field's UPDATES and must not
	// bleed into the entity's create/delete/read decision. Drop field-scoped rows here
	// (the update path keeps them, matched per-field). What remains — the org
	// floor, blanket, and type-scoped rows — folds max-restrictive.
	const forEntity = candidates.filter((row) => row.field_path === null);
	const decision = modeToDecision(
		args.principalKind === "app"
			? foldAppEffect(forEntity, args.action)
			: foldEffectForDecision(forEntity, "entity", args.action),
	);
	// Reads never queue: approval is treated as deny (stricter than auto, no inbox).
	if (args.action === "read" && decision === "require_approval") return "deny";
	return decision;
}

/** The read default is auto; max-restrictive whole-record restrictions can only narrow it.
 * Reuse principal/owner matching and stored-effect normalization from the policy resolver.
 */
export async function loadEntityReadRestrictions(args: {
  organizationId: string; principalKind: EntityPolicyPrincipalKind; principalId?: string | null;
  ownerAgentId?: string | null; ownerResolved?: boolean; sql: DbClient;
}): Promise<Array<{ entity_type_slug: string | null; entity_id: number | null }>> {
  if (args.principalKind === 'user') return [];
  if (args.ownerResolved === false) return [{ entity_type_slug: null, entity_id: null }];
  const rows = await loadCandidatePolicies({ ...args, principalKind: args.principalKind, allEntityScopes: true });
  return rows.filter(row => (args.principalKind !== 'app' || row.principal_kind === 'app') &&
    row.field_path === null && row.effects.read !== undefined && row.effects.read !== 'auto')
    .map(row => ({ entity_type_slug: row.entity_type_slug, entity_id: row.entity_id === null ? null : Number(row.entity_id) }));
}

/**
 * Class-generic write decision for a non-scoped resource (agent_config today;
 * connector_action later). Humans with any org membership apply immediately —
 * the write-gate governs non-human principals; role restrictions for humans live
 * in the tool-access tier. For an agent/automation, the matched policy row wins;
 * with no row, the class default applies. Entity writes keep their own scoped
 * paths ({@link evaluateEntityMutation} / {@link evaluateEntityFieldUpdates}).
 */
export async function resolveWritePolicyDecision(args: {
	organizationId: string;
	resourceClass: Exclude<WriteResourceClass, "entity" | "connector_action">;
	principalKind: EntityPolicyPrincipalKind;
	principalId?: string | null;
	/**
	 * The owning agent of an automation — folds the agent's rows in alongside the
	 * automation's, max-restrictive. Set for an automation-attributed connector/agent_config
	 * write (e.g. a reaction script's `client.operations.execute`) so the agent's
	 * envelope binds and an automation-specific rule can only tighten. See
	 * {@link loadCandidatePolicies}.
	 */
	ownerAgentId?: string | null;
	/** See {@link resolveWriteEffect}. Fail closed (deny) when an automation owner is unresolved. */
	ownerResolved?: boolean;
	action: WriteAction;
	/** agent_config only: target agent id for read/update/delete. */
	targetAgentId?: string | null;
	sql?: DbClient;
}): Promise<EntityPolicyDecision> {
	const decision = modeToDecision(await resolveWriteEffect(args));
	// Reads cannot usefully queue approval; treat like entity evaluateEntityMutation.
	if (args.action === "read" && decision === "require_approval") return "deny";
	return decision;
}

/** Resolve a non-connector resource effect before mapping it to a write decision. */
export async function resolveWriteEffect(args: {
	organizationId: string;
	resourceClass: Exclude<WriteResourceClass, "entity" | "connector_action">;
	principalKind: EntityPolicyPrincipalKind;
	principalId?: string | null;
	ownerAgentId?: string | null;
	/**
	 * False iff an automation whose owning agent could not be resolved (its row is
	 * gone) — fail CLOSED to `deny` so the write can't slip its agent's envelope.
	 * See {@link evaluateEntityMutation}. Defaults true.
	 */
	ownerResolved?: boolean;
	action: WriteAction;
	/** agent_config only: target agent id for read/update/delete. */
	targetAgentId?: string | null;
	sql?: DbClient;
}): Promise<WriteEffect> {
	if (args.principalKind === "user") return "auto";
	if (args.ownerResolved === false) return "deny";
	const candidates = await loadCandidatePolicies({
		organizationId: args.organizationId,
		resourceClass: args.resourceClass,
		principalKind: args.principalKind,
		principalId: args.principalId ?? null,
		ownerAgentId: args.ownerAgentId ?? null,
		targetAgentId: args.targetAgentId ?? null,
		sql: args.sql,
	});
	return args.principalKind === "app" && !WRITE_ACTION_MANIFEST[args.resourceClass].bindsApps
		? foldAppEffect(candidates, args.action)
		: foldEffectForDecision(candidates, args.resourceClass, args.action);
}

/**
 * Per-field decisions for a non-human update, from ONE policy query. A field
 * needs approval when the matched policy says so, or — regardless of policy —
 * when the field is human-owned.
 */
export async function evaluateEntityFieldUpdates(args: {
	organizationId: string;
	principalKind: EntityPolicyPrincipalKind;
	/** Stable acting-principal id for per-principal matching; null = any of its kind. */
	principalId?: string | null;
	/** The automation's owning agent, folded alongside — see {@link evaluateEntityMutation}. */
	ownerAgentId?: string | null;
	/**
	 * False iff an automation whose owning agent could not be resolved — deny every
	 * field (fail closed). See {@link evaluateEntityMutation}. Defaults true.
	 */
	ownerResolved?: boolean;
	entityTypeSlug: string;
	entityId: number;
	entityOrgId?: string | null;
	/** field path -> current owner ("human" pins the field). */
	fields: Record<string, "human" | "none">;
	sql?: DbClient;
}): Promise<Record<string, EntityPolicyDecision>> {
	const decisions: Record<string, EntityPolicyDecision> = {};
	if (args.entityOrgId && args.entityOrgId !== args.organizationId) {
		for (const field of Object.keys(args.fields)) decisions[field] = "deny";
		return decisions;
	}
	if (args.principalKind === "user") {
		for (const field of Object.keys(args.fields)) decisions[field] = "allow";
		return decisions;
	}
	if (args.ownerResolved === false) {
		for (const field of Object.keys(args.fields)) decisions[field] = "deny";
		return decisions;
	}
	const candidates = await loadCandidatePolicies({
		...args,
		principalKind: args.principalKind,
		principalId: args.principalId ?? null,
		ownerAgentId: args.ownerAgentId ?? null,
	});
	for (const [field, owner] of Object.entries(args.fields)) {
		// Fold max-restrictive over every candidate that applies to THIS field
		// (its own field_path row, plus all field-agnostic rows). The org floor
		// holds and a field-scoped override can only tighten.
		const forField = candidates.filter(
			(row) => row.field_path === null || row.field_path === field,
		);
		if (args.principalKind === "app") {
			// An app edits with its user's authority, so human-owned fields stay open to it.
			decisions[field] = modeToDecision(foldAppEffect(forField, "update"));
			continue;
		}
		const policyDecision = modeToDecision(
			foldEffectForDecision(forField, "entity", "update"),
		);
		// A human-owned field always needs approval regardless of policy mode; a
		// deny policy stops even a human-owned change (deny is a hard floor).
		decisions[field] =
			policyDecision === "deny"
				? "deny"
				: owner === "human" || policyDecision === "require_approval"
					? "require_approval"
					: "allow";
	}
	return decisions;
}

/**
 * Every policy row for an org, most-general first. Filter by class to list one
 * class's rows; omit to list all.
 */
export async function listEntityApprovalPolicies(
	organizationId: string,
	resourceClass?: WriteResourceClass,
	sql: DbClient = getDb(),
	hook: PolicyHook = "operation",
): Promise<EntityApprovalPolicy[]> {
	const rows = await sql<EntityApprovalPolicyRow>`
    SELECT id, organization_id, resource_class, principal_kind, principal_id,
       operation_key, connector_key, connection_id, operation_category, target_agent_id, entity_type_slug, field_path, entity_id,
       kind, note, audience, condition, hook, to_jsonb(tool_patterns) AS tool_patterns, config_key,
       approval_connection_id, approval_channel_id, approval_team_id,
       approval_channel_name,
       COALESCE((SELECT jsonb_object_agg(e.action, e.effect)
         FROM write_policy_action_effects e WHERE e.policy_id = p.id), '{}'::jsonb) AS effects
    FROM write_approval_policies p
    WHERE organization_id = ${organizationId}
      AND (${resourceClass ?? null}::text IS NULL OR resource_class = ${resourceClass ?? null})
      AND hook = ${hook}
    ORDER BY
      resource_class ASC,
      CASE WHEN principal_kind IS NULL THEN 0 ELSE 1 END,
      principal_kind ASC NULLS FIRST,
      principal_id ASC NULLS FIRST,
      CASE WHEN operation_key IS NULL THEN 0 ELSE 1 END,
      operation_key ASC NULLS FIRST,
      CASE WHEN entity_type_slug IS NULL THEN 0 ELSE 1 END,
      entity_type_slug ASC NULLS FIRST,
      CASE WHEN entity_id IS NULL THEN 0 ELSE 1 END,
      entity_id ASC NULLS FIRST,
      CASE WHEN field_path IS NULL THEN 0 ELSE 1 END,
      field_path ASC NULLS FIRST,
      id ASC
  `;
	// Read headers and effects in one snapshot: a concurrent replacement cannot mix versions.
	return rows.map(row => {
		row.effects = Object.fromEntries(Object.entries(row.effects)
			.filter(([action]) => isWriteAction(action))
			.map(([action, effect]) => [action, normalizeStoredEffect(row.resource_class, action as WriteAction, effect)]));
		return rowToPolicy(row);
	});
}

/**
 * Turn a policy input into the action→effect set to persist for the given class.
 * Entity-shaped classes retain their create/update/delete input. Connector and
 * schema rules declare an explicit effects map. The manifest defines legal effects.
 */
function actionEffectSetForInput(
	resourceClass: WriteResourceClass,
	input: EntityApprovalPolicyInput,
): Array<{ action: WriteAction; effect: WriteEffect }> {
	// An effect this class does not declare fails closed. Falling back to the
	// class default would turn an unrecognised hold into Auto.
	const clamp = (action: WriteAction, effect: WriteEffect) =>
		isLegalActionEffect(resourceClass, action, effect) ? effect : "deny";
	// Raw effects map wins when provided (the agent Permissions path). Persist ONLY
	// the actions the caller named — this is a SPARSE override, so an omitted action
	// must NOT get an explicit row that pins it to the class default. A stored row
	// stops the action from abstaining (see foldEffectForAction), which would freeze
	// it against later attended/blanket changes. Only actions THIS CLASS governs.
	if (input.effects) {
		const governed = new Set(WRITE_ACTION_MANIFEST[resourceClass].actions);
		return (Object.keys(input.effects) as WriteAction[])
			.filter(
				(action) =>
					governed.has(action) && input.effects?.[action] !== undefined,
			)
			.map((action) => ({
				action,
				effect: clamp(action, input.effects?.[action] as WriteEffect),
			}));
	}
	if (resourceClass === "connector_action" || resourceClass === "entity_schema") {
		throw new Error(`${resourceClass} policies require an explicit effects map`);
	}
	return [
		{
			action: "create",
			effect: clamp("create", normalizeMode(input.createMode, defaultEffectFor(resourceClass, "create"))),
		},
		{
			action: "update",
			effect: clamp("update", normalizeMode(input.updateMode, defaultEffectFor(resourceClass, "update"))),
		},
		{
			action: "delete",
			effect: clamp("delete", normalizeMode(input.deleteMode, defaultEffectFor(resourceClass, "delete"))),
		},
	];
}

/** Replace a policy's child action-effect rows with the given complete set. */
async function writeActionEffects(
	tx: DbClient,
	policyId: number,
	set: Array<{ action: WriteAction; effect: WriteEffect }>,
): Promise<void> {
	await tx`DELETE FROM write_policy_action_effects WHERE policy_id = ${policyId}`;
	for (const { action, effect } of set) {
		await tx`
      INSERT INTO write_policy_action_effects (policy_id, action, effect)
      VALUES (${policyId}, ${action}, ${effect})
    `;
	}
}

/** One database lock covers both individual edits and whole-list replacements. */
export function withConnectorPolicyTransaction<T>(organizationId: string, write: (tx: DbClient) => Promise<T>): Promise<T> {
	return getDb().begin(async (tx) => {
		await tx`SELECT id FROM organization WHERE id = ${organizationId} FOR UPDATE`;
		return write(tx);
	});
}

/** The columns that identify a rule, in the order the connector collection sorts by. */
type PolicyScope = {
	resource_class: WriteResourceClass;
	principal_kind: PolicyPrincipalKind | null;
	principal_id: string | null;
	connector_key: string | null;
	connection_id: number | null;
	operation_key: string | null;
	operation_category: ConnectorPolicyCategory | null;
	kind: ConnectorPolicyKind;
	audience: PolicyAudience | null;
	condition: StoredPolicyConditions;
	hook: PolicyHook;
	tool_patterns: string[] | null;
	target_agent_id: string | null;
	entity_type_slug: string | null;
	field_path: string | null;
	entity_id: number | null;
	config_key: string | null;
};

/**
 * A rule's canonical scope. Every write addresses its row by the stored
 * scope_key the database derives from these columns
 * (write_approval_policy_scope_key), so upsert and delete share this one input.
 */
function policyScope(input: EntityApprovalPolicyInput): PolicyScope {
	const resourceClass = normalizeResourceClass(input.resourceClass);
	const principalKind = normalizePrincipalKind(input.principalKind);
	const connector = resourceClass === "connector_action";
	const entity = resourceClass === "entity";
	const operationKey = connector ? input.operationKey?.trim() || null : null;
	const { connectorKey, connectionId, operationCategory } = canonicalConnectorPolicyScope(
		connector ? { ...input, operationKey } : {},
	);
	const hook = input.hook ?? "operation";
	return {
		resource_class: resourceClass,
		principal_kind: principalKind,
		// A principal id is only meaningful with a kind.
		principal_id: principalKind ? input.principalId?.trim() || null : null,
		connector_key: connectorKey,
		connection_id: connectionId,
		operation_key: operationKey,
		operation_category: operationCategory,
		kind: normalizePolicyKind(input.kind),
		audience: input.audience ?? null,
		condition: input.condition ?? null,
		hook,
		tool_patterns: parsePolicyToolPatterns(hook, input.toolPatterns),
		target_agent_id: resourceClass === "agent_config" ? input.targetAgentId?.trim() || null : null,
		entity_type_slug: entity ? input.entityTypeSlug?.trim() || null : null,
		field_path: entity ? input.fieldPath?.trim() || null : null,
		entity_id: entity ? (input.entityId ?? null) : null,
		config_key: input.configKey ?? null,
	};
}

/**
 * Two inputs name the same rule exactly when their keys are equal, as the stored
 * scope_key does: a keyed rule by its config key, any other rule by its scope.
 */
export function policyScopeKey(input: EntityApprovalPolicyInput): string {
	const { config_key, ...scope } = policyScope(input);
	if (config_key !== null) return `config:${config_key}`;
	return JSON.stringify(Object.values({ ...scope, condition: policyConditionsKey(scope.condition) }));
}

/** The scope a rule covers, whether or not lobu.config manages it. */
export function policyCoverageKey(input: EntityApprovalPolicyInput): string {
	return policyScopeKey({ ...input, configKey: null });
}

export async function upsertEntityApprovalPolicy(
	organizationId: string,
	input: EntityApprovalPolicyInput,
	transaction?: DbClient,
): Promise<EntityApprovalPolicy> {
	const scope = policyScope({
		...input,
		condition: input.condition == null ? null : parsePolicyConditions(input.condition, "when", {
			onAction: input.resourceClass === "connector_action" && (input.hook ?? "operation") === "operation",
		}),
	});
	const { note } = validatePolicyKindAndNote({ ...input, resourceClass: scope.resource_class });
	const effectSet = actionEffectSetForInput(scope.resource_class, input);
	// Effect-only callers (the permissions PUT) don't carry a delivery target and
	// must not clobber the one already stored: with preserveDelivery an existing
	// target wins. A caller that MEANS to write delivery leaves the flag unset.
	const preserveDelivery = input.preserveDelivery === true;
	const sql = getDb();
	// Effects live in the child table; the header row is keyed by its scope.
	const write = async (tx: DbClient) => {
		const [header] = await tx<EntityApprovalPolicyRow>`
      INSERT INTO write_approval_policies AS p (
        organization_id, resource_class, principal_kind, principal_id,
        operation_key, connector_key, connection_id, operation_category, target_agent_id, entity_type_slug, field_path, entity_id,
        kind, note, audience, condition, hook, tool_patterns, config_key,
        approval_connection_id, approval_channel_id, approval_team_id,
        approval_channel_name, created_at, updated_at
      ) VALUES (
        ${organizationId}, ${scope.resource_class}, ${scope.principal_kind}, ${scope.principal_id},
        ${scope.operation_key}, ${scope.connector_key}, ${scope.connection_id}, ${scope.operation_category},
        ${scope.target_agent_id}, ${scope.entity_type_slug}, ${scope.field_path}, ${scope.entity_id},
        ${scope.kind}, ${note ?? null}, ${scope.audience},
        ${scope.condition === null ? null : JSON.stringify(scope.condition)}::text::jsonb, ${scope.hook},
        ${scope.tool_patterns === null ? null : pgTextArray(scope.tool_patterns)}::text[], ${scope.config_key},
        ${input.approvalConnectionId?.trim() || null}, ${input.approvalChannelId?.trim() || null},
        ${input.approvalTeamId?.trim() || null}, ${input.approvalChannelName?.trim() || null},
        now(), now()
      )
      ON CONFLICT (organization_id, scope_key) DO UPDATE SET
        -- An unkeyed conflict has this exact scope; a keyed rule takes its new scope in place.
        resource_class = EXCLUDED.resource_class, principal_kind = EXCLUDED.principal_kind,
        principal_id = EXCLUDED.principal_id, operation_key = EXCLUDED.operation_key,
        connector_key = EXCLUDED.connector_key, connection_id = EXCLUDED.connection_id,
        operation_category = EXCLUDED.operation_category, target_agent_id = EXCLUDED.target_agent_id,
        entity_type_slug = EXCLUDED.entity_type_slug, field_path = EXCLUDED.field_path,
        entity_id = EXCLUDED.entity_id, kind = EXCLUDED.kind, audience = EXCLUDED.audience,
        condition = EXCLUDED.condition, hook = EXCLUDED.hook, tool_patterns = EXCLUDED.tool_patterns,
        approval_connection_id = COALESCE(CASE WHEN ${preserveDelivery}::boolean THEN p.approval_connection_id END, EXCLUDED.approval_connection_id),
        approval_channel_id = COALESCE(CASE WHEN ${preserveDelivery}::boolean THEN p.approval_channel_id END, EXCLUDED.approval_channel_id),
        approval_team_id = COALESCE(CASE WHEN ${preserveDelivery}::boolean THEN p.approval_team_id END, EXCLUDED.approval_team_id),
        approval_channel_name = COALESCE(CASE WHEN ${preserveDelivery}::boolean THEN p.approval_channel_name END, EXCLUDED.approval_channel_name),
        note = ${note === undefined ? sql`p.note` : sql`EXCLUDED.note`},
        updated_at = now()
      RETURNING id, organization_id, resource_class, principal_kind, principal_id,
       operation_key, connector_key, connection_id, operation_category, target_agent_id, entity_type_slug, field_path, entity_id,
       kind, note, audience, condition, hook, to_jsonb(tool_patterns) AS tool_patterns, config_key,
       approval_connection_id, approval_channel_id, approval_team_id,
       approval_channel_name
    `;
		await writeActionEffects(tx, Number(header.id), effectSet);
		header.effects = Object.fromEntries(effectSet.map(({ action, effect }) => [action, effect]));
		return header;
	};
	const row = transaction ? await write(transaction) : scope.resource_class === "connector_action"
		? await withConnectorPolicyTransaction(organizationId, write) : await sql.begin(write);
	return rowToPolicy(row);
}

export async function deleteEntityApprovalPolicy(
	args: EntityApprovalPolicyInput & { organizationId: string },
	transaction?: DbClient,
): Promise<boolean> {
	const scope = policyScope(args);
	// Never delete the workspace default (entity class, any principal, unscoped):
	// that row is the fallback and is edited, not removed.
	if (scope.resource_class === "entity" && scope.principal_kind === null && !scope.entity_type_slug &&
		!scope.field_path && scope.entity_id === null) {
		return false;
	}
	// A column this code does not name reads as NULL, its default, so the key never
	// matches a row that sets a newer scope column.
	const remove = (sql: DbClient) => sql<{ id: number }>`
    DELETE FROM write_approval_policies
    WHERE organization_id = ${args.organizationId}
      AND scope_key = write_approval_policy_scope_key(
        jsonb_populate_record(NULL::write_approval_policies, ${JSON.stringify(scope)}::text::jsonb))
    RETURNING id
  `;
	const rows = transaction ? await remove(transaction) : scope.resource_class === "connector_action"
		? await withConnectorPolicyTransaction(args.organizationId, remove) : await remove(getDb());
	return rows.length > 0;
}

/** Every audience a decision can see: none to classify, then narrowest to widest. */
const AUDIENCES = [undefined, "private", "workspace", "external", "unknown"] as const;

/** A code condition's known result as the evaluator takes it: one that ran and failed is decided (`failed`). */
function codeOutcome(entry: PolicyCodeResult | undefined): ConditionOutcome {
	if (!entry) return "unknown";
	return entry.result === "unknown" && entry.error ? "failed" : entry.result;
}

/** Whether a stored rule carries a code condition. */
function hasCodeCondition(rule: EntityApprovalPolicy): boolean {
	return Array.isArray(rule.condition) &&
		rule.condition.some((condition) => typeof condition === "object" && condition !== null && "code" in condition);
}

/** Connector decisions share one evaluator across admission, discovery and inspection. */
export async function resolveConnectorPolicy(
	args: Omit<
		Parameters<typeof evaluateConnectorPolicy>[0],
		"policies" | "allowlists" | "destinationAudience" | "classified"
	> & {
		sql?: DbClient;
		/** The verified token's app principal; a PAT's allowlist applies even when an agent is bound. */
		appPrincipalId?: string | null;
		/**
		 * Source reads and internal browser steps of an admitted parent are not
		 * caller-named actions, so caller allowlists do not apply to them.
		 */
		skipCallerAllowlists?: boolean;
		/** The write's input, whose `x-lobu-destination` value an audience rule reads. */
		input?: Record<string, unknown> | null;
		/** How the destination's audience may be read; absent = unknown. */
		destination?: DestinationLookup;
		/** How rules' classify conditions may be answered; absent = unknown. */
		classify?: PolicyClassifyLookup;
		/** How rules' code conditions may be answered; absent = unknown. */
		code?: PolicyCodeLookup;
	},
) {
	const [policies, allowlists] = await Promise.all([
		listEntityApprovalPolicies(args.organizationId, "connector_action", args.sql),
		args.skipCallerAllowlists ? [] : loadCallerActionAllowlists(args.organizationId, args.actor, args.appPrincipalId, args.sql),
	]);
	const usesCode = !!args.code && args.code.mode !== "replay" && policies.some(hasCodeCondition);
	// Discovery has no input, so there a condition on the target is unknown like any other.
	const target = args.input && args.connectionId !== null && (usesCode || policies.some((rule) => readsTarget(rule.condition)))
		? await resolveCallTarget(args.sql ?? getDb(), args.operation.connector_key,
			{ organizationId: args.organizationId, connectionId: args.connectionId,
				inputSchema: args.operation.input_schema, input: args.input })
		: null;
	// The looked-up target always replaces one a caller wrote into its input.
	const input = args.input && { ...args.input, [TARGET_FIELD]: target ?? undefined };
	const evaluation = { ...args, input, policies, allowlists };
	// Classify and code conditions first: which rules hold decides whether the audience matters.
	const lookup = args.classify;
	const code = args.code;
	// A code condition's facts (its conversation is a query) are read only when
	// deciding fresh and some rule has one.
	const facts = code && usesCode ? { ...(await code.facts()), target } : null;
	const known = code ? knownCodeResult(code, facts) : null;
	const answer = (): NonNullable<Parameters<typeof evaluateConnectorPolicy>[0]["classified"]> => {
		const classified = lookup && classifiedFrom(lookup.results, input);
		return (rule, index, condition) =>
			"code" in condition
				? codeOutcome(known?.(rule, index, condition))
				: (classified?.(rule, index, condition) ?? "unknown");
	};
	const askModel = !!lookup?.live && !!args.input;
	const runCode = facts !== null;
	if (askModel || runCode) {
		const wanted: PolicyClassifyRequest[] = [];
		const wantedCode: PolicyCodeRequest[] = [];
		const stored = answer();
		// The widest audience reaches every rule, so this collects every unanswered condition.
		evaluateConnectorPolicy({
			...evaluation,
			destinationAudience: "unknown",
			classified: (rule, index, condition) => {
				const outcome = stored(rule, index, condition);
				if ("code" in condition) {
					if (runCode && known!(rule, index, condition) === undefined) wantedCode.push({ rule, index, condition });
				} else if (askModel && outcome === "unknown") wanted.push({ rule, index, condition });
				return outcome;
			},
		});
		// Evaluate only when an answer could change the decision for some audience.
		const couldChange = (wanted.length > 0 || wantedCode.length > 0) && AUDIENCES.some((destinationAudience) => {
			const at = { ...evaluation, destinationAudience, classified: stored };
			return evaluateConnectorPolicy({ ...at, unknownConditions: "strict" }).effect !==
				evaluateConnectorPolicy({ ...at, unknownConditions: "lenient" }).effect;
		});
		if (couldChange) {
			// A claim holds the run's lock: never run code under it. The caller evaluates outside and claims again.
			if (wantedCode.length > 0 && code!.mode === "claim") code!.sendBack!();
			const [classifiedResults, codeResults] = await Promise.all([
				wanted.length > 0 ? classifyPolicyConditions(args.organizationId, wanted, input!) : [],
				wantedCode.length > 0 ? code!.evaluate!(wantedCode, facts!) : [],
			]);
			lookup?.results.push(...classifiedResults);
			code?.results.push(...codeResults);
		}
	}
	const classified = { ...evaluation, classified: lookup || known ? answer() : undefined };
	// Ask the connector only when an audience rule could change the result.
	const destinationAudience = destinationAudienceMatters(classified)
		? await classifyDestination({
			organizationId: args.organizationId, connectionId: args.connectionId, operation: args.operation,
			input: args.input, lookup: args.destination,
		})
		: undefined;
	const result = evaluateConnectorPolicy({ ...classified, destinationAudience });
	if (!known) return result;
	// A deciding rule whose code condition failed applies as unknown; name the error.
	const byId = new Map(policies.map((rule) => [rule.id, rule]));
	return {
		...result,
		rules: result.rules.map((ref) => {
			const rule = byId.get(ref.id);
			const error = rule ? codeConditionError(rule, known) : undefined;
			return error ? { ...ref, error } : ref;
		}),
	};
}

/** Reconstruct the original requester from a durable operation, never its reviewer. */
export async function resolveStoredActingPrincipal(
	sql: DbClient,
	organizationId: string,
	principalKind: string | null,
	principalId: string | null,
): Promise<ActingPrincipal> {
	if (principalKind === "user") {
		return { kind: "user", id: null, ownerAgentId: null, ownerResolved: true };
	}
	if (principalKind === "app" && principalId !== null) {
		return { kind: "app", id: principalId, ownerAgentId: null, ownerResolved: true };
	}
	if (principalKind === "agent") {
		return { kind: "agent", id: principalId, ownerAgentId: null,
			ownerResolved: principalId === null || await agentExistsInOrg(sql, principalId, organizationId) };
	}
	const automationId = principalKind === "automation" ? automationIdFromPrincipalId(principalId) : null;
	if (automationId !== null) {
		return resolveActingPrincipal(sql, { organizationId, sessionAutomationId: automationId });
	}
	return { kind: "agent", id: principalId, ownerAgentId: null, ownerResolved: false };
}
