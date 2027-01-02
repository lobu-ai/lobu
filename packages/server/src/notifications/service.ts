import { randomUUID } from "node:crypto";
import {
  type DeliveryRecord,
  type DeliveryTaskContext,
  deliveryAttempt,
  deliveryError,
  NotificationDeliveryError,
  projectDelivery,
  storedDeliveryRecords,
} from "./delivery";
import type { AdapterPostableMessage, CardElement } from "chat";
import { connectionFkVisibilitySql, inlineSqlParams, sqlLiteral } from "../authz/connection-visibility";
import { resourceVisibilitySql } from "../authz/resource-visibility";
import { inheritEventAccess, loadAutomationRunAccess } from "../authz/event-inheritance";
import { type EntityReadRestrictions, eventReadPolicySql } from "../authz/entity-read-policy";
import { loadConfiguredAutomationDeliveryTarget } from "../automations/delivery-target";
import {
	type DbClient,
	getDb,
	parsePgNumberArray,
	pgBigintArray,
	pgTextArray,
} from "../db/client";
import { resolveBoundChannelRows } from "../gateway/channels/bound-channels";
import { getChatInstanceManager } from "../lobu/gateway";
import { emit } from "../events/emitter";
import { NOTIFICATION_DELIVERY_TASK } from "../scheduled/task-definitions";
import { enqueueTasksInTransaction } from "../scheduled/task-scheduler";
import type { McpActivityAttribution } from "../lobu/stores/mcp-client-conversations";
import { resolveChatUserIdForUser } from "../lobu/stores/chat-identity.js";
import { runtimeConnectionIdToSlug } from "../lobu/stores/connections-projection.js";
import { getPlatformDescriptor } from "../gateway/connections/platforms/index.js";
import type { ExpiredConnectionApprovals } from "../operations/settle-connection-holds";
import { insertEvent } from "../utils/insert-event";
import { automationNameColumn, automationNameJoin } from "../utils/automation-attribution-sql";
import {
	buildResourcePermalink,
	getOrganizationSlug,
	toAbsolutePermalink,
} from "../utils/url-builder";
import logger from "../utils/logger";
import { isUniqueViolation } from "../utils/pg-errors";
import { withdrawUnopenedDraft } from "./browser-handoff";
import { enqueuePush } from "./push-queue";
import { type ConversationAudience, conversationMayReadEvent } from "./event-audience";
import { buildEventChatMessage } from "./event-card";
import { CONNECTOR_OPERATION_APPROVAL_KIND } from "../utils/platform-notification-kinds";
import {
	addActionOrigin,
	actionResolutionText,
	type ActionOrigin,
	type ActionResolution,
	isCard,
	settleActionCard,
} from "./action-card-state";

interface CreateNotificationParams {
	/** Server-stamped send-only inbox provenance; never accepted from notification data. */
	inboxSubmission?: { organization_id: string; user_id: string | null; agent_id: string | null; automation_id: number | null; run_id: number | null; inbox: string };
	inboxFingerprint?: string;
	organizationId: string;
	type:
		| "action_approval_needed"
		| "connection_permission_request"
		| "invitation_received"
		| "browser_auth_expired"
		| "generic"
		| "agent_message";
	title: string;
	body?: string | null;
	/** Event kind retained with the structured data; custom chat UI opens the event. */
	semanticType?: string;
	/** Structured event data, independent of the chat summary. */
	payloadData?: Record<string, unknown>;
	/**
	 * Run this notification's card may decide, rendering Approve/Reject on the
	 * chat card. The click is authorized in the interaction bridge against a
	 * chat identity that maps to an org admin/owner — setting this does not by
	 * itself grant anyone the decision.
	 */
	decisionRunId?: number | null;
	resourceType?: string | null;
	resourceId?: string | null;
	resourceUrl?: string | null;
	browserUrl?: string | null;
	/** Page-activated action run that makes browserUrl actionable. */
	browserRunId?: number | null;
	/** Stable producer key used to collapse retried notification sends. */
	idempotencyKey?: string | null;
	/** When set, deliver only through this specific bot connection */
	connectionId?: string | null;
	/** When set, deliver only to this Automation-subscribed channel. */
	channelId?: string | null;
	/** Optional workspace/team guard for channel-scoped delivery. */
	teamId?: string | null;
	/**
	 * Lobu user whose chat DM is the first chat destination — the owner of the
	 * change under review (field-change approvals), or the requester of an
	 * approval that has no chat origin. When set, bot delivery tries their DM
	 * FIRST, resolved via the owner's identity on that platform. When no
	 * identity resolves at creation, delivery falls back to the configured or
	 * explicit channel target, or to no chat post at all. Once a DM resolves,
	 * durable retries stay on that private destination rather than widening to a
	 * channel after a transient post failure. In-app inbox targeting is
	 * unaffected.
	 */
	ownerUserId?: string | null;
	/**
	 * Optional rich card (`chat` `CardElement`) for bot-connection delivery. When
	 * set, the bound channel gets this card instead of the markdown body; the
	 * in-app inbox entry still uses title/body.
	 */
	card?: CardElement | null;
	/**
	 * Optional entity ids to anchor the notification event to (e.g. an automation's
	 * source run, so the notification remains causally threaded). Stamped onto
	 * the notification event's `entity_ids`.
	 */
	entityIds?: number[];
	/** Exact MCP conversation or transport session that caused this notification. */
	mcpActivity?: McpActivityAttribution | null;
	/** Verified source shown on interactive cards and persisted for later edits. */
	actionOrigin?: ActionOrigin | null;
	/**
	 * The Automation run that emitted this notification, when one did.
	 *
	 * These MUST come from server-set context (`ctx.actingAutomationId` /
	 * `actingRunId`, stamped by the reaction executor), never from a caller-
	 * supplied `automation_source`. `automation_id` drives window self-exclusion, so
	 * an id a caller could choose would let one Automation hide rows from another
	 * Automation's input.
	 *
	 * Before this existed, a notification was written with no run and no
	 * Automation at all — prod notification 4858497 had `run_id` NULL while every
	 * sibling output of the same run carried 880183 — so the thing a user
	 * actually clicks could not be traced back to the run that sent it.
	 */
	automationId?: number | null;
	automationVersionId?: number | null;
	runId?: number | null;
}

/**
 * Forward a notification to the org's active chat-bot connections so it lands
 * in the bound channel — e.g. an automation digest posting to #leads.
 *
 * Resolves connections + their Automation subscriptions straight from Postgres.
 * Durable delivery may run on any app pod; the chat manager lazily hydrates an
 * active connection on the claiming pod before it posts.
 *
 * A connection bound to several channels produces one independently receipted
 * destination per channel.
 */
interface BotDeliveryTarget {
	connectionId: string;
	platform: string;
	/** Platform-prefixed channel id ready for `chat.channel()`, e.g. "slack:C0123ABCD". */
	channelKey: string;
	/** Workspace/team id from the subscription — keys the owner-DM identity lookup. */
	teamId: string | null;
}

/**
 * Resolve where a notification should be posted.
 *
 * Two branches, UNIONed:
 *
 *   (A) The org's OWN active chat connections JOINed to their subscriptions,
 *       scoped to (org, agent) — the multi-tenant default. A connection with no
 *       subscription has no target; several subscribed channels yield one
 *       target each.
 *
 *   (B) Hosted-preview cross-org delivery. The hosted preview bot is ONE
 *       connection living in its OWN org under a placeholder agent, that fans
 *       out to agents across MANY orgs — a `/lobu link <code>` writes the
 *       subscription under the claim's org, never the connection's. So branch (A)'s
 *       `(org, agent)` JOIN misses it on BOTH columns and proactive
 *       notifications silently drop. This branch resolves the org's bindings
 *       through the shared preview connection, mirroring the inbound
 *       concrete-connection routing. It is gated HARD to the single previewMode
 *       connection per platform and, when that connection is workspace-scoped,
 *       to bindings from the same workspace. It is NOT joined on `agent_id`, so
 *       the hosted connection's placeholder agent does not hide tenant bindings.
 *
 * A legacy tenantless hosted connection can serve all of its bindings. A
 * workspace-scoped hosted connection serves only bindings carrying that same
 * team id, so channel ids cannot collide across workspaces.
 *
 * Exported for testing the delivery path against a real DB.
 */
export async function resolveBotDeliveryTargets(
	organizationId: string,
	opts?:
		| string
		| null
		| {
				connectionId?: string | null;
				channelId?: string | null;
				teamId?: string | null;
		  },
	sql: DbClient = getDb(),
): Promise<BotDeliveryTarget[]> {
	const connectionId =
		typeof opts === "string" || opts === null ? opts : opts?.connectionId;
	const channelId =
		typeof opts === "object" && opts !== null ? opts.channelId : null;
	const teamId = typeof opts === "object" && opts !== null ? opts.teamId : null;
	// Org-wide (no agentId): every channel any of the org's agents is bound to,
	// resolved through the right connection. Shared resolver = one home for the
	// cross-org preview invariant (see bound-channels.ts).
	const rows = await resolveBoundChannelRows(sql, {
		organizationId,
		connectionId,
	});

	const normalizedChannelId = channelId
		? channelId.includes(":")
			? channelId
			: null
		: null;

	return rows
		.filter((row) => {
			if (teamId && row.team_id !== teamId) return false;
			if (!channelId) return true;
			const rowChannelKey = row.channel_id.includes(":")
				? row.channel_id
				: `${row.platform}:${row.channel_id}`;
			const requestedChannelKey =
				normalizedChannelId ?? `${row.platform}:${channelId}`;
			return (
				row.channel_id === channelId || rowChannelKey === requestedChannelKey
			);
		})
		.map((row) => ({
			connectionId: row.id,
			platform: row.platform,
			// Bindings store the platform-prefixed id ("slack:C0123ABCD"); older rows
			// may hold the bare id, so prefix defensively.
			channelKey: row.channel_id.includes(":")
				? row.channel_id
				: `${row.platform}:${row.channel_id}`,
			teamId: row.team_id,
		}));
}

/**
 * Which chat channels a notification posts into. A post needs a destination
 * someone named: the emitting Automation's configured `delivery_target`
 * (strict), or an explicit connection/channel/team target. Neither means the
 * notification reaches its recipients' inboxes only. An explicit target that
 * resolves to no bound channel posts nowhere; it never widens to the org's
 * other channels. Owner DMs are resolved separately (`resolveOwnerDmTarget`).
 */
