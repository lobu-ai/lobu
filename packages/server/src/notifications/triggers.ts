import { buildEventChatMessage } from "./event-card";
import { connectorPolicyNote, type ConnectorPolicyExplanation } from "../authz/connector-policy";
import { findExistingPersonalOrg } from "../auth/personal-org-provisioning";
import { type DbClient, getDb } from "../db/client";
import { emit } from "../events/emitter";
import type { McpActivityAttribution } from "../lobu/stores/mcp-client-conversations";
import {
	BROWSER_SESSION_EXPIRED_KIND,
	CONNECTION_AUTHORIZATION_KIND,
	CONNECTOR_OPERATION_APPROVAL_KIND,
	ENTITY_CHANGE_APPROVAL_KIND,
	INVITATION_RECEIVED_KIND,
} from "../utils/platform-notification-kinds";
import { buildResourcePermalink } from "../utils/url-builder";
import logger from "../utils/logger";
import { isManagedAuthLenderSlug } from "../workspace/managed-auth-discovery";
import { resolveAskAffordance } from "./ask-schema";
import type { ActionOrigin } from "./action-card-state";
import { createNotificationForUsers, getOrgSlug } from "./service";
import { resolveRunDeciderUserId } from "../tools/admin/run-decider";

/** Notification content minus the org id (the dispatch helpers stamp it). */
type OrgNotification = Omit<
	Parameters<typeof createNotificationForUsers>[1],
	"organizationId"
>;

type FieldChangeApprovalDetails = {
	kind: "entity_field_change";
	actorLabel?: string | null;
	entityId?: number | null;
	entityType?: string | null;
	entityName?: string | null;
	entityUrl?: string | null;
	fields: Record<string, unknown>;
	current?: Record<string, unknown> | null;
	reason?: string | null;
};

type EntityChangeApprovalDetails = {
	kind: "entity_change";
	operation: "create" | "delete" | "link" | "unlink";
	actorLabel?: string | null;
	entityId?: number | null;
	entityType?: string | null;
	entityName?: string | null;
	entityUrl?: string | null;
	proposal?: Record<string, unknown> | null;
	current?: Record<string, unknown> | null;
	reason?: string | null;
};

export type ActionApprovalDetails =
	| FieldChangeApprovalDetails
	| EntityChangeApprovalDetails;

/**
 * Escape user/agent-controlled text for the in-app Markdown body (GFM, so
 * strikethrough and autolinks are live too). These strings are entity names,
 * actor labels, and JSON values, and they get interpolated INTO our own
 * `**bold**` and `[label](url)` chrome — so anything that could terminate that
 * chrome early, or start markup of its own, has to be neutralised:
 *  - `` \ ` * _ ~ `` — emphasis/strikethrough/code delimiters. Missing `~` let
 *    an actor named `~~trusted agent~~` render struck-through.
 *  - `[` and `]` — a stray `]` closes our link label early, letting the rest of
 *    the name escape the anchor. Escaping is unconditional: a lookahead rule
 *    (only before `(`) missed unmatched brackets. The renderer strips the
 *    backslashes, so `[ 886 ]` still displays literally.
 *  - `<` and `>` — GFM autolinks. `<https://evil.example>` became a real
 *    attacker-controlled anchor inside a trusted-looking card.
 *  - Leading block marks — reasons render as their own paragraph, so headings,
 *    quotes, lists, and setext underlines must stay literal text there.
 */