export async function resolveNotificationDeliveryPlan(params: {
	organizationId: string;
	automationId?: number | null;
	connectionId?: string | null;
	channelId?: string | null;
	teamId?: string | null;
}, sql: DbClient = getDb()): Promise<{ strictAutomationTarget: boolean; targets: BotDeliveryTarget[] }> {
	const configuredAutomationTarget =
		params.automationId == null
			? { configured: false, target: null }
			: await loadConfiguredAutomationDeliveryTarget(
					sql,
					params.organizationId,
					params.automationId,
				);
	if (configuredAutomationTarget.configured) {
		if (!configuredAutomationTarget.target) {
			return { strictAutomationTarget: true, targets: [] };
		}
		return {
			strictAutomationTarget: true,
			targets: await resolveBotDeliveryTargets(params.organizationId, {
				connectionId: configuredAutomationTarget.target.connectionId,
				channelId: configuredAutomationTarget.target.channelId,
				teamId: configuredAutomationTarget.target.teamId,
			}, sql),
		};
	}

	// Nothing named: inbox only. Without this guard the resolver below would
	// return every channel bound to any of the org's agents.
	if (!params.connectionId && !params.channelId && !params.teamId) {
		return { strictAutomationTarget: false, targets: [] };
	}

	const targets = await resolveBotDeliveryTargets(params.organizationId, {
		connectionId: params.connectionId,
		channelId: params.channelId,
		teamId: params.teamId,
	}, sql);
	if (targets.length === 0) {
		logger.warn(
			{
				organizationId: params.organizationId,
				connectionId: params.connectionId,
				channelId: params.channelId,
				teamId: params.teamId,
			},
			"[Notifications] Explicit delivery target resolved to no bound channels — skipping chat delivery",
		);
	}
	return { strictAutomationTarget: false, targets };
}

/**
 * Whether this connection's platform can open a DM with someone it has never
 * messaged. Reads the stored config and hands it to the platform's own
 * descriptor, which owns the rule — Slack needs nothing beyond its bot token
 * and declares no hook; Google Chat needs domain-wide delegation to CREATE a
 * space and answers from `impersonateUser`.
 *
 * Fails OPEN on an unreadable connection: a missing row here means the target
 * was resolved from a binding whose connection just vanished, and that is the
 * delivery task's error to report, not a reason to silently re-route a DM that
 * a caller explicitly asked to be owner-routed.
 */
async function connectionCanOpenDm(
	connectionId: string,
	platform: string,
	sql: DbClient,
): Promise<boolean> {
	const descriptor = getPlatformDescriptor(platform);
	if (!descriptor?.canOpenDirectMessage) return true;
	// Both predicates are load-bearing, not defensive noise: they reproduce
	// `connections_chat_slug_unique` (UNIQUE (slug) WHERE credential_mode IS NOT
	// NULL AND deleted_at IS NULL) exactly, which is the ONLY thing that makes
	// slug a unique key. Uniqueness is scoped to live chat rows, so a
	// soft-deleted connection may carry the same slug — and without these, a
	// `LIMIT 1` with no ORDER BY could read the dead row's config and decide DM
	// reachability from a connection that no longer exists.
	const rows = await sql<{ config: Record<string, unknown> | null; credential_mode: string | null }>`
    SELECT config, credential_mode FROM connections
    WHERE slug = ${runtimeConnectionIdToSlug(connectionId)}
      AND credential_mode IS NOT NULL
      AND deleted_at IS NULL
    LIMIT 1
  `;
	if (rows.length === 0) return true;
	return descriptor.canOpenDirectMessage(rows[0].config ?? {}, { credentialMode: rows[0].credential_mode });
}

/**
 * Owner-routed delivery target: the chat identity of `ownerUserId` on a
 * platform one of the org's bot connections lives on. Reverse-looks-up the
 * identity stamped on the owner's `$member`, scoped the way that platform
 * scopes its keys (Slack by the connection's binding team, Google Chat not at
 * all), per candidate connection in `resolveBotDeliveryTargets` order —
 * EARLIEST binding first (`ORDER BY created_at ASC`), the org's primary
 * channel. That order now also decides the PLATFORM: an org bound to both
 * Slack and Google Chat DMs the owner on whichever it bound first, so the
 * destination stays put instead of hopping when a second platform is added.
 * Null when the owner has no linked identity on any connected platform — the
 * caller falls back to channel delivery.
 * Exported for testing the tier-selection logic against a real DB.
 */
export async function resolveOwnerDmTarget(
	organizationId: string,
	ownerUserId: string,
	connectionId?: string | null,
	sql: DbClient = getDb(),
): Promise<{
	connectionId: string;
	platform: string;
	platformUserId: string;
} | null> {
	const targets = await resolveBotDeliveryTargets(
		organizationId,
		connectionId ?? null,
		sql,
	);
	const seen = new Set<string>();
	for (const target of targets) {
		// No platform branch and no teamId pre-check: `resolveChatUserIdForUser`
		// asks the platform's own descriptor how its keys are scoped, so a
		// team-scoped platform still refuses without a team while a global one
		// (Google Chat carries no workspace id) resolves normally.
		const key = `${target.connectionId}:${target.teamId ?? ""}`;
		if (seen.has(key)) continue;
		seen.add(key);
		const platformUserId = await resolveChatUserIdForUser(
			ownerUserId,
			target.platform,
			target.teamId,
			organizationId,
			sql,
		);
		if (!platformUserId) continue;
		// Resolving an identity is not the same as being able to REACH it. A
		// pinned owner DM suppresses the channel fallback, so pinning one to a
		// connection that cannot originate a DM costs the notification entirely
		// — it reaches neither the DM nor the channel. Ask the platform before
		// pinning; a connection that says no simply isn't an owner-DM candidate
		// and delivery falls through to the bound channel, as it did before this
		// tier understood any platform but Slack.
		if (!(await connectionCanOpenDm(target.connectionId, target.platform, sql))) {
			continue;
		}
		return {
			connectionId: target.connectionId,
			platform: target.platform,
			platformUserId,
		};
	}
	return null;
}

/**
 * The org's URL slug, for building a permalink to a notification.
 *
 * Shared by the trigger fan-out and the `notify` tool so both link into the
 * same place; `buildResourcePermalink` returns undefined without it.
 */
export async function getOrgSlug(
	organizationId: string,
	sql: DbClient = getDb(),
): Promise<string | null> {
	const rows = await sql<{ slug: string }>`
    SELECT slug FROM "organization" WHERE id = ${organizationId} LIMIT 1
  `;
	return rows[0]?.slug ?? null;
}

/**
 * Resolve the notification event a producer key already claimed, if any.
 *
 * Reads the partial unique index `idx_events_org_idempotency_key` directly, so
 * it is the same key the insert races on — no second notion of "already sent".
 * Exported for the `notify` tool, which must resolve a repeat BEFORE queueing
 * an ask's pending run — after the fact, the orphan run is already durable.
 */
export async function findNotificationByIdempotencyKey(
	organizationId: string,
	idempotencyKey: string,
	sql: DbClient = getDb(),
): Promise<number | null> {
	const rows = (await sql`
    SELECT id
    FROM events
    WHERE organization_id = ${organizationId}
      AND metadata ? '_lobu_idempotency_key'
      AND metadata->>'_lobu_idempotency_key' = ${idempotencyKey}
    LIMIT 1
  `) as unknown as Array<{ id: number }>;
	const id = rows[0]?.id;
	return id === undefined ? null : Number(id);
}

/**
 * Where one copy of a notification physically landed on a chat platform.
 *
 * Recorded so a later state change can EDIT that message in place
 * (`ChatInstanceManager.editMessage` addresses a message by
 * `(threadId, messageId)`) and so an agent's follow-up can reply into the same
 * thread. Both need the ids the post returned, and nothing else persists them —
 * `channel_messages` is keyed on the platform message id with no link back to
 * the notification, so it cannot answer "where did notification N go?".
 *
 * Durable rather than in-memory on purpose: the pod that edits or replies is
 * frequently not the pod that posted.
 */
/**
 * Delivery metadata read back from `events`. Readers validate only the
 * addressing triple because every consumer can address the message without a
 * channel key; preserve `channelKey` when the stored JSON includes it.
 */
type PersistedNotificationDeliveryRecord = DeliveryRecord & {
	messageId: string;
	threadId: string;
};

/**
 * Persist delivery lifecycle and addressing metadata on the owning event.
 * Like the routing stamp in `gateway/routes/internal/interactions.ts`, this
 * updates metadata only, never the event payload. Dispatch commits before
 * egress; provider IDs are added only after the post returns.
 *
 * Best-effort by default: losing the record costs a later in-place edit, not
 * the notification itself. `present_event` and durable delivery require
 * persistence because receipts drive in-place refresh and deduplicate retries.
 */
async function persistDeliveryMetadata(
	eventId: number,
	deliveries: DeliveryRecord[],
	card?: CardElement,
	options?: { db?: DbClient; required?: boolean },
): Promise<void> {
	const db = options?.db ?? getDb();
	try {
		const deliveryMetadata = {
			delivery: deliveries,
			...(card ? { card } : {}),
		};
		const updated = await db<{ id: number }>`
      UPDATE events
      SET metadata = coalesce(metadata, '{}'::jsonb)
        || ${db.json(deliveryMetadata)}::jsonb
      WHERE id = ${eventId}
      RETURNING id
    `;
		if (options?.required && updated.length === 0) {
			throw new Error(
				`Event ${eventId} vanished before delivery metadata persisted`,
			);
		}
	} catch (err) {
		if (options?.required) throw err;
		logger.warn(
			{ err, eventId },
			"[Notifications] Failed to record delivery targets",
		);
	}
}

type StoredEventPresentationResult =
	| {
			ok: true;
			messageId: string;
			threadId: string;
			fallbackText: string;
	  }
	| {
			ok: false;
			reason: "not_found" | "not_renderable" | "gateway_unavailable";
	  };

interface StoredEventPresentationParams {
	organizationId: string;
	eventId: number;
	connectionId: string;
	platform: string;
	channelId: string;
	channelKey: string;
	conversationId: string;
	threadId?: string;
	audience: ConversationAudience;
}

/**
 * Present an event summary and its canonical Lobu link in the invoking
 * conversation. Custom interactions live in the event's React view.
 * The worker supplies only an event id; destination and workspace come from
 * signed turn claims, and an event the conversation's audience may not read
 * answers like a missing one. The row-locked receipt deduplicates concurrent retries.
 */
export async function presentStoredEventToConversation(
	params: StoredEventPresentationParams,
): Promise<StoredEventPresentationResult> {
	return getDb().begin((sql) =>
		presentStoredEventToConversationLocked(params, sql),
	);
}

async function presentStoredEventToConversationLocked(
	params: StoredEventPresentationParams,
	sql: DbClient,
): Promise<StoredEventPresentationResult> {
	const [row] = await sql<{
		title: string | null;
		semantic_type: string;
		payload_text: string | null;
		metadata: unknown;
		superseded_by: number | null;
	}>`
    SELECT title, semantic_type, payload_text, metadata, superseded_by
    FROM events
    WHERE id = ${params.eventId}
      AND organization_id = ${params.organizationId}
    LIMIT 1
    FOR UPDATE
  `;
	if (
		!row ||
		row.superseded_by !== null ||
		!(await conversationMayReadEvent(sql, params, params.eventId))
	) {
		return { ok: false, reason: "not_found" };
	}

	const metadata = jsonRecord(row.metadata);
	const url = toAbsolutePermalink(buildResourcePermalink(
		await getOrganizationSlug(params.organizationId),
		{ kind: "event", eventId: params.eventId },
	));
	if (!url) return { ok: false, reason: "not_renderable" };
	const { card, fallbackText } = buildEventChatMessage({
		title: row.title ?? row.semantic_type,
		body: row.payload_text,
		url,
	});
	// The row lock serializes concurrent retries across replicas.
	const existingDelivery = deliveryRecords(metadata).find(
		(delivery) =>
			delivery.connectionId === params.connectionId &&
			delivery.channelKey === params.channelKey &&
			delivery.conversationId === params.conversationId,
	);
	if (existingDelivery) {
		return {
			ok: true,
			messageId: existingDelivery.messageId,
			threadId: existingDelivery.threadId,
			fallbackText,
		};
	}

	const manager = getChatInstanceManager();
	if (!manager) return { ok: false, reason: "gateway_unavailable" };
	const sent = await manager.postToConversation(params.connectionId, {
		platform: params.platform,
		channelKey: params.channelKey,
		channelId: params.channelId,
		threadId: params.threadId,
		content: { card, fallbackText },
		subscribe: true,
	});
	if (!sent.messageId) throw new Error("Delivery did not return an addressable message id");
	await persistDeliveryMetadata(
		params.eventId,
		[
			...storedDeliveryRecords(metadata),
			{
				connectionId: params.connectionId,
				channelKey: params.channelKey,
				conversationId: params.conversationId,
				messageId: sent.messageId,
				threadId: sent.threadId,
				audience: params.audience,
			},
		],
		card,
		{ db: sql, required: true },
	);
	return {
		ok: true,
		messageId: sent.messageId,
		threadId: sent.threadId,
		fallbackText,
	};
}

function jsonRecord(value: unknown): Record<string, unknown> {
	if (value && typeof value === "object" && !Array.isArray(value)) {
		return value as Record<string, unknown>;
	}
	return {};
}

function deliveryRecords(
	metadata: Record<string, unknown>,
): PersistedNotificationDeliveryRecord[] {
	return (Array.isArray(metadata.delivery) ? metadata.delivery : []).flatMap(
		(entry) => {
			const row = jsonRecord(entry);
			const connectionId = row.connectionId;
			const channelKey = row.channelKey;
			const conversationId = row.conversationId;
			const messageId = row.messageId;
			const threadId = row.threadId;
			return typeof connectionId === "string" &&
				typeof messageId === "string" &&
				messageId !== "" &&
				typeof threadId === "string"
				? [{
						...(row as unknown as DeliveryRecord),
						connectionId,
						...(typeof channelKey === "string" ? { channelKey } : {}),
						...(typeof conversationId === "string" ? { conversationId } : {}),
						messageId,
						threadId,
					}]
				: [];
		},
	);
}

type StoredApprovalNotification = {
	run_id: number;
	title: string;
	metadata: unknown;
	approval_status: string;
	resolved_at: string | Date | null;
	decision_metadata: unknown;
};

/**
 * Edit every persisted chat copy of a resolved approval. This runs after the
 * shared durable manage_operations transition, so a decision made in Slack,
 * the web app, or MCP settles the same original card on every platform.
 */
export async function refreshApprovalNotificationCards(
	organizationId: string,
	runIds: number[],
	options?: { required?: boolean },
): Promise<void> {
	const ids = [
		...new Set(runIds.filter((id) => Number.isSafeInteger(id) && id > 0)),
	];
	if (ids.length === 0) return;
	const manager = getChatInstanceManager();
	if (!manager) {
		if (options?.required) throw new Error("Notification chat gateway is unavailable");
		return;
	}
	const rows = await getDb()<StoredApprovalNotification>`
		SELECT
			r.id AS run_id,
			n.title,
			n.metadata,
			r.approval_status,
			COALESCE(
				decision.metadata->>'reviewed_at',
				decision.occurred_at::text,
				r.completed_at::text
			) AS resolved_at,
			decision.metadata AS decision_metadata
		FROM runs r
		JOIN events proposal
		  ON proposal.organization_id = r.organization_id
		 AND proposal.run_id = r.id
		 AND proposal.interaction_type = 'approval'
		JOIN events n
		  ON n.organization_id = r.organization_id
		 AND COALESCE(n.metadata->>'notification_type', 'generic') = 'action_approval_needed'
		 AND n.metadata->>'resource_type' = 'event'
		 AND n.metadata->>'resource_id' = proposal.id::text
		LEFT JOIN LATERAL (
			SELECT d.occurred_at, d.metadata
			FROM current_event_records d
			WHERE d.organization_id = r.organization_id
			  AND d.run_id = r.id
			  AND d.interaction_type = 'approval'
			ORDER BY d.occurred_at DESC, d.id DESC
			LIMIT 1
		) decision ON true
		WHERE r.organization_id = ${organizationId}
		  AND r.id = ANY(${pgBigintArray(ids)}::bigint[])
		  AND r.approval_status IN ('approved', 'rejected', 'expired', 'withdrawn')
	`;

	const edits: Promise<void>[] = [];
	for (const row of rows) {
		const metadata = jsonRecord(row.metadata);
		if (!isCard(metadata.card)) continue;
		const decisionMetadata = jsonRecord(row.decision_metadata);
		const expiredDetail =
			typeof decisionMetadata.expiry_reason === "string"
				? decisionMetadata.expiry_reason
				: typeof decisionMetadata.reason === "string"
					? decisionMetadata.reason
					: null;
		// A withdrawn request settles like a lapsed one: nobody decided it.
		const undecided = row.approval_status === "expired" || row.approval_status === "withdrawn";
		const resolution: ActionResolution = {
			status:
				row.approval_status === "approved"
					? "approved"
					: undecided
						? "expired"
						: "rejected",
			actorName:
				typeof decisionMetadata.reviewed_by_name === "string"
					? decisionMetadata.reviewed_by_name
					: null,
			resolvedAt: row.resolved_at,
			detail: undecided ? expiredDetail : null,
		};
		const settled = settleActionCard(metadata.card, resolution);
		const content: AdapterPostableMessage = {
			card: settled,
			fallbackText: `${row.title}\n${actionResolutionText(resolution)}`,
		};
		for (const delivery of deliveryRecords(metadata)) {
			edits.push(
				manager
					.editMessageContent(delivery.connectionId, {
						threadId: delivery.threadId,
						messageId: delivery.messageId,
						content,
					})
					.catch((err: unknown) => {
						if (options?.required) throw err;
						logger.warn(
							{
								err,
								runId: row.run_id,
								connectionId: delivery.connectionId,
							},
							"[Notifications] Failed to settle approval card",
						);
					}),
			);
		}
	}
	await Promise.all(edits);
}

/** Best-effort post-commit refresh used by every approval terminalizer. */
export function queueApprovalNotificationCardRefresh(
	organizationId: string,
	runIds: number[],
): void {
	void refreshApprovalNotificationCards(organizationId, runIds).catch((err) =>
		logger.warn(
			{ err, organizationId, runIds },
			"[Notifications] Failed to settle approval cards",
		),
	);
}

/** The same refresh for approvals that expired because their connection was removed. */
export function queueExpiredApprovalCardRefresh(expired: ExpiredConnectionApprovals[]): void {
	for (const { organizationId, runIds } of expired) {
		queueApprovalNotificationCardRefresh(organizationId, runIds);
	}
}

export interface InteractiveEventCardRefreshTaskPayload {
	organizationId: string;
	replacementEventId: number;
}

/**
 * Refresh every persisted copy of an interactive event at the newest live
 * successor in its chain.
 *
 * Tasks commit atomically with successor events. The advisory lock serializes
 * old/new tasks across pods, and each task resolves the live head only after it
 * acquires that lock. An older delayed task can therefore repeat the newest
 * edit, but cannot move a card back to stale controls. A conversation that may
 * not read the live head keeps the version it was shown. Gateway, edit, and
 * metadata failures throw so the shared runs queue retries them.
 */