function escapeMarkdownText(value: string): string {
	return value
		.replace(/([\\`*_~[\]<>])/g, "\\$1")
		// Setext underlines and thematic breaks: ANY run length turns the line
		// above into a heading ("Trusted line\n=" renders as <h1>), so this is not
		// limited to the 3+ runs that form a `---` rule.
		.replace(/^([ \t]{0,3})([-=]+)(?=[ \t]*$)/gm, "$1\\$2")
		.replace(/^([ \t]{0,3})(?=[#>+-](?:\s|$))/gm, "$1\\")
		.replace(/^([ \t]{0,3}\d{1,9})([.)])(?=\s|$)/gm, "$1\\$2");
}

/** Raw display text; each emitter applies its own escaping. */
function displayNotificationValue(value: unknown): string {
	if (value === undefined || value === null || value === "") return "Not set";
	if (typeof value === "string") return value;
	return JSON.stringify(value, null, 2);
}

function truncateNotificationLine(value: string): string {
	const normalized = value.replace(/\s+/g, " ").trim();
	return normalized.length > 480
		? `${normalized.slice(0, 477)}...`
		: normalized;
}


/** "$parent_id" → "Parent id", "entity_type" → "Entity type". */
export function formatLabel(value: string): string {
	return value
		.replace(/^\$/, "")
		.replace(/[_-]/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/^./, (char) => char.toUpperCase());
}

/** "Update topic fields: Severity, Name" — shared with the propose path. */
export function formatFieldChangeAction(
	entityType: string | null | undefined,
	fields: string[],
): string {
	const fieldList = fields.map(formatLabel).join(", ") || "field";
	const fieldNoun = fields.length === 1 ? "field" : "fields";
	const entityLabel = entityType
		? formatLabel(entityType).toLowerCase()
		: "entity";
	return `Update ${entityLabel} ${fieldNoun}: ${fieldList}`;
}

function formatReviewLink(url: string): string {
	return `[Review in Lobu](${url})`;
}

/**
 * Raw before/after pair. Kept UNASSEMBLED so each emitter can escape the two
 * values without touching the `~old~` strikethrough delimiters it adds itself —
 * escaping a pre-assembled string turned our own markup into literal `\~`.
 */
function compactDiffValues(
	currentValue: unknown,
	proposedValue: unknown,
): { current: string; proposed: string } {
	return {
		current: truncateNotificationLine(displayNotificationValue(currentValue)),
		proposed: truncateNotificationLine(displayNotificationValue(proposedValue)),
	};
}

function formatWhyApprovalNeeded(reason: string | null | undefined): string {
	// Neutral fallback: this card also fires for org-policy gates (admin said
	// "updates need approval"), not only the human-owned-field guard.
	const fallback =
		"This change needs a human approval before it is applied.";
	if (!reason) return fallback;
	return reason.replace(/^Automation proposes updating /i, "Field is protected: ");
}

/**
 * "Link Example Co (#11) and Example Co (#12)": an identity change names
 * the two records it joins or separates, from the `from_entity_id` /
 * `to_entity_id` / `records` the proposal already carries. A record whose name
 * is missing keeps its id; with no ids at all the title stays generic.
 */
function formatIdentityChangeTitle(
	operation: "link" | "unlink",
	proposal: Record<string, unknown> | null | undefined,
): string {
	const verb = operation === "link" ? "Link" : "Separate";
	const ids = [proposal?.from_entity_id, proposal?.to_entity_id].filter(
		(id): id is number => typeof id === "number" && Number.isFinite(id),
	);
	if (ids.length < 2)
		return `Review ${operation === "link" ? "associating" : "separating"} identity records`;
	const records = Array.isArray(proposal?.records) ? proposal.records : [];
	const nameOf = (id: number) => {
		const record = records.find(
			(item): item is { id: number; name?: unknown } =>
				typeof item === "object" &&
				item !== null &&
				(item as { id?: unknown }).id === id,
		);
		const name =
			typeof record?.name === "string"
				? truncateNotificationLine(record.name)
				: "";
		return name ? `${name} (#${id})` : `#${id}`;
	};
	return `${verb} ${nameOf(ids[0])} and ${nameOf(ids[1])}`;
}

/**
 * What a caller's heading may not carry into a notice title: a quote mark would
 * end the quotation, and a bracket makes a link where a chat app formats titles.
 * The inbox shows a title as it is, so these are swapped rather than escaped.
 */
const QUOTED_TITLE_CHARS: Readonly<Record<string, string>> = {
	"“": "'",
	"”": "'",
	'"': "'",
	"[": "(",
	"]": ")",
	"<": "(",
	">": ")",
};

export function formatActionApprovalTitle(
	actionName: string,
	details?: ActionApprovalDetails,
	/** The caller's own heading for the request: a claim, so it stays in quotes. */
	requestTitle?: string | null,
): string {
	if (details?.kind === "entity_field_change") {
		return formatFieldChangeAction(
			details.entityType,
			Object.keys(details.fields),
		).replace(/^Update /, "Review ");
	}
	if (details?.kind === "entity_change") {
		const entityLabel = details.entityType
			? formatLabel(details.entityType).toLowerCase()
			: "entity";
		if (details.operation === "link" || details.operation === "unlink")
			return formatIdentityChangeTitle(details.operation, details.proposal);
		return details.operation === "delete"
			? `Review deleting ${entityLabel}`
			: `Review creating ${entityLabel}`;
	}
	if (requestTitle) return `“${Array.from(requestTitle, (char) => QUOTED_TITLE_CHARS[char] ?? char).join("")}”`;
	return `Action "${actionName}" needs approval`;
}

/**
 * Format-neutral content of an approval card, computed ONCE for both surfaces
 * (in-app Markdown body and Slack mrkdwn card): truncation, labels, diff lines,
 * and the "why" sentence live here. Each emitter applies the escaping required
 * by its own markup syntax.
 */
interface ApprovalRenderModel {
	requestedBy: string | null;
	entityName: string | null;
	entityUrl: string | null;
	entityId: number | null;
	/** formatLabel(entityType), for the body's entity-link fallback. */
	entityTypeLabel: string | null;
	/**
	 * Field-change diffs (null for entity_change — kinds render differently).
	 * Values stay unassembled so emitters escape them without mangling the
	 * strikethrough delimiters they wrap around `current`.
	 */
	diffs: Array<{ label: string; current: string; proposed: string }> | null;
	/** entity_change action sentence ("Create/Delete this entity"). */
	action: string | null;
	proposal: Array<{ label: string; value: string }>;
	/** Fully formatted "why" text; null omits the section. */
	why: string | null;
}

function buildApprovalRenderModel(
	details: ActionApprovalDetails,
): ApprovalRenderModel {
	const base = {
		// Collapsed to one line: these are interpolated into a single summary
		// sentence, and an embedded newline would split it across Markdown
		// paragraphs — leaving the card preview (first block only) showing a
		// truncated half-sentence.
		requestedBy: details.actorLabel
			? truncateNotificationLine(details.actorLabel)
			: null,
		entityName: details.entityName
			? truncateNotificationLine(details.entityName)
			: null,
		entityUrl: details.entityUrl ?? null,
		entityId: details.entityId ?? null,
		entityTypeLabel: details.entityType ? formatLabel(details.entityType) : null,
	};
	if (details.kind === "entity_field_change") {
		const current = details.current ?? {};
		return {
			...base,
			diffs: Object.entries(details.fields).map(([field, proposed]) => ({
				label: formatLabel(field),
				...compactDiffValues(current[field], proposed),
			})),
			action: null,
			proposal: [],
			why: formatWhyApprovalNeeded(details.reason),
		};
	}
	return {
		...base,
		diffs: null,
		action:
			details.operation === "link" ? "Associate these identity records"
			: details.operation === "unlink" ? "Separate these identity records"
			: details.operation === "delete"
				? "Delete this entity"
				: "Create this entity",
		proposal: Object.entries(details.proposal ?? {}).map(([field, value]) => ({
			label: formatLabel(field),
			value: truncateNotificationLine(displayNotificationValue(value)),
		})),
		why: details.reason ?? null,
	};
}

/**
 * In-app Markdown body. Kept tight — the structured approval card (with the
 * Approve/Reject buttons) is the primary surface; this body is the scannable
 * one-glance summary above it: WHO wants to do WHAT to WHICH entity, the diff,
 * and one review link. No "Requested by:/Proposed action:/Why approval is
 * needed:" scaffolding — a single natural sentence carries it.
 */
function renderApprovalBody(
	model: ApprovalRenderModel,
	approvalUrl?: string,
	operation?: EntityChangeApprovalDetails["operation"],
): string {
	const lines: string[] = [];
	const label = escapeMarkdownText(
		model.entityName ?? model.entityTypeLabel ?? "this entity",
	);
	// Only the label is escaped — the URL is ours (buildResourcePermalink), and
	// escaping it would break the link target.
	const entityLink = model.entityUrl
		? `[${label}](${model.entityUrl})`
		: model.entityId
			? `${label} (#${model.entityId})`
			: label;
	const who = escapeMarkdownText(model.requestedBy ?? "An automation");

	// One summary line: "<Automation> wants to <verb> <entity>."
	if (model.diffs) {
		lines.push(`**${who}** wants to update ${entityLink}:`);
		for (const d of model.diffs)
			lines.push(
				`- ${d.label}: ~${escapeMarkdownText(d.current)}~\n→ ${escapeMarkdownText(d.proposed)}`,
			);
	} else {
		const verb = operation === "link" ? "associate"
			: operation === "unlink" ? "separate"
			: operation === "delete" ? "delete" : "create";
		lines.push(`**${who}** wants to ${verb} ${entityLink}.`);
		if (model.proposal.length > 0) {
			for (const p of model.proposal)
				lines.push(`- ${p.label}: ${escapeMarkdownText(p.value)}`);
		}
	}
	// The proposer's own reason, inline and unlabeled (it reads as a sentence).
	if (model.why) lines.push("", escapeMarkdownText(model.why));
	if (approvalUrl) lines.push("", formatReviewLink(approvalUrl));
	return lines.join("\n");
}

export function formatActionApprovalBody(params: {
	connectionName?: string;
	approvalUrl?: string;
	details?: ActionApprovalDetails;
	operation?: { name?: string; target?: string | null; policy?: ConnectorPolicyExplanation | null; requestTitle?: string | null } | null;
}): string {
	if (
		params.details?.kind === "entity_field_change" ||
		params.details?.kind === "entity_change"
	) {
		return renderApprovalBody(
			buildApprovalRenderModel(params.details),
			params.approvalUrl,
			params.details.kind === "entity_change" ? params.details.operation : undefined,
		);
	}

	// Escaped like every other interpolation into this Markdown body — a
	// connection named "X](https://evil) [y" would otherwise forge an anchor.
	const connLabel = params.connectionName
		? ` on ${escapeMarkdownText(truncateNotificationLine(params.connectionName))}`
		: "";
	// First, because a list row shows only the start of the first paragraph: two
	// held clicks differ in nothing else.
	const target = params.operation?.target
		? `${escapeMarkdownText(truncateNotificationLine(params.operation.target))}. `
		: "";
	const policy = params.operation?.policy;
	const asker = policy?.principal.label;
	// A title in the caller's words doesn't say what will really run.
	const operation = params.operation?.requestTitle && params.operation.name
		? `“${escapeMarkdownText(truncateNotificationLine(params.operation.name))}”`
		: null;
	const request = asker
		? `${escapeMarkdownText(truncateNotificationLine(asker))} wants to ${operation ? `use ${operation}` : "do this"}${connLabel}.`
		: `A queued action${operation ? ` ${operation}` : ""}${connLabel} is waiting for your review.`;
	const note = policy ? connectorPolicyNote(policy) : "";
	const rule = note ? ` Rule: ${escapeMarkdownText(truncateNotificationLine(note))}` : "";
	const urlLine = params.approvalUrl
		? `\n\nReview: ${formatReviewLink(params.approvalUrl)}`
		: "";
	return `${target}${request}${rule}${urlLine}`;
}

/**
 * The chat card for an ask, on the SAME affordance rule the web row uses.
 *
 * Sharing `resolveAskAffordance` is the point: the decision "can this be
 * settled in one click, or does it need real input?" is derived once from the
 * schema and answered identically on every surface. Decision-only asks get
 * Approve/Reject; anything needing input gets the review link ONLY — a button
 * that cannot carry the human's input would report success while discarding it.
 *
 * Entity and operation approvals never come through here: they render through
 * their platform notification kinds in `notifyActionApprovalNeeded`.
 */
export function buildActionApprovalCard(params: {
	runId?: number;
	approvalUrl?: string;
	/** The card body — for an ask, the question being put to the approver. */
	summary?: string | null;
	/**
	 * The interaction's answer schema. `null` asserts "this decision takes no
	 * input"; OMITTING it means the caller does not know, which is NOT the same
	 * thing and must not render decision buttons — a family that quietly takes
	 * input would get an Approve button that discards it.
	 */
	inputSchema?: Record<string, unknown> | null;
}) {
	// Only a decision that needs no typed input (none asked, or every field
	// defaulted) is decidable from chat. Without buttons the card
	// would carry a review link and nothing else, which the markdown body
	// already says — so fall back to the body rather than repeat it.
	if (
		params.inputSchema === undefined ||
		resolveAskAffordance(params.inputSchema).kind !== "binary"
	) {
		return undefined;
	}

	return buildEventChatMessage({
		body: params.summary,
		url: params.approvalUrl,
		linkLabel: "Review in Lobu",
		decisionRunId: params.runId,
	}).card;
}

async function getOrgAdminUserIds(organizationId: string, sql: DbClient = getDb()): Promise<string[]> {
	const rows = await sql<{ userId: string }>`
    SELECT "userId"
    FROM "member"
    WHERE "organizationId" = ${organizationId}
      AND role IN ('admin', 'owner')
  `;
	return rows.map((r) => r.userId);
}

/**
 * Shared trigger tail: write the notification for the resolved recipients and
 * poke the org's SSE keys so inboxes refresh. Every trigger below ends here;
 * what varies is recipient resolution — admins (with the org slug fetched for
 * URL building) vs an explicit user — kept explicit per trigger.
 *
 * Every trigger addresses specific people: it reaches their inbox, an owner
 * DM, or an explicit chat origin. See resolveNotificationDeliveryPlan.
 */
async function sendNotification(
	orgId: string,
	userIds: string[],
	notification: OrgNotification,
	transaction?: DbClient,
): Promise<void> {
	await createNotificationForUsers(userIds, {
		organizationId: orgId,
		...notification,
	}, transaction);
	if (!transaction) emit(orgId, { keys: ["notifications", "notifications-unread-count"] });
}

/**
 * Admin-recipient triggers: resolve the org's admins/owners plus an optional
 * extra member (no-op when there is nobody — the slug isn't fetched either),
 * then build the notification with the org slug available for resource URLs.
 */
async function notifyOrgAdmins(
	orgId: string,
	build: (orgSlug: string | null) => OrgNotification,
	transaction?: DbClient,
	alsoNotifyUserId?: string | null,
): Promise<void> {
	const recipients = new Set(await getOrgAdminUserIds(orgId, transaction));
	if (alsoNotifyUserId) recipients.add(alsoNotifyUserId);
	if (recipients.size === 0) return;

	const orgSlug = await getOrgSlug(orgId, transaction);
	await sendNotification(orgId, [...recipients], build(orgSlug), transaction);
}

/**
 * Which user, if any, should get the approval as a Slack DM.
 *
 * Notification delivery selects a resolved owner DM before channel targets,
 * so this is a real precedence decision and not a
 * preference: hand it the requester while a chat origin is also set and an
 * approval asked for in a channel silently lands in the asker's DM instead,
 * inverting the documented conversation → DM → inbox order.
 *
 * A field owner always wins — they own the change under review, and routing it
 * to them is the point of the tier. The requester is the fallback that gives an
 * MCP-initiated approval (no chat coordinates at all) somewhere to go.
 */
export function resolveApprovalDmTarget(params: {
	ownerUserId?: string | null;
	requesterUserId?: string | null;
	connectionId?: string | null;
	channelId?: string | null;
}): string | null {
	if (params.ownerUserId) return params.ownerUserId;
	if (params.connectionId || params.channelId) return null;
	return params.requesterUserId ?? null;
}

/** Server-verified routing preserved on an operation before a later policy recheck. */
export type ActionApprovalNotificationContext = Pick<Parameters<typeof notifyActionApprovalNeeded>[0],
	"connectionId" | "channelId" | "teamId" | "requesterUserId" | "mcpActivity" | "actionOrigin">;

export async function notifyActionApprovalNeeded(params: {
	/** A private decision goes to the verified connection owner alone. */
	exclusiveOwner?: string;
	orgId: string;
	runId: number;
	actionKey: string;
	connectionName?: string;
	eventId: number;
	approvalUrl?: string;
	connectionId?: string | null;
	channelId?: string | null;
	teamId?: string | null;
	/** Field owner — routes the Slack card to their DM before the channel tier. */
	ownerUserId?: string | null;
	/**
	 * The human whose turn queued this approval. Used as the DM tier when there
	 * is no field owner AND no chat origin — an MCP-initiated approval (Claude
	 * Code, claude.ai) carries no chat coordinates at all, so without this it
	 * would have no chat destination and land in the inbox alone.
	 */
	requesterUserId?: string | null;
	mcpActivity?: McpActivityAttribution | null;
	actionOrigin?: ActionOrigin | null;
	details?: ActionApprovalDetails;
	/**
	 * Set ONLY for a connector operation (`run_type = 'action'`). Its presence
	 * is what routes the notification through the platform notification kind and puts
	 * Approve/Reject on the chat card — builder runs (`manage_automations`,
	 * `manage_agents`) also arrive without `details`, but the chat click handler
	 * cannot decide them, so they must not be inferred into this family.
	 */
	operation?: {
		/** Human-readable operation name. */
		name: string;
		/** The operation's input, rendered so the decision can be made from chat. */
		input: Record<string, unknown>;
		/** What the input's internal references point at; see `describeReviewTarget`. */
		target: string | null;
		/** Who asked, and the rules that held it. */
		policy: ConnectorPolicyExplanation;
		/** What the caller called this request, or null when it gave no title. */
		requestTitle: string | null;
	} | null;
}, transaction?: DbClient): Promise<void> {
	const operation = params.operation ?? null;
	// Keep structured evidence on the event as well as the readable body.
	const entityChange = params.details
		? (buildApprovalRenderModel(params.details) as unknown as Record<string, unknown>)
		: null;
	// Everyone who can decide the run hears about it: the admins, plus the
	// member the run names as its decider (their own device, or a field they own).
	const deciderUserId = await resolveRunDeciderUserId(
		transaction ?? getDb(),
		params.runId,
		params.orgId,
	);
	const build = (orgSlug: string | null): OrgNotification => {
		// Run-scoped, via the shared permalink resolver — same reasoning as the
		// approval_url: the pending event is superseded on approve→complete, but the
		// run link stays valid across the chain. (baseUrl omitted → relative link,
		// which the inbox resolves against the current origin.)
		const resourceUrl = buildResourcePermalink(orgSlug, {
			kind: "run",
			runId: params.runId,
		});
		return {
			type: "action_approval_needed",
			title: formatActionApprovalTitle(operation?.name ?? params.actionKey, params.details, operation?.requestTitle),
			body: formatActionApprovalBody(params),
			// Native decisions retain their structured evidence and server-owned run id.
			...(operation
				? {
						semanticType: CONNECTOR_OPERATION_APPROVAL_KIND,
						payloadData: {
							operation: operation.name,
							connection: params.connectionName ?? null,
							input: operation.input,
						},
						decisionRunId: params.runId,
					}
				: {}),
			...(entityChange
				? {
						semanticType: ENTITY_CHANGE_APPROVAL_KIND,
						payloadData: entityChange,
						decisionRunId: params.runId,
					}
				: {}),
			resourceType: "event",
			resourceId: String(params.eventId),
			resourceUrl,
			// With no linked owner DM, leave the decision in the owner's inbox.
			connectionId: params.exclusiveOwner ? undefined : params.connectionId,
			channelId: params.exclusiveOwner ? undefined : params.channelId,
			teamId: params.exclusiveOwner ? undefined : params.teamId,
			ownerUserId: params.exclusiveOwner ?? resolveApprovalDmTarget(params),
			// A run persisted before the activity carried its owner reloads
			// without one; the verified requester made that MCP call.
			mcpActivity: params.mcpActivity
				? {
						...params.mcpActivity,
						userId: params.mcpActivity.userId ?? params.requesterUserId ?? null,
					}
				: params.mcpActivity,
			actionOrigin: params.actionOrigin,
		};
	};
	if (params.exclusiveOwner) {
		if (deciderUserId !== params.exclusiveOwner) throw new Error("Connection owner changed during review");
		await sendNotification(params.orgId, [deciderUserId], build(await getOrgSlug(params.orgId, transaction)), transaction);
	} else {
		await notifyOrgAdmins(params.orgId, build, transaction, deciderUserId);
	}
}

/** Deep-link into a single connection (settings / re-auth), not the connectors list. */
function connectionDetailUrl(
	orgSlug: string | null | undefined,
	connectorKey: string,
	connectionId: number,
): string | undefined {
	if (!orgSlug) return undefined;
	return `/${orgSlug}/connectors/${connectorKey}/${connectionId}`;
}

/**
 * A managed grant's owner is deliberately not a member of the lender workspace
 * that holds it, so a notice there would sit in an inbox they cannot read and
 * link to a connection page they cannot open. Tell them in their own workspace
 * instead, and point at the path that works for them: `connect_managed`
 * reconnects their grant in place.
 *
 * Only a rejected grant gets one. A pending grant is always created by the
 * owner's own `connect_managed` call, which already handed them the consent
 * link, so a "finish authorizing" notice would only repeat it.
 *
 * This is a `generic` notice with no resource on purpose. The inbox projects a
 * `connection_permission_request` from a connection in the notice's own
 * workspace (hidden when none matches), and a connection resource would be
 * linked as a connection of the owner's workspace.
 */
async function notifyManagedGrantOwner(params: {
	ownerUserId: string;
	displayName: string | null;
	connectorKey: string;
	lenderSlug: string;
	connectionSlug: string;
}): Promise<void> {
	const home = await findExistingPersonalOrg(params.ownerUserId, getDb());
	if (!home) {
		logger.info(
			{ user_id: params.ownerUserId, connector_key: params.connectorKey },
			"[Notifications] Managed grant owner has no personal workspace; skipping reauthorization notice",
		);
		return;
	}
	// Name the exact grant: a connector-only retry is refused when the owner
	// holds several revoked grants, and can renew a different active account.
	const reconnect =
		`ask your agent to run connect_managed again with managed_by_org '${params.lenderSlug}', ` +
		`connector_key '${params.connectorKey}' and slug '${params.connectionSlug}'`;
	const managedBy = `managedBy: { org: '${params.lenderSlug}', connectionSlug: '${params.connectionSlug}' }`;
	await sendNotification(home.id, [params.ownerUserId], {
		type: "generic",
		title: `Connection "${params.displayName ?? params.connectorKey}" needs authorization`,
		body: `Its account authorization expired or was revoked. If you revoked it on purpose, you can ignore this. Otherwise, ${reconnect} to restore access. This is the grant your local runtime uses as ${managedBy}.`,
		ownerUserId: params.ownerUserId,
		semanticType: CONNECTION_AUTHORIZATION_KIND,
		payloadData: {
			connector: params.connectorKey,
			status: "Authorization expired",
			managed_by_org: params.lenderSlug,
			connection_slug: params.connectionSlug,
		},
	});
}

export async function notifyConnectionPermissionRequest(params: {
	orgId: string;
	connectionId: number;
	connectorKey: string;
	/** `grant_rejected`: the provider rejected an existing grant, so the account must consent again. */
	reason?: "setup" | "grant_rejected";
}): Promise<void> {
	const grantRejected = params.reason === "grant_rejected";
	const sql = getDb();
	const [connection] = await sql`
		SELECT c.created_by, c.display_name, c.slug, o.slug AS org_slug,
			m."userId" IS NOT NULL AS owner_is_member,
			c.config->>'consent_only' = 'true' AS consent_only
		FROM connections c
		JOIN "organization" o ON o.id = c.organization_id
		LEFT JOIN "member" m ON m."organizationId" = c.organization_id AND m."userId" = c.created_by
		WHERE c.organization_id = ${params.orgId} AND c.id = ${params.connectionId} AND c.deleted_at IS NULL
	`;
	if (!connection?.created_by) return;
	if (!connection.owner_is_member) {
		if (
			grantRejected &&
			connection.consent_only &&
			isManagedAuthLenderSlug(connection.org_slug)
		) {
			await notifyManagedGrantOwner({
				ownerUserId: connection.created_by,
				displayName: connection.display_name,
				connectorKey: params.connectorKey,
				lenderSlug: connection.org_slug,
				connectionSlug: connection.slug,
			});
		}
		return;
	}
	const orgSlug = await getOrgSlug(params.orgId);
	await sendNotification(params.orgId, [connection.created_by], {
		type: "connection_permission_request",
		title: `Connection "${connection.display_name ?? params.connectorKey}" needs authorization`,
		body: grantRejected
			? "Its account authorization expired or was revoked. If you revoked it on purpose, you can ignore this. Otherwise, reconnect it to restore access."
			: "Connect your account to finish setting up this connection.",
		ownerUserId: connection.created_by,
		semanticType: CONNECTION_AUTHORIZATION_KIND,
		payloadData: {
			connector: params.connectorKey,
			status: grantRejected
				? "Authorization expired"
				: "Waiting for OAuth authorization",
		},
		resourceType: "connection",
		resourceId: String(params.connectionId),
		resourceUrl: connectionDetailUrl(
			orgSlug,
			params.connectorKey,
			params.connectionId,
		),
	});
}

export async function notifyBrowserAuthExpired(params: {
	orgId: string;
	connectionId: number;
	connectorKey: string;
	/**
	 * The stored credential the user renews: a cookie `browser_session`, an
	 * API key (`env`), or an account grant (`oauth_account`). Omitted for
	 * connectors that reuse the live session in the paired browser (e.g.
	 * Revolut, LinkedIn) — those just need the user to re-login on the site.
	 */
	authProfile?: { slug: string; kind: string } | null;
}, transaction?: DbClient): Promise<void> {
	const profile = params.authProfile;
	const fix = !profile
		? `Open ${params.connectorKey} in the browser where your Lobu Chrome extension runs and sign in.`
		: profile.kind === "oauth_account"
			? `Reconnect the ${params.connectorKey} account from this connection.`
			: `Refresh auth profile ${profile.slug} using the connector’s authorization instructions.`;
	await notifyOrgAdmins(params.orgId, (orgSlug) => ({
		type: "browser_auth_expired",
		title: `${params.connectorKey} needs sign-in`,
		body: "Syncing has stopped until its sign-in is renewed.",
		semanticType: BROWSER_SESSION_EXPIRED_KIND,
		payloadData: {
			connector: params.connectorKey,
			status: !profile || profile.kind === "browser_session"
				? "Session expired — syncing stopped"
				: "Sign-in rejected — syncing stopped",
			fix,
		},
		resourceType: "connection",
		resourceId: String(params.connectionId),
		// Connection detail is where re-auth / browser profile is managed —
		// not Infrastructure (devices) or a bare connectors list.
		resourceUrl: connectionDetailUrl(
			orgSlug,
			params.connectorKey,
			params.connectionId,
		),
	}), transaction);
}

/**
 * A connection that was collecting has stopped. The connector-health scan owns
 * the verdict and the once-per-episode claim; this only tells the org's admins,
 * who are the people able to fix a binding, a device, or a token. `summary` is
 * scan-authored copy; `lastError` comes from the connector and is escaped.
 */
export async function notifyConnectionStoppedCollecting(params: {
	orgId: string;
	connectionId: number;
	connectorKey: string;
	displayName: string | null;
	summary: string;
	lastError: string | null;
}, transaction?: DbClient): Promise<void> {
	const label = params.displayName?.trim() || params.connectorKey;
	const body = params.lastError
		? `${params.summary}\n\nLast error: ${escapeMarkdownText(params.lastError.slice(0, 500))}`
		: params.summary;
	await notifyOrgAdmins(params.orgId, (orgSlug) => ({
		type: "generic",
		title: `${label} needs attention`,
		body,
		resourceType: "connection",
		resourceId: String(params.connectionId),
		resourceUrl: connectionDetailUrl(
			orgSlug,
			params.connectorKey,
			params.connectionId,
		),
	}), transaction);
}

export async function notifyInvitationReceived(params: {
	orgId: string;
	userId: string;
	orgName: string;
	inviterName?: string;
	/** Invitation row id — required for the accept deep-link. */
	invitationId: string;
}): Promise<void> {
	const inviterLabel = params.inviterName ? ` by ${params.inviterName}` : "";
	// Same path the invite email uses — members list is NOT the accept UI.
	const acceptPath = `/auth/accept-invitation?invitationId=${encodeURIComponent(params.invitationId)}`;
	await sendNotification(params.orgId, [params.userId], {
		type: "invitation_received",
		title: `You've been invited to ${params.orgName}`,
		semanticType: INVITATION_RECEIVED_KIND,
		payloadData: {
			organization: params.orgName,
			invitedBy: params.inviterName ?? null,
		},
		body: `You were invited${inviterLabel} to join the organization.`,
		resourceType: "invitation",
		resourceId: params.invitationId,
		resourceUrl: acceptPath,
	});
}

/** A user grant a device action waited for; the worker names it on its failed completion. */
export interface DeviceGrantRequest {
	kind: "site_access";
	/** The http(s) origin the browser needs access to. */
	subject: string;
}

/** Read a worker-reported `action_output.device_grant`; anything malformed is ignored. */
export function readDeviceGrant(actionOutput: unknown): DeviceGrantRequest | null {
	if (!actionOutput || typeof actionOutput !== "object") return null;
	const grant = (actionOutput as { device_grant?: unknown }).device_grant;
	if (!grant || typeof grant !== "object") return null;
	const { kind, subject } = grant as { kind?: unknown; subject?: unknown };
	if (kind !== "site_access" || typeof subject !== "string") return null;
	try {
		const url = new URL(subject);
		if ((url.protocol !== "http:" && url.protocol !== "https:") || url.origin !== subject) return null;
	} catch {
		return null;
	}
	return { kind, subject };
}

const DEVICE_GRANT_WINDOW_MS = 60 * 60_000;

/**
 * One reminder per device, grant and hour: an agent retrying the same blocked
 * site must not flood the owner's inbox, yet a later session still asks again.
 */
export function deviceGrantNotificationKey(
	deviceWorkerId: string,
	grant: DeviceGrantRequest,
	now = Date.now(),
): string {
	const window = Math.floor(now / DEVICE_GRANT_WINDOW_MS);
	return `device_grant:${deviceWorkerId}:${grant.kind}:${grant.subject}:${window}`;
}

/**
 * The device's owner is the only person who can make the grant, so they, not
 * the run's requester or the org admins, hear about it. The browser shows its
 * own notification too; this one reaches the owner away from that browser.
 */
export async function notifyDeviceGrantNeeded(params: {
	orgId: string;
	runId: number;
	grant: DeviceGrantRequest;
}): Promise<void> {
	const sql = getDb();
	const [device] = await sql`
		SELECT dw.id, dw.user_id, c.id AS connection_id, c.status AS connection_status,
			c.connector_key, c.display_name
		FROM runs r
		-- The device that claimed the run is the one missing the grant; the
		-- connection's pin can move to another device while it runs.
		JOIN device_workers dw ON dw.id = r.executed_by_device_worker_id
		JOIN "member" m ON m."organizationId" = r.organization_id AND m."userId" = dw.user_id
		-- Browser steps run on the transport connection; their parent retains
		-- the source connection whose setup needs the grant.
		LEFT JOIN runs parent ON parent.id = r.parent_run_id AND parent.organization_id = r.organization_id
		LEFT JOIN connections c
			ON c.id = COALESCE(parent.connection_id, r.connection_id)
			AND c.organization_id = r.organization_id AND c.deleted_at IS NULL
		WHERE r.id = ${params.runId} AND r.organization_id = ${params.orgId}
	`;
	if (!device?.user_id) return;
	const host = new URL(params.grant.subject).host;
	const base = {
		type: "generic" as const,
		title: `Allow Lobu on ${host}`,
		ownerUserId: device.user_id,
		idempotencyKey: deviceGrantNotificationKey(String(device.id), params.grant),
	};
	// An unfinished connection is set up from the connection itself, not by an
	// agent retrying the run, so the owner is sent where the check runs again.
	if (device.connection_id && device.connection_status === "pending_auth") {
		const orgSlug = await getOrgSlug(params.orgId);
		await sendNotification(params.orgId, [device.user_id], {
			...base,
			body: `Lobu needs access to ${host} in your browser to finish setting up ${device.display_name ?? "this connection"}. Click the Lobu notification in Chrome, or allow the site in the Lobu side panel, then open the connection in Lobu and verify it again.`,
			resourceType: "connection",
			resourceId: String(device.connection_id),
			resourceUrl: connectionDetailUrl(orgSlug, device.connector_key, device.connection_id),
		});
		return;
	}
	await sendNotification(params.orgId, [device.user_id], {
		...base,
		body: `An agent tried to open ${host} in your browser, but Lobu doesn't have access to that site yet. Click the Lobu notification in Chrome, or allow the site in the Lobu side panel, then ask the agent to try again.`,
		resourceType: "run",
		resourceId: String(params.runId),
	});
}