export async function refreshInteractiveEventCardTask(
	payload: InteractiveEventCardRefreshTaskPayload,
): Promise<void> {
	if (
		typeof payload.organizationId !== "string" ||
		payload.organizationId === "" ||
		!Number.isSafeInteger(payload.replacementEventId) ||
		payload.replacementEventId <= 0
	) {
		throw new Error("Invalid interactive event card refresh task payload");
	}
	const manager = getChatInstanceManager();
	if (!manager) throw new Error("Chat gateway is unavailable");
	await getDb().begin(async (sql) => {
		const [root] = await sql<{ id: number }>`
      WITH RECURSIVE ancestry AS (
        SELECT id, supersedes_event_id
        FROM events
        WHERE id = ${payload.replacementEventId}
          AND organization_id = ${payload.organizationId}
        UNION ALL
        SELECT parent.id, parent.supersedes_event_id
        FROM events parent
        JOIN ancestry child ON child.supersedes_event_id = parent.id
        WHERE parent.organization_id = ${payload.organizationId}
      )
      SELECT id FROM ancestry
      WHERE supersedes_event_id IS NULL
      LIMIT 1
    `;
		if (!root) return;
		await sql`
      SELECT pg_advisory_xact_lock(
        hashtextextended(${`interactive-event-card:${payload.organizationId}:${root.id}`}, 0)
      )
    `;
		const chain = await sql<{
			id: number;
			title: string | null;
			semantic_type: string;
			payload_text: string | null;
			metadata: unknown;
			supersedes_event_id: number | null;
		}>`
      WITH RECURSIVE event_chain AS (
        SELECT id, supersedes_event_id, title,
               semantic_type, payload_text, metadata, 0 AS depth
        FROM events
        WHERE id = ${root.id}
          AND organization_id = ${payload.organizationId}
        UNION ALL
        SELECT successor.id, successor.supersedes_event_id, successor.title,
               successor.semantic_type,
               successor.payload_text,
               successor.metadata, event_chain.depth + 1
        FROM events successor
        JOIN event_chain ON successor.supersedes_event_id = event_chain.id
        WHERE successor.organization_id = ${payload.organizationId}
      )
      SELECT id, supersedes_event_id, title,
             semantic_type, payload_text, metadata
      FROM event_chain
      ORDER BY depth
  `;
		const row = chain.at(-1);
		if (!row) return;
		const deliveries = [
			...new Map(
				chain.flatMap((event) =>
					deliveryRecords(jsonRecord(event.metadata)).map((delivery) => [
						`${delivery.connectionId}\u0000${delivery.threadId}\u0000${delivery.messageId}`,
						delivery,
					] as const),
				),
			).values(),
		];
		if (deliveries.length === 0) return;
		const url = toAbsolutePermalink(buildResourcePermalink(
			await getOrganizationSlug(payload.organizationId),
			{ kind: "event", eventId: row.id },
		));
		if (!url) throw new Error("Event " + row.id + " has no review URL");
		const content = buildEventChatMessage({
			title: row.title ?? row.semantic_type,
			body: row.payload_text,
			url,
		});
		// Receipts older than recorded audiences have none and keep updating.
		const readable: PersistedNotificationDeliveryRecord[] = [];
		for (const delivery of deliveries) {
			if (!delivery.audience || await conversationMayReadEvent(sql, {
				organizationId: payload.organizationId,
				connectionId: delivery.connectionId,
				platform: delivery.channelKey?.split(":")[0],
				channelId: delivery.channelKey,
				audience: delivery.audience,
			}, row.id)) readable.push(delivery);
		}
		await Promise.all(
			readable.map((delivery) =>
				manager.editMessageContent(delivery.connectionId, {
					threadId: delivery.threadId,
					messageId: delivery.messageId,
					content,
				}),
			),
		);
		// Keep the receipt on the current event so later refreshes reuse the
		// same provider messages rather than posting another copy.
		await persistDeliveryMetadata(row.id, deliveries, content.card, {
			db: sql,
			required: true,
		});
	});
}

async function buildNotificationMessage(
	params: Omit<CreateNotificationParams, "userId">,
	eventId: number,
) {
	if (!params.semanticType) return null;
	const nativeDestination = params.decisionRunId ||
		(params.type !== "generic" && params.type !== "agent_message");
	const url = nativeDestination
		? toAbsolutePermalink(params.resourceUrl)
		: toAbsolutePermalink(buildResourcePermalink(
			await getOrganizationSlug(params.organizationId),
			{ kind: "event", eventId },
		));
	const data = params.payloadData ?? {};
	const details = params.decisionRunId && params.semanticType === CONNECTOR_OPERATION_APPROVAL_KIND
		? [
			"Operation: " + String(data.operation ?? ""),
			data.connection ? "Connection: " + String(data.connection) : null,
			"Input:\n" + JSON.stringify(data.input ?? {}, null, 2),
		].filter(Boolean).join("\n")
		: undefined;
	return buildEventChatMessage({
		title: params.title,
		body: params.body,
		url,
		linkLabel: nativeDestination ? "Review in Lobu" : "Open event",
		decisionRunId: params.decisionRunId,
		details,
	});
}

type NotificationDeliveryContext = Pick<
	CreateNotificationParams,
	| "connectionId"
	| "channelId"
	| "teamId"
	| "ownerUserId"
	| "decisionRunId"
	| "actionOrigin"
	| "automationId"
>;

interface NotificationDeliveryRequest {
	context: NotificationDeliveryContext;
	strictAutomationTarget: boolean;
	targets: BotDeliveryTarget[];
	ownerDm: {
		connectionId: string;
		platform: string;
		platformUserId: string;
	} | null;
}

export interface NotificationDeliveryTaskPayload {
	organizationId: string;
	eventId: number;
}

async function ownerIsMember(
	organizationId: string,
	userId: string,
	sql: DbClient,
): Promise<boolean> {
	const [member] = await sql`
		SELECT 1 FROM member
		WHERE "organizationId" = ${organizationId} AND "userId" = ${userId}
		LIMIT 1
	`;
	return Boolean(member);
}

async function snapshotNotificationDelivery(
	params: Omit<CreateNotificationParams, "userId">,
	sql: DbClient,
): Promise<NotificationDeliveryRequest> {
	const context: NotificationDeliveryContext = {
		connectionId: params.connectionId,
		channelId: params.channelId,
		teamId: params.teamId,
		ownerUserId: params.ownerUserId,
		decisionRunId: params.decisionRunId,
		actionOrigin: params.actionOrigin,
		automationId: params.automationId,
	};
	const plan = await resolveNotificationDeliveryPlan(params, sql);
	const ownerDm =
		params.ownerUserId &&
		!plan.strictAutomationTarget &&
		(await ownerIsMember(params.organizationId, params.ownerUserId, sql))
			? await resolveOwnerDmTarget(
					params.organizationId,
					params.ownerUserId,
					params.connectionId,
					sql,
				)
			: null;
	return { context, ...plan, ownerDm };
}

function sameDeliveryTarget(a: BotDeliveryTarget, b: BotDeliveryTarget): boolean {
	return (
		a.connectionId === b.connectionId &&
		a.channelKey === b.channelKey &&
		a.teamId === b.teamId
	);
}

/** Commit dispatch evidence before egress, using the same event row as the send lock. */
async function startDeliveryAttempt(
	input: NotificationDeliveryTaskPayload,
	target: BotDeliveryTarget,
	context?: DeliveryTaskContext,
): Promise<number | undefined> {
	return getDb().begin(async (tx) => {
		const [row] = await tx<{ metadata: Record<string, unknown>; superseded_by: number | null }>`
			SELECT metadata, superseded_by FROM events
			WHERE id = ${input.eventId} AND organization_id = ${input.organizationId}
			FOR UPDATE
		`;
		if (!row) throw new Error("Notification event disappeared");
		if (row.superseded_by !== null) return;
		const records = storedDeliveryRecords(row.metadata);
		let record = records.find((entry) => entry.connectionId === target.connectionId && entry.channelKey === target.channelKey);
		if (!record) {
			record = { connectionId: target.connectionId, channelKey: target.channelKey, platform: target.platform };
			records.push(record);
		}
		if (record.messageId) return;
		if (context && record.taskRunId != null &&
			(context.taskRunId < record.taskRunId || (context.taskRunId === record.taskRunId &&
				context.attempt < (record.taskAttempt ?? 0)))) return;
		const latest = record.attempts?.at(-1);
		if (latest?.error?.retryable === false) return;
		// Concurrent replays share a dispatched attempt. A queue retry after a crash
		// has a different claim attempt and retains the interrupted attempt as evidence.
		if (!latest || latest.status === "failed" || (latest.status === "dispatched" && context &&
			(record.taskRunId !== context.taskRunId || record.taskAttempt !== context.attempt))) {
			(record.attempts ??= []).push(deliveryAttempt(input.eventId, target, (latest?.attempt ?? 0) + 1, "queued"));
		}
		const attempt = record.attempts!.at(-1)!;
		if (attempt.status !== "dispatched") {
			attempt.status = "dispatched";
			attempt.observed_at = new Date().toISOString();
		}
		if (context) {
			record.taskRunId = context.taskRunId;
			record.taskAttempt = context.attempt;
		}
		await persistDeliveryMetadata(input.eventId, records, undefined, { db: tx, required: true });
		return attempt.attempt;
	});
}

/**
 * The inbox and this task commit together. A queue retry rehydrates the saved
 * notification and posts only destinations without durable receipts. Selected
 * destinations are frozen at creation and revalidated, so a later binding cannot
 * turn a delayed private notification into new channel traffic.
 *
 * Providers do not accept a common idempotency key: acceptance followed by a
 * lost receipt can still duplicate an external message. Never claim exactly-once.
 */
export async function deliverNotificationTask(
	input: NotificationDeliveryTaskPayload,
	context?: DeliveryTaskContext,
): Promise<void> {
	const sql = getDb();
	const [saved] = await sql<{ metadata: Record<string, unknown> }>`
		SELECT metadata FROM events
		WHERE id = ${input.eventId} AND organization_id = ${input.organizationId}
	`;
	if (!saved) {
		throw new Error("Notification event is unavailable in this organization");
	}
	const request = saved.metadata.delivery_request as
		| NotificationDeliveryRequest
		| undefined;
	if (!request || !Array.isArray(request.targets)) {
		throw new Error("Notification delivery request is missing");
	}
	// Transactional producers cannot invalidate before their domain write commits.
	emit(input.organizationId, { keys: ["notifications", "notifications-unread-count"] });
	if (request.strictAutomationTarget && request.targets.length === 0) {
		throw new Error("Automation notification target is unavailable");
	}
	const destinations = request.ownerDm
		? [
				{
					connectionId: request.ownerDm.connectionId,
					channelKey: "dm",
					platform: request.ownerDm.platform,
					teamId: null,
				},
			]
		: request.targets;
	const failures: unknown[] = [];
	const addFailure = (error: unknown, code = deliveryError(error).code) => {
		failures.push(new Error(
			`${code}: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		));
	};
	let hasDelivery = false;
	let approvalRunIdToRefresh = request.context.decisionRunId ?? null;
	for (const target of destinations) {
		try {
			const startedAttempt = await startDeliveryAttempt(input, target, context);
			// Reuse the event-row receipt boundary used by presentStoredEventToConversation.
			// Each destination commits separately; a failure must not roll back a prior
			// successful post's receipt and cause it to be sent again on retry.
			await sql.begin(async (tx) => {
				const [row] = await tx<{
					title: string;
					payload_text: string | null;
					payload_data: Record<string, unknown>;
					metadata: Record<string, unknown>;
					semantic_type: string;
					entity_ids: unknown;
					superseded_by: number | null;
				}>`
					SELECT
						title, payload_text, payload_data, metadata, semantic_type,
						entity_ids, superseded_by
					FROM events
					WHERE id = ${input.eventId} AND organization_id = ${input.organizationId}
					FOR UPDATE
				`;
				if (!row) throw new Error("Notification event disappeared");
				if (row.superseded_by !== null) return;
				const receipts = deliveryRecords(row.metadata);
				const records = storedDeliveryRecords(row.metadata);
				const record = records.find((entry) => entry.connectionId === target.connectionId && entry.channelKey === target.channelKey);
				const attempt = record?.attempts?.at(-1);
				if (attempt?.error?.retryable === false) return;
				let card: CardElement | undefined;
				try {
					const context = request.context;
					// A delayed approval or browser handoff may already have been resolved.
					// The event resource is also checked for approval families with no buttons.
					const resourceId =
						row.metadata.resource_type === "event" &&
						typeof row.metadata.resource_id === "string" &&
						/^\d+$/.test(row.metadata.resource_id)
							? Number(row.metadata.resource_id)
							: null;
					const [resource] =
						resourceId != null && Number.isSafeInteger(resourceId)
							? await tx<{
									run_id: number | null;
									interaction_type: string | null;
									interaction_status: string | null;
									superseded_by: number | null;
								}>`
									SELECT run_id, interaction_type, interaction_status, superseded_by
									FROM events
									WHERE id = ${resourceId}
									  AND organization_id = ${input.organizationId}
								`
							: [];
					const decisionRunId = context.decisionRunId ??
						(resource?.interaction_type === "approval" ? resource.run_id : null);
					approvalRunIdToRefresh ??= decisionRunId;
					if (
						receipts.some(
							(receipt) =>
								receipt.connectionId === target.connectionId &&
								receipt.channelKey === target.channelKey,
						)
					) {
						hasDelivery = true;
						return;
					}
					if (attempt && startedAttempt !== attempt.attempt) {
						throw new NotificationDeliveryError("attempt_superseded", "Delivery attempt was superseded");
					}
					if (attempt?.status === "failed") {
						failures.push(new Error(attempt.error?.code ?? "delivery_unknown"));
						return;
					}
					if (
						resource?.interaction_type &&
						(resource.superseded_by !== null ||
							resource.interaction_status !== "pending")
					) {
						throw new NotificationDeliveryError("notification_inactive", "Notification is no longer actionable", false);
					}
					const browserRunId = typeof row.metadata.browser_handoff_run_id === "number"
						? row.metadata.browser_handoff_run_id : null;
					if (decisionRunId != null || browserRunId != null) {
						const runIds = [decisionRunId, browserRunId].filter(
							(id): id is number => id != null,
						);
						// Match the inbox and page-activation endpoint's ready contract.
						// A browser handoff and an approval can reference different runs.
						const states = await tx<{
							id: number;
							approval_status: string;
							browser_ready: boolean;
						}>`
							SELECT id, approval_status, COALESCE(
								run_type = 'action' AND status = 'pending'
								AND approval_status IN ('auto', 'approved')
								AND activation_kind = 'page_visit'
								AND run_metadata->>'page_activation_identity' = 'exact'
								AND activated_at IS NULL
								AND expires_at > current_timestamp,
								false
							) AS browser_ready
							FROM runs
							WHERE organization_id = ${input.organizationId}
							  AND id = ANY(${pgBigintArray(runIds)}::bigint[])
						`;
						const decision = states.find((state) => Number(state.id) === decisionRunId);
						const browser = states.find((state) => Number(state.id) === browserRunId);
						if ((decisionRunId != null && !decision) || (browserRunId != null && !browser)) {
							throw new NotificationDeliveryError("decision_unavailable", "Notification decision run is unavailable");
						}
						if (
							(decisionRunId != null && decision?.approval_status !== "pending") ||
							(browserRunId != null && !browser?.browser_ready)
						) {
							throw new NotificationDeliveryError("notification_inactive", "Notification is no longer actionable", false);
						}
					}

					// A queued snapshot frozen without a named target revalidates to
					// no channel, so it is refused rather than posted.
					const current = await resolveNotificationDeliveryPlan({
						...context,
						organizationId: input.organizationId,
					}, tx);
					if (request.strictAutomationTarget && !current.strictAutomationTarget) {
						throw new NotificationDeliveryError("binding_changed", "Automation notification target changed");
					}
					if (request.ownerDm) {
						if (
							!context.ownerUserId ||
							!(await ownerIsMember(input.organizationId, context.ownerUserId, tx))
						) {
							throw new NotificationDeliveryError("owner_unavailable", "Notification owner is no longer a workspace member");
						}
						const dm = await resolveOwnerDmTarget(
							input.organizationId,
							context.ownerUserId,
							context.connectionId,
							tx,
						);
						if (
							!dm ||
							dm.connectionId !== request.ownerDm.connectionId ||
							dm.platform !== request.ownerDm.platform ||
							dm.platformUserId !== request.ownerDm.platformUserId
						) {
							throw new NotificationDeliveryError("binding_changed", "Notification owner destination changed");
						}
					} else if (
						!current.targets.some((currentTarget) =>
							sameDeliveryTarget(target, currentTarget),
						)
					) {
						throw new NotificationDeliveryError("binding_unavailable", "Notification destination is no longer authorized");
					}
					// The binding identifies the channel, not who may read the content.
					// Recheck at dispatch, including retries after a permission change.
					if (context.automationId != null &&
						(row.metadata.notification_type === "generic" || row.metadata.notification_type === "agent_message") &&
						!(await conversationMayReadEvent(tx, {
							organizationId: input.organizationId, connectionId: target.connectionId,
							platform: target.platform, channelId: request.ownerDm ? undefined : target.channelKey,
							audience: {
								userId: request.ownerDm ? context.ownerUserId ?? null : null,
								agentId: null, automationId: context.automationId, teamId: target.teamId,
							},
						}, input.eventId))) {
						throw new NotificationDeliveryError("audience_denied", "Destination cannot read this Automation notification", false);
					}
					const manager = getChatInstanceManager();
					if (!manager) throw new NotificationDeliveryError("gateway_unavailable", "Notification chat gateway is unavailable");
					const params: Omit<CreateNotificationParams, "userId"> = {
						...context,
						organizationId: input.organizationId,
						type: row.metadata.notification_type as CreateNotificationParams["type"],
						title: row.title,
						body: row.payload_text,
						semanticType:
							row.semantic_type === "notification" ? undefined : row.semantic_type,
						payloadData: row.payload_data,
						entityIds: parsePgNumberArray(row.entity_ids),
						resourceUrl:
							typeof row.metadata.resource_url === "string"
								? row.metadata.resource_url
								: null,
					};
					const storedCard = !params.semanticType && isCard(row.metadata.card)
						? row.metadata.card : null;
					const message = storedCard ? null : await buildNotificationMessage(params, input.eventId);
					const baseCard = storedCard ?? message?.card;
					card = baseCard
						? storedCard && receipts.length
							? baseCard
							: addActionOrigin(baseCard, context.actionOrigin)
						: undefined;
					const body = row.payload_text ? row.title + "\n\n" + row.payload_text : row.title;
					const link = toAbsolutePermalink(params.resourceUrl);
					const content = card
						? { card, ...(message ? { fallbackText: message.fallbackText } : {}) }
						: { markdown: link ? body + "\n\n" + link : body };
					const sent = request.ownerDm
						? await manager.postDirectMessage(
								target.connectionId,
								request.ownerDm.platformUserId,
								content,
							)
						: await manager.postMessageToChannel(
								target.connectionId,
								target.channelKey,
								content,
							);
					if (!sent.messageId) {
						throw new NotificationDeliveryError("provider_receipt_missing", "Delivery did not return an addressable message id");
					}
					if (!record || !attempt) throw new Error("Notification dispatch receipt disappeared");
					record.messageId = sent.messageId;
					record.threadId = sent.threadId;
					attempt.status = "provider_accepted";
					attempt.observed_at = new Date().toISOString();
					attempt.provider_message_id = sent.messageId;
					// Chat SDK synthesizes metadata.dateSent locally for sent messages;
					// it is not a provider timestamp or a delivered acknowledgement.
					hasDelivery = true;
				} catch (error) {
					if (!attempt || startedAttempt !== attempt.attempt) throw error;
					attempt.status = "failed";
					attempt.observed_at = new Date().toISOString();
					attempt.error = deliveryError(error);
					logger.warn({ eventId: input.eventId, connectionId: target.connectionId, ...attempt.error },
						"[Notifications] Delivery attempt failed");
					if (attempt.error.retryable) {
						addFailure(error, attempt.error.code);
					}
				}
				// Commit failures as well as success. A lost COMMIT leaves the durable
				// dispatched state ambiguous, never a false provider rejection.
				await persistDeliveryMetadata(input.eventId, records, card, { db: tx, required: true });
			});
		} catch (error) {
			addFailure(error);
		}
	}
	// Close the decision-during-post race: after receipt commit a concurrent
	// terminalizer can see it; if it committed earlier, this refresh sees the
	// terminal state. Refresh failure consumes this same task's retry budget.
	if (hasDelivery && approvalRunIdToRefresh != null) {
		await refreshApprovalNotificationCards(
			input.organizationId,
			[approvalRunIdToRefresh],
			{ required: true },
		);
	}
	if (failures.length) {
		throw new AggregateError(
			failures,
			"Notification delivery failed: " +
				failures
					.map((error) =>
						error instanceof Error ? error.message : String(error),
					)
					.join("; "),
		);
	}
}

/** A completed run's digest or reaction can repeat its input or a keyed
 * output. Use only the server's run links and pinned feed receipts. */
async function runNoticeAccess(params: CreateNotificationParams, sql: DbClient) {
	if (params.automationId == null || params.runId == null ||
		(params.type !== "generic" && params.type !== "agent_message")) return null;
	const run = await loadAutomationRunAccess(sql, params.organizationId,
		{ automationId: params.automationId, runId: params.runId });
	if (!run?.completed) return null;
	return inheritEventAccess(sql, params.organizationId, params.entityIds ?? [], undefined, undefined, run.sources);
}

/**
 * What a notice takes over from the card it is about, because it repeats the
 * card's content: the record links, so an agent blocked from a record cannot
 * read the notice either, and a connection that is not shared. The links are
 * for access only (see `approvalNoticeExclusionSql`).
 */
async function subjectNoticeAccess(
	params: Pick<CreateNotificationParams, "organizationId" | "resourceType" | "resourceId" | "browserRunId">,
	sql: DbClient,
): Promise<{ connectionId: number | null; entityIds: number[] }> {
	const [card] = params.resourceType === "event" && params.resourceId
		? await sql<{ connection_id: number | null; entity_ids: unknown }>`
			SELECT e.entity_ids,
				CASE WHEN c.visibility IS DISTINCT FROM 'org' THEN e.connection_id END AS connection_id
			FROM events e
			LEFT JOIN connections c ON c.id = e.connection_id
			WHERE e.id = ${params.resourceId}::bigint AND e.organization_id = ${params.organizationId}
		`
		: [];
	// A fallback draft notice has no subject event supplied by an agent. Its
	// URL still repeats private data: retain the run's connection and both the
	// stored operation card's links and the connection's current feed stamps.
	const [draft] = params.browserRunId != null
		? await sql<{ connection_id: number | null; entity_ids: unknown }>`
			SELECT r.connection_id, ARRAY(
				SELECT unnest(e.entity_ids) FROM events e
				WHERE e.organization_id = r.organization_id AND e.run_id = r.id AND e.semantic_type = 'operation'
				UNION ALL
				SELECT unnest(f.entity_ids) FROM feeds f
				WHERE f.organization_id = r.organization_id AND f.connection_id = r.connection_id AND f.deleted_at IS NULL
			) AS entity_ids
			FROM runs r
			WHERE r.id = ${params.browserRunId} AND r.organization_id = ${params.organizationId}
				AND r.run_type = 'action' AND r.activation_kind = 'page_visit'
		`
		: [];
	return {
		connectionId: card?.connection_id != null ? Number(card.connection_id)
			: draft?.connection_id != null ? Number(draft.connection_id) : null,
		entityIds: [...new Set([...parsePgNumberArray(card?.entity_ids), ...parsePgNumberArray(draft?.entity_ids)])],
	};
}

/**
 * Notifications are events + per-user targets.
 *
 * The `events` table stores the notification's content (searchable, addressable
 * from the knowledge view, readable org-wide unless its subject is not);
 * `notification_targets` scopes inbox / read-state to the addressed users. "Send to admins" inserts
 * ONE event + N targets; "mark read" updates a target row; "unread count"
 * counts target rows without `read_at`.
 *
 * The legacy public.notifications table was migrated into events and dropped;
 * that migration is now folded into the baseline schema.
 */
export async function createNotificationForUsers(
	userIds: string[],
	params: Omit<CreateNotificationParams, "userId">,
	/** Commit the inbox and delivery task with the caller's domain transition. */
	transaction?: DbClient,
): Promise<{ created: boolean; eventId: number | null }> {
	if (userIds.length === 0) return { created: false, eventId: null };
	const sql = transaction ?? getDb();

	const metadata: Record<string, unknown> = {
		notification_type: params.type,
		...(params.inboxSubmission ? { inbox_submission: params.inboxSubmission, inbox_fingerprint: params.inboxFingerprint } : {}),
		resource_type: params.resourceType ?? null,
		resource_id: params.resourceId ?? null,
		resource_url: params.resourceUrl ?? null,
		browser_url: params.browserUrl ?? null,
		browser_handoff_run_id: params.browserRunId ?? null,
		// Persisted, not just handed to the fan-out: the card IS the notification's
		// rendered form, and a connection that was offline at send time (or a
		// surface that renders it later) has no other way to recover it.
		...(params.card ? { card: params.card } : {}),
		...(params.idempotencyKey
			? { _lobu_idempotency_key: params.idempotencyKey }
			: {}),
		...(params.mcpActivity?.transportSessionId
			? { mcp_session_id: params.mcpActivity.transportSessionId }
			: {}),
		...(params.mcpActivity?.hostConversationId
			? { mcp_conversation_id: params.mcpActivity.hostConversationId }
			: {}),
		// A notification has no author. The user whose MCP call sent it owns it
		// within that activity (`mcpActivityFilterSql`). Reserved, so caller
		// metadata elsewhere can never claim it.
		...(params.mcpActivity?.userId
			? { _lobu_mcp_user_id: params.mcpActivity.userId }
			: {}),
	};

	// Idempotent repeat: hand back the durable event the first send landed, so a
	// retry still resolves to a usable id/url instead of an empty success.
	// Preflight read + unique-index catch below, exactly as save_content does —
	// `insertEvent` has no ON CONFLICT of its own.
	if (params.idempotencyKey) {
		const prior = await findNotificationByIdempotencyKey(
			params.organizationId,
			params.idempotencyKey,
			sql,
		);
		if (prior !== null) return { created: false, eventId: prior };
	}

	// Inbox acceptance fixes the recipients to receiver admins. Producer
	// attribution must not redirect their report to an Automation's chat target.
	metadata.delivery_request = await snapshotNotificationDelivery(
		params.inboxSubmission ? { ...params, automationId: null } : params,
		sql,
	);
	const access = await subjectNoticeAccess(params, sql);
	const runAccess = await runNoticeAccess(params, sql);
	if (runAccess) Object.assign(metadata, runAccess.metadata);

	let eventId: number;
	try {
		const persist = async (tx: DbClient) => {
			const originId = randomUUID();
			const eventMetadata = params.inboxSubmission
				? { ...metadata, _lobu_inbox_origin_id: originId }
				: metadata;
			const event = await insertEvent(
				{
					entityIds: [...new Set([...(runAccess?.entityIds ?? params.entityIds ?? []), ...access.entityIds])],
					connectionId: runAccess?.connectionId ?? access.connectionId,
					organizationId: params.organizationId,
					// Notifications are minted here, not synced from a source, so there
					// is no upstream identity to carry. A fresh uuid gives every
					// notification the stable identity the events contract expects
					// without pretending the producer key is a source id.
					originId,
					title: params.title,
					content: params.body ?? null,
					semanticType: params.semanticType ?? "notification",
					payloadType: params.semanticType ? "empty" : "text",
					payloadData: params.semanticType ? params.payloadData : undefined,
					metadata: eventMetadata,
					clientId: params.mcpActivity?.clientId ?? null,
					runId: params.runId ?? null,
					automationId: params.automationId ?? null,
					automationVersionId: params.automationVersionId ?? null,
				},
				{ sql: tx },
			);

			const request = metadata.delivery_request as NotificationDeliveryRequest;
			const targets = request.ownerDm
				? [{ connectionId: request.ownerDm.connectionId, channelKey: "dm", platform: request.ownerDm.platform }]
				: request.targets;
			await persistDeliveryMetadata(event.id, targets.map((target) => ({
				connectionId: target.connectionId,
				channelKey: target.channelKey,
				platform: target.platform,
				attempts: [deliveryAttempt(event.id, target, 1, "queued")],
			})), undefined, { db: tx, required: true });

			await tx`
      INSERT INTO notification_targets (event_id, user_id, browser_url, browser_run_id)
      SELECT ${event.id}, uid, ${params.browserUrl ?? null}, ${params.browserRunId ?? null}
      FROM unnest(${pgTextArray(userIds)}::text[]) AS u(uid)
      ON CONFLICT DO NOTHING
    `;
      await enqueueTasksInTransaction(tx, [{
        name: NOTIFICATION_DELIVERY_TASK,
        payload: { organizationId: params.organizationId, eventId: event.id },
        opts: {
          idempotencyKey: `${NOTIFICATION_DELIVERY_TASK}:${event.id}`,
          organizationId: params.organizationId,
          automationId: params.automationId ?? undefined,
          parentRunId: params.runId ?? undefined,
        },
      }]);
			await enqueuePush(tx, params.organizationId, event.id, userIds);
			return event.id;
		};
		eventId = transaction ? await transaction.savepoint(persist) : await sql.begin(persist);
	} catch (error) {
		// Two replicas may race past the preflight read. The unique index is the
		// lock; the loser resolves and returns the winner's durable event.
		if (
			params.idempotencyKey &&
			isUniqueViolation(error, "idx_events_org_idempotency_key")
		) {
			const winner = await findNotificationByIdempotencyKey(
				params.organizationId,
				params.idempotencyKey,
				sql,
			);
			if (winner === null) throw error;
			return { created: false, eventId: winner };
		}
		throw error;
	}

	return { created: true, eventId };
}

/** One live-state projection for the inbox and badge; reading is not resolving. */
function connectionAuthorizationSql(sql: DbClient, userId: string) {
	const isRequest = sql`e.metadata->>'notification_type' = 'connection_permission_request'`;
	return {
		isRequest,
		join: sql`LEFT JOIN LATERAL (
			SELECT c.created_by AS owner_user_id, c.display_name, c.deleted_at,
				(c.deleted_at IS NULL AND (
					c.status IN ('pending_auth', 'revoked') OR ap.status IN ('pending_auth', 'revoked', 'error')
				)) IS TRUE AS pending
			FROM connections c
			LEFT JOIN auth_profiles ap ON ap.id = c.auth_profile_id AND ap.organization_id = c.organization_id
			-- Probe the primary key only for requests. Keep exact text equality
			-- so alternative spellings such as '001' cannot match connection 1.
			WHERE c.id = CASE WHEN ${isRequest}
				AND pg_input_is_valid(e.metadata->>'resource_id', 'bigint')
				THEN (e.metadata->>'resource_id')::bigint END
				AND c.id::text = e.metadata->>'resource_id'
				AND c.organization_id = e.organization_id
		) auth_request ON (${isRequest})`,
		visible: sql`(${isRequest}) IS NOT TRUE OR auth_request.owner_user_id = ${userId}`,
		pending: sql`COALESCE(auth_request.pending, false)`,
	};
}

/**
 * Approval notifications point at proposal events; this resolves the run so
 * reads see its current approval state rather than an emitted snapshot.
 * `pending` mirrors the connection-visibility predicate every content read
 * applies (compileConnectionFkVisibility): the card is reviewable only when
 * its connection is live, org-visible, and (for private) owned by the reader.
 * A deleted or invisible connection means the card can never be opened, so
 * the approval is undecidable.
 */
function approvalDecisionSql(sql: DbClient, userId: string) {
	return {
		join: sql`LEFT JOIN events pe
      ON COALESCE(e.metadata->>'notification_type', 'generic') = 'action_approval_needed'
     AND e.metadata->>'resource_type' = 'event'
     -- Other notification kinds carry text ids (invitations). The guard must
     -- sit inside the CASE: as a sibling AND, the planner uses the cast as the
     -- index key for every outer row before the guard ever runs.
     AND pe.id = CASE WHEN e.metadata->>'resource_id' ~ '^[0-9]+$'
       AND pg_input_is_valid(e.metadata->>'resource_id', 'bigint')
       THEN (e.metadata->>'resource_id')::bigint END
     AND pe.organization_id = e.organization_id
     AND pe.interaction_type = 'approval'
    LEFT JOIN runs ar
      ON ar.organization_id = e.organization_id
     AND ar.id = pe.run_id
    LEFT JOIN connections pc
      ON pc.id = pe.connection_id
     AND pc.organization_id = e.organization_id
     AND pc.deleted_at IS NULL
     AND (
       pc.visibility = 'org'
       OR (${userId}::text IS NOT NULL AND pc.created_by = ${userId}::text)
     )`,
		isApproval: sql`ar.id IS NOT NULL`,
		pending: sql`(ar.approval_status = 'pending' AND (pe.connection_id IS NULL OR pc.id IS NOT NULL))`,
	};
}

/**
 * A browser draft that asks nothing more of its reader, unless the same notice
 * still asks for a decision. Either its box was filled, so the open tab holds
 * it, or it expired or was withdrawn before its page was ever opened. A draft
 * whose page was opened but could not be filled is not settled.
 */
function draftSettledSql(
	sql: DbClient,
	approval: ReturnType<typeof approvalDecisionSql>,
) {
	return sql`(${approval.pending} IS NOT TRUE AND EXISTS (
		SELECT 1 FROM runs draft
		WHERE draft.id = t.browser_run_id
			AND draft.organization_id = e.organization_id
			AND (draft.status = 'completed' OR (
				draft.activation_kind = 'page_visit'
				AND draft.activated_at IS NULL AND draft.claimed_by IS NULL
				AND (draft.status IN ('timeout', 'cancelled')
					OR (draft.status = 'pending' AND draft.expires_at <= current_timestamp))
			))
	))`;
}

/**
 * Unread, and still something the reader can act on. A connection
 * authorization request or an approval stops counting once it is resolved
 * (authorized, decided, expired, or unreachable), and a browser draft once it
 * is settled ({@link draftSettledSql}); each stays in history.
 */
function unreadSql(
	sql: DbClient,
	authorization: ReturnType<typeof connectionAuthorizationSql>,
	approval: ReturnType<typeof approvalDecisionSql>,
) {
	return sql`(t.read_at IS NULL
		AND ((${authorization.isRequest}) IS NOT TRUE OR ${authorization.pending})
		AND ((${approval.isApproval}) IS NOT TRUE OR ${approval.pending})
		AND NOT ${draftSettledSql(sql, approval)})`;
}

/**
 * Which inbox a read covers. Name the workspace whenever the read has one:
 * {@link reachableNotificationSql} explains the cost of leaving it out.
 */
interface InboxScope {
	/** The one workspace read, or null for an inbox that spans workspaces. */
	organizationId: string | null;
	/** The record read blocks of an agent reading its user's inbox. */
	restrictions?: EntityReadRestrictions;
}

/**
 * A notification its reader may still see: one from a workspace the reader is
 * a member of right now, or an invitation addressed to the reader, which
 * arrives before membership. So a reader removed from a workspace stops
 * seeing and counting its notices at once, wherever they are shown. An agent
 * reading its user's inbox passes its record read blocks (`restrictions`).
 * Queries alias the target `t` and its event `e`.
 */
function reachableNotificationSql(sql: DbClient, userId: string, { organizationId, restrictions = [] }: InboxScope) {
	const params: unknown[] = [];
	const readable = eventReadPolicySql(restrictions, "e", params);
	// Decision notices keep their separate approver audience.
	const principal = sqlLiteral(userId);
	// The access rules are sets built from the organization alone. A fixed one
	// lets Postgres build each set once per read; the row's own rebuilds them for
	// every notification, so only an inbox that spans workspaces uses it.
	const organization = organizationId === null ? "e.organization_id" : sqlLiteral(organizationId);
	const access = connectionFkVisibilitySql("e", organization, principal)
		+ resourceVisibilitySql("e", organization, principal, "NULL::text");
	return sql`${sql.unsafe(inlineSqlParams(readable, params))}
	AND ((e.automation_id IS NULL AND t.browser_run_id IS NULL) OR e.metadata->>'notification_type' NOT IN ('generic', 'agent_message')
		OR (TRUE ${sql.unsafe(access)})) AND (
		EXISTS (
			SELECT 1 FROM public."member" reader
			WHERE reader."organizationId" = e.organization_id
			  AND reader."userId" = ${userId}
		) OR (
			e.metadata->>'notification_type' = 'invitation_received'
			AND t.user_id = ${userId}
		)
	)`;
}

/**
 * What every unread notification read shares: the joins, the reader's
 * visibility (including {@link reachableNotificationSql}), "unread and still
 * actionable", and the per-row read state. Queries alias the target `t` and its
 * event `e`.
 */
export function unreadNotificationFilter(sql: DbClient, userId: string, scope: InboxScope) {
	const authorization = connectionAuthorizationSql(sql, userId);
	const approval = approvalDecisionSql(sql, userId);
	return {
		join: sql`${authorization.join} ${approval.join}`,
		visible: sql`(${authorization.visible}) AND ${reachableNotificationSql(sql, userId, scope)}`,
		unread: unreadSql(sql, authorization, approval),
		isRead: sql`(t.read_at IS NOT NULL OR ${draftSettledSql(sql, approval)})`,
	};
}

const UNOPENED_DRAFT_EXPIRED =
	"This draft expired before the page was opened. Recreate it to continue.";

export async function listNotifications(opts: {
	organizationId: string;
	userId: string;
	/** The record read blocks of the agent reading its user's inbox; none for the user. */
	restrictions?: EntityReadRestrictions;
	cursor?: number | null;
	limit?: number;
	unreadOnly?: boolean;
	clientIds?: string[];
	mcpActivityId?: string | null;
	/** Return unread notifications and actionable decisions beyond the recent window. */
	attentionOnly?: boolean;
}): Promise<{
	notifications: Record<string, unknown>[];
	nextCursor: number | null;
}> {
	const sql = getDb();
	const limit = Math.min(opts.limit ?? 20, 50);
	const cursor = opts.cursor ?? null;
	const unreadOnly = opts.unreadOnly ?? false;
	const clientIds = opts.clientIds?.length ? opts.clientIds : null;
	const mcpActivityId = opts.mcpActivityId?.trim() || null;
	const attentionOnly = opts.attentionOnly ?? false;
	const authorization = connectionAuthorizationSql(sql, opts.userId);
	const approval = approvalDecisionSql(sql, opts.userId);
	const unread = unreadSql(sql, authorization, approval);
	// The attention read reorders rows (see ORDER BY), which would make a keyset
	// cursor skip notifications. It is a single bounded read by contract; fail
	// loudly rather than paginate an order the cursor does not match.
	if (attentionOnly && cursor != null) {
		throw new Error("listNotifications: attentionOnly cannot be paginated");
	}

	// Use the same actionable states as the returned card, before LIMIT. Dead
	// drafts and unreachable approvals must not consume the attention budget.
	const pendingDecision = sql`COALESCE((
		t.browser_url IS NOT NULL
		AND browser_run.approval_status IN ('auto', 'approved')
		AND browser_run.activation_kind = 'page_visit'
		AND (
			browser_run.status = 'running'
			OR (browser_run.status = 'pending' AND browser_run.activated_at IS NOT NULL)
			OR (browser_run.status = 'pending' AND browser_run.activated_at IS NULL
				AND browser_run.run_metadata->>'page_activation_identity' = 'exact'
				AND browser_run.expires_at > current_timestamp)
		)
	) OR (
		${approval.pending}
	) OR (
		${authorization.isRequest} AND ${authorization.pending}
	), false)`;

	const rows = (await sql`
    SELECT
      e.id,
      e.organization_id,
      t.user_id,
      e.metadata AS delivery_metadata,
      e.run_id AS delivery_run_id,
      e.automation_id AS delivery_automation_id,
      COALESCE(e.metadata->>'notification_type', 'generic') AS type,
      CASE WHEN ${authorization.isRequest} THEN
        CASE WHEN ${authorization.pending} THEN 'Connection "' || COALESCE(auth_request.display_name, 'Account') || '" needs authorization'
          WHEN auth_request.deleted_at IS NOT NULL THEN 'Connection removed'
          ELSE 'Authorization completed' END
        ELSE e.title END AS title,
      CASE WHEN ${authorization.isRequest} THEN
        CASE WHEN ${authorization.pending} THEN 'Connect your account to finish setting up this connection.'
          WHEN auth_request.deleted_at IS NOT NULL THEN 'This connection was removed and no longer needs authorization.'
          ELSE 'This connection no longer needs authorization.' END
        ELSE e.payload_text END AS body,
      e.metadata->>'resource_type' AS resource_type,
      e.metadata->>'resource_id' AS resource_id,
      e.metadata->>'resource_url' AS resource_url,
      t.browser_url AS browser_url,
      CASE
        WHEN t.browser_url IS NULL THEN NULL
        -- No linked run: nothing to recreate from, so the message must not
        -- promise a retry the recreate endpoint would answer with 404.
        WHEN browser_run.id IS NULL THEN jsonb_build_object(
          'run_id', NULL,
          'state', 'expired',
          'expires_at', NULL,
          'error_message', 'This browser handoff is no longer linked to a draft. Open the page yourself, or ask for a fresh draft.'
        )
        -- Nobody opened the page in time. The stored reason is the sweep's own
        -- code for an unclaimed run, which tells the reader nothing.
        WHEN browser_run.status = 'timeout'
          AND browser_run.activation_kind = 'page_visit'
          AND browser_run.activated_at IS NULL THEN
          jsonb_build_object(
            'run_id', browser_run.id,
            'state', 'expired',
            'expires_at', browser_run.expires_at,
            -- Claimed without a device: its owner's own browser opened it.
            'error_message', CASE WHEN browser_run.claimed_by IS NULL THEN ${UNOPENED_DRAFT_EXPIRED}::text
              ELSE 'The browser draft could not be populated. Recreate it to try again.' END
          )
        WHEN browser_run.status IN ('failed', 'timeout', 'cancelled')
          OR browser_run.approval_status NOT IN ('auto', 'approved') THEN
          jsonb_build_object(
            'run_id', browser_run.id,
            'state', 'expired',
            'expires_at', browser_run.expires_at,
            'error_message', COALESCE(
              browser_run.error_message,
              'The browser draft could not be populated. Recreate it to try again.'
            )
          )
        WHEN browser_run.status = 'completed' THEN
          jsonb_build_object(
            'run_id', browser_run.id,
            'state', 'completed',
            'expires_at', browser_run.expires_at,
            'error_message', NULL
          )
        WHEN browser_run.status = 'running'
          OR (browser_run.status = 'pending' AND browser_run.activated_at IS NOT NULL) THEN
          jsonb_build_object(
            'run_id', browser_run.id,
            'state', 'preparing',
            'expires_at', browser_run.expires_at,
            'error_message', NULL
          )
        -- A target stored without exact query/fragment identity can never be
        -- activated again (worker-api/page-activation.ts rejects it), so the
        -- card must explain the lost target instead of promising a page visit.
        WHEN browser_run.activation_kind = 'page_visit'
          AND browser_run.run_metadata->>'page_activation_identity' IS DISTINCT FROM 'exact' THEN
          jsonb_build_object(
            'run_id', browser_run.id,
            'state', 'expired',
            'expires_at', browser_run.expires_at,
            'error_message', 'The original page target was lost. Create a new draft with its full URL.'
          )
        WHEN browser_run.status = 'pending'
          AND browser_run.approval_status IN ('auto', 'approved')
          AND browser_run.activation_kind = 'page_visit'
          AND browser_run.expires_at > current_timestamp THEN
          jsonb_build_object(
            'run_id', browser_run.id,
            'state', 'ready',
            'expires_at', browser_run.expires_at,
            'error_message', NULL
          )
        ELSE jsonb_build_object(
          'run_id', browser_run.id,
          'state', 'expired',
          'expires_at', browser_run.expires_at,
          'error_message', COALESCE(
            browser_run.error_message,
            ${UNOPENED_DRAFT_EXPIRED}
          )
        )
      END AS browser_handoff,
      -- A draft notice is about the app its draft is for, whoever sent it.
      COALESCE(e.connector_key, browser_run.connector_key) AS platform,
      e.connection_id,
      source_connection.display_name AS connection_name,
      e.feed_id,
      e.feed_key,
      fd.display_name AS feed_name,
      -- Approval notices are about the held run even when the notice itself
      -- was emitted outside that Automation's window. Preserve producer
      -- attribution for delivery while projecting the subject for navigation.
      COALESCE(e.automation_id, ar.automation_id) AS automation_id,
      COALESCE(${sql.unsafe(automationNameColumn('e'))}, approval_automation.name) AS automation_name,
      COALESCE(
        NULLIF(e.metadata->>'agent_id', ''),
        NULLIF(source_run.approved_input->>'agent_id', '')
      ) AS agent_id,
      agent.name AS agent_name,
      e.client_id,
      oauth_client.client_name,
      COALESCE(
        NULLIF(e.metadata->>'device_worker_id', ''),
        NULLIF(source_run.approved_input->>'device_worker_id', '')
      ) AS device_worker_id,
      device_worker.label AS device_label,
      device_worker.platform AS device_platform,
      CASE WHEN ${authorization.isRequest} THEN 'authorization' ELSE pe.interaction_type END AS interaction_type,
      CASE WHEN ${authorization.isRequest} THEN
        CASE WHEN ${authorization.pending} THEN 'pending' ELSE 'completed' END
        ELSE NULL END AS interaction_status,
      -- Whether the decision needs FIELDS or is a bare yes/no. Consumers pick
      -- the affordance from this, not from a list of known action keys.
      pe.interaction_input_schema AS interaction_input_schema,
      ar.id AS approval_run_id,
      -- A pending approval whose review card is unreachable — the proposal
      -- event's connection is soft-deleted (or gone), so the card is invisible
      -- to every content read (connection-visibility predicate) and
      -- approve/reject would be blind — resolves terminal ('expired'), never
      -- as an actionable pending approval.
      CASE
        WHEN ar.approval_status = 'pending'
         AND pe.connection_id IS NOT NULL
         AND pc.id IS NULL
        THEN 'expired'
        ELSE ar.approval_status
      END AS approval_status,
      ar.action_key AS approval_action_key,
      -- An ask's answer-by deadline (notifications.send expires_at). A
      -- page-activated draft's expires_at is its activation window and a
      -- decided run's may be a dispatch lease, so neither is shown.
      CASE
        WHEN ar.activation_kind IS NULL AND ar.approval_status IN ('pending', 'expired')
        THEN ar.expires_at
      END AS approval_expires_at,
      -- The asker's stated outcome at that deadline, shown beside it.
      CASE
        WHEN ar.activation_kind IS NULL AND ar.approval_status IN ('pending', 'expired')
         AND ar.expires_at IS NOT NULL
        THEN pe.metadata->>'on_expire'
      END AS approval_on_expire,
      (t.read_at IS NOT NULL OR ${draftSettledSql(sql, approval)}) AS is_read,
      t.delivered_at AS created_at
    FROM notification_targets t
    JOIN events e ON e.id = t.event_id
    ${authorization.join}
    LEFT JOIN feeds fd ON fd.id = e.feed_id
    LEFT JOIN automation_versions wv ON wv.id = e.automation_version_id
    ${sql.unsafe(automationNameJoin('e'))}
    LEFT JOIN connections source_connection
      ON source_connection.id = e.connection_id
     AND source_connection.organization_id = e.organization_id
    LEFT JOIN runs source_run
      ON source_run.id = e.run_id
     AND source_run.organization_id = e.organization_id
    LEFT JOIN runs browser_run
      ON browser_run.id = t.browser_run_id
     AND browser_run.organization_id = e.organization_id
    LEFT JOIN agents agent
      ON agent.id = COALESCE(
        NULLIF(e.metadata->>'agent_id', ''),
        NULLIF(source_run.approved_input->>'agent_id', '')
      )
     AND agent.organization_id = e.organization_id
    LEFT JOIN oauth_clients oauth_client ON oauth_client.id = e.client_id
    LEFT JOIN device_workers device_worker
      ON device_worker.id::text = COALESCE(
        NULLIF(e.metadata->>'device_worker_id', ''),
        NULLIF(source_run.approved_input->>'device_worker_id', '')
      )
     AND device_worker.organization_id = e.organization_id
    ${approval.join}
    LEFT JOIN automations approval_automation
      ON approval_automation.id = ar.automation_id
     AND approval_automation.organization_id = e.organization_id
    WHERE e.organization_id = ${opts.organizationId}
      AND t.user_id = ${opts.userId}
      AND (${authorization.visible})
      AND ${reachableNotificationSql(sql, opts.userId, opts)}
      AND (${cursor}::bigint IS NULL OR e.id < ${cursor})
      AND (${!unreadOnly} OR ${unread})
      ${
				attentionOnly
					? sql`AND (
        CASE WHEN ${authorization.isRequest} THEN ${authorization.pending}
          ELSE ${unread} OR ${pendingDecision} END
      )`
					: sql``
			}
			${clientIds
				? sql`AND e.client_id = ANY(${pgTextArray(clientIds)}::text[])`
				: sql``}
			${mcpActivityId
				? sql`AND COALESCE(
					e.metadata->>'mcp_conversation_id',
					e.metadata->>'mcp_session_id'
				) = ${mcpActivityId}`
				: sql``}
    -- Order strictly by e.id so the (e.id < cursor) keyset pagination is
    -- consistent. delivered_at would tie-break for concurrent inserts but
    -- doesn't match the cursor — using it as the primary key risked
    -- skipping notifications when delivered_at and e.id disagreed.
    -- Attention has no cursor and gives pending decisions the first slots.
    ${
			attentionOnly
				? sql`ORDER BY ${pendingDecision} DESC, e.id DESC`
				: sql`ORDER BY e.id DESC`
		}
    LIMIT ${limit + 1}
  `) as unknown as Array<{ id: number } & Record<string, unknown>>;

	const hasMore = rows.length > limit;
	const notifications = (hasMore ? rows.slice(0, limit) : rows).map((row) => {
		const { delivery_metadata, delivery_run_id, delivery_automation_id, ...notification } = row;
		const delivery = projectDelivery(Number(row.id), delivery_automation_id == null ? null : Number(delivery_automation_id),
			delivery_run_id == null ? null : Number(delivery_run_id), jsonRecord(delivery_metadata));
		return { ...notification, ...(delivery ? { delivery } : {}) };
	});
	// No cursor for the attention read: handing one back would advertise a next
	// page the guard above refuses to serve.
	const nextCursor =
		hasMore && !attentionOnly
			? (notifications[notifications.length - 1]?.id ?? null)
			: null;

	return { notifications, nextCursor };
}

export async function getUnreadCount(
	organizationId: string,
	userId: string,
): Promise<number> {
	const sql = getDb();
	const filter = unreadNotificationFilter(sql, userId, { organizationId });
	const rows = (await sql`
    SELECT COUNT(*)::int AS count
    FROM notification_targets t
    JOIN events e ON e.id = t.event_id
    ${filter.join}
    WHERE e.organization_id = ${organizationId}
      AND t.user_id = ${userId}
      AND ${filter.visible}
      AND ${filter.unread}
  `) as unknown as Array<{ count: number }>;
	return rows[0].count;
}

export async function markAsRead(
	organizationId: string,
	userId: string,
	notificationId: number,
): Promise<boolean> {
	const sql = getDb();
	const rows = (await sql`
    UPDATE notification_targets t
    SET read_at = now()
    FROM events e
    WHERE t.event_id = e.id
      AND e.id = ${notificationId}
      AND e.organization_id = ${organizationId}
      AND t.user_id = ${userId}
      AND t.read_at IS NULL
    RETURNING t.event_id
  `) as unknown as Array<{ event_id: number }>;
	return rows.length > 0;
}

export async function markAllAsRead(
	organizationId: string,
	userId: string,
): Promise<number> {
	const sql = getDb();
	const rows = (await sql`
    UPDATE notification_targets t
    SET read_at = now()
    FROM events e
    WHERE t.event_id = e.id
      AND e.organization_id = ${organizationId}
      AND t.user_id = ${userId}
      AND t.read_at IS NULL
    RETURNING t.event_id
  `) as unknown as Array<{ event_id: number }>;
	return rows.length;
}

/**
 * "Deleting" a notification is a per-user concern — the event stays in the
 * org-wide knowledge stream. We just drop the target row so it disappears
 * from this user's inbox. A browser draft the notice was still holding for them
 * is withdrawn with it, so a later visit to its page fills nothing.
 */
export async function deleteNotification(
	organizationId: string,
	userId: string,
	notificationId: number,
): Promise<boolean> {
	return getDb().begin(async (tx) => {
		const rows = (await tx`
    DELETE FROM notification_targets t
    USING events e
    WHERE t.event_id = e.id
      AND e.id = ${notificationId}
      AND e.organization_id = ${organizationId}
      AND t.user_id = ${userId}
    RETURNING t.browser_run_id
  `) as unknown as Array<{ browser_run_id: number | null }>;
		const browserRunId = rows[0]?.browser_run_id;
		if (browserRunId != null) {
			await withdrawUnopenedDraft(tx, organizationId, userId, Number(browserRunId));
		}
		return rows.length > 0;
	});
}
