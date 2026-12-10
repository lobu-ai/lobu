import { createLogger } from "@lobu/core";
import type { AutomationEventTrigger } from "@lobu/core/contracts/tools/manage-automations";
import {
	type DbClient,
	getDb,
	pgBigintArray,
	tsTime,
} from "../../db/client.js";
import {
	runtimeConnectionIdToSlug,
	runtimeConnectionPredicate,
} from "../../lobu/stores/connections-projection.js";
import { requireOrgId } from "../../lobu/stores/org-context.js";
import { chatPlatformLabel } from "../connections/platform-label.js";
import { getNextNumericId } from "../../tools/admin/helpers/db-helpers.js";
import {
	resolveChannelFeedId,
	softDeleteChannelFeed,
} from "./channel-feed.js";

import { isAdminOrOwnerRole } from "../../tools/access-control.js";
import { getWorkspaceRole } from "../../utils/organization-access.js";
import { authorizedChatLinkIds, canLinkChatOrganizations } from "./chat-link-authorization.js";

const logger = createLogger("automation-channel-subscriptions");
const CHAT_LINK_TAG = "system:chat-link";
const CHAT_LINK_PROMPT = "Respond helpfully to the incoming message.";
const CHANNEL_LABEL_TIMEOUT_MS = 2_000;

/**
 * Resolves a chat channel's human-readable label (`#general`) through the
 * connection's own chat adapter, with the connection's platform and the
 * workspace the channel lives in when the platform names one, or null when
 * the channel has no label. The gateway registers its ChatInstanceManager here
 * at boot. This module cannot import the manager: the platform registry the
 * manager loads already imports this module (Google Chat installs), and a
 * cycle through that registry can read it before it is initialized.
 */
type ChatChannelLabelResolver = (
	runtimeConnectionId: string,
	channelId: string,
) => Promise<{
	platform: string;
	channel: string;
	workspace: string | null;
} | null>;

/**
 * Where a chat link listens: the channel (`#general`) and the place it lives
 * in (`Acme Slack`, or `Discord` when the workspace has no name).
 */
export type ChatChannelLabel = { channel: string; source: string };

let channelLabelResolver: ChatChannelLabelResolver | null = null;

export function setChatChannelLabelResolver(
	resolver: ChatChannelLabelResolver | null,
): void {
	channelLabelResolver = resolver;
}

/**
 * Best-effort, bounded label for a new chat link's channel, with the
 * workspace and platform it belongs to: a user may link `#general` in two
 * Slack workspaces, and the Automation is often in another organization than
 * the connection, so its name is the only place that says which. No resolver
 * on this process, no adapter lookup, a DM, a provider error or a slow
 * provider all yield null, so the link is named after the channel id and
 * never fails because of its name. Call it BEFORE opening a transaction: it
 * makes provider calls, and a transaction held across them pins a pool
 * connection.
 */
export async function resolveChatChannelLabel(
	runtimeConnectionId: string,
	channelId: string,
): Promise<ChatChannelLabel | null> {
	const resolver = channelLabelResolver;
	if (!resolver) return null;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const timeout = new Promise<null>((resolve) => {
			timer = setTimeout(() => resolve(null), CHANNEL_LABEL_TIMEOUT_MS);
		});
		const found = await Promise.race([
			resolver(runtimeConnectionId, channelId),
			timeout,
		]);
		const channel = found?.channel.trim();
		if (!found || !channel) return null;
		const platformName = chatPlatformLabel(found.platform);
		// A workspace "named" after the platform (a connection left at its
		// default display name) says nothing the platform name does not.
		const workspace = found.workspace?.trim();
		const named =
			workspace &&
			![found.platform, platformName].some(
				(name) => name.toLowerCase() === workspace.toLowerCase(),
			);
		return {
			channel,
			source: named ? `${workspace} ${platformName}` : platformName,
		};
	} catch (err) {
		logger.debug(
			{ runtimeConnectionId, channelId, error: String(err) },
			"chat-link channel label lookup failed (using id)",
		);
		return null;
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/**
 * Routing projection of an active Automation event trigger. It carries no state
 * separate from the Automation itself.
 */
interface ChatAutomationSubscription {
	platform: string;
	channelId: string;
	agentId: string;
	teamId?: string;
	organizationId?: string;
	connectionId?: string;
	model?: string;
	createdAt: number;
}

interface ChatRoutingOptions {
	/** Reconcile a consumed claim inside its transaction against tagged links only. */
	sql?: DbClient;
	chatLinkOnly?: boolean;
	crossOrganization?: boolean;
	teamId?: string;
}

function rowToSubscription(
	row: Record<string, unknown>,
): ChatAutomationSubscription {
	return {
		platform: String(row.platform),
		channelId: String(row.channel_id),
		agentId: String(row.agent_id),
		teamId: typeof row.team_id === "string" ? row.team_id : undefined,
		organizationId:
			typeof row.organization_id === "string" ? row.organization_id : undefined,
		connectionId:
			row.connection_id != null ? String(row.connection_id) : undefined,
		model:
			typeof row.model === "string" && row.model.trim()
				? row.model.trim()
				: undefined,
		createdAt: tsTime(row.created_at),
	};
}

function nativeChannelId(platform: string, channelId: string): string {
	const prefix = `${platform}:`;
	return channelId.startsWith(prefix)
		? channelId.slice(prefix.length)
		: channelId;
}

function nativeChannelIdFromAny(channelId: string): string {
	const separator = channelId.indexOf(":");
	return separator >= 0 ? channelId.slice(separator + 1) : channelId;
}

function eventTrigger(args: {
	platform: string;
	connectionId: number;
	channelId: string;
	teamId?: string;
}): AutomationEventTrigger {
	return {
		kind: "event",
		source: "connector",
		connector_key: args.platform,
		connection_id: args.connectionId,
		event_types: ["message.created"],
		match: {
			channel_id: nativeChannelId(args.platform, args.channelId),
			...(args.teamId ? { team_id: args.teamId } : {}),
		},
		execution: "turn",
		active_run: "steer",
		output: "reply_to_source",
		skip_if_unchanged: false,
	};
}

async function resolveCreatedBy(
	sql: DbClient,
	organizationId: string,
	agentId: string,
	configuredBy?: string,
): Promise<string> {
	const rows = await sql<{ id: string }>`
		SELECT candidate.id
		FROM (
			SELECT u.id, 0 AS priority
			FROM "user" u
			WHERE u.id = ${configuredBy ?? null}
			  AND EXISTS (
				SELECT 1 FROM member m
				WHERE m."organizationId" = ${organizationId}
				  AND m."userId" = u.id
			  )
			UNION ALL
			SELECT u.id, 1 AS priority
			FROM agents a
			JOIN "user" u ON u.id = a.owner_user_id
			WHERE a.organization_id = ${organizationId}
			  AND a.id = ${agentId}
			  AND a.owner_user_id IS NOT NULL
			UNION ALL
			SELECT u.id, 2 AS priority
			FROM member m
			JOIN "user" u ON u.id = m."userId"
			WHERE m."organizationId" = ${organizationId}
			UNION ALL
			-- Member-less orgs (preview claim, headless deploy): attribute to the
			-- configuring user even when they are not yet a member row, so
			-- /lobu link does not hard-fail.
			SELECT u.id, 3 AS priority
			FROM "user" u
			WHERE u.id = ${configuredBy ?? null}
		) candidate
		ORDER BY candidate.priority, candidate.id
		LIMIT 1
	`;
	const userId = rows[0]?.id;
	if (!userId) {
		throw new Error(
			`Cannot create a chat Automation for organization ${organizationId}: no user available to attribute created_by.`,
		);
	}
	return userId;
}

/**
 * Outcome of linking a chat. A chat channel on one connection is linked in at
 * most one workspace: `movedFrom` names the workspaces (by slug) whose link was
 * retired by this one. `linked_elsewhere` means another workspace holds the
 * link and the caller does not administer it; `authority_revoked` means the
 * existing link's author no longer administers both workspaces.
 */
export type ChatLinkResult =
	| { linked: true; movedFrom: string[] }
	| { linked: false; reason: "authority_revoked" | "linked_elsewhere" };

/** True for the `message.created` chat trigger of one connection + native channel. */
function isChatTriggerFor(
	candidate: unknown,
	platform: string,
	connectionId: number,
	native: string,
): boolean {
	if (!candidate || typeof candidate !== "object") return false;
	const t = candidate as Record<string, unknown>;
	if (t.kind !== "event") return false;
	if (t.connector_key !== platform) return false;
	if (Number(t.connection_id) !== connectionId) return false;
	if (!Array.isArray(t.event_types) || !t.event_types.includes("message.created")) {
		return false;
	}
	const match =
		t.match && typeof t.match === "object"
			? (t.match as Record<string, unknown>)
			: null;
	return match?.channel_id === native;
}

/** Whether any Automation in `organizationId` still subscribes to the channel. */
async function hasChannelSubscription(
	sql: DbClient,
	organizationId: string,
	connectionId: string,
	channelId: string,
): Promise<boolean> {
	return (
		(
			await loadChatAutomationSubscriptions(sql, {
				automationOrganizationId: organizationId,
				connectionId,
				channelId,
				limit: 1,
			})
		).length > 0
	);
}

async function loadChatAutomationSubscriptions(
	sql: DbClient,
	filters: {
		automationOrganizationId?: string;
		includeAuthorizedChatLinks?: boolean;
		chatLinkOnly?: boolean;
		teamId?: string;
		agentId?: string;
		connectionId?: string;
		connectionOrganizationId?: string;
		/** A chat runtime connection id (slug, or a connector-transport row id). */
		runtimeConnectionId?: string;
		channelId?: string;
		limit?: number;
		oldestFirst?: boolean;
	},
): Promise<ChatAutomationSubscription[]> {
	const native = filters.channelId
		? nativeChannelIdFromAny(filters.channelId)
		: null;
	// An admitted Automation may also carry triggers for other workspaces on
	// this channel; return only the trigger row that matches this chat's team.
	const linkedOrgFilter = filters.includeAuthorizedChatLinks &&
		filters.connectionOrganizationId && filters.runtimeConnectionId && native
		? sql`OR (
			s.automation_id IN (${(await authorizedChatLinkIds(sql, {
				connectionOrganizationId: filters.connectionOrganizationId,
				connection: { runtimeId: filters.runtimeConnectionId },
				channelId: native,
				teamId: filters.teamId,
			})).automationIds})
			AND s.trigger_team_id IS NOT DISTINCT FROM ${filters.teamId || null}
		)`
		: sql``;
	const automationOrgFilter = filters.automationOrganizationId
		? sql`AND (s.organization_id = ${filters.automationOrganizationId} ${linkedOrgFilter})`
		: sql``;
	const agentFilter = filters.agentId
		? sql`AND s.agent_id = ${filters.agentId}`
		: sql``;
	const connectionIdFilter = filters.connectionId
		? sql`AND s.connection_id = ${filters.connectionId}::bigint`
		: sql``;
	const connectionOrgFilter = filters.connectionOrganizationId
		? sql`AND s.connection_organization_id = ${filters.connectionOrganizationId}`
		: sql``;
	const runtimeConnectionFilter = filters.runtimeConnectionId
		? sql`AND ${runtimeConnectionPredicate(sql, filters.runtimeConnectionId, {
				id: sql`s.connection_id`,
				slug: sql`s.connection_slug`,
				credentialMode: sql`s.credential_mode`,
			})}`
		: sql``;
	const channelFilter = filters.channelId
		? sql`AND (
			s.channel_id = ${filters.channelId}
			OR s.native_channel_id = ${native}
		)`
		: sql``;
	const limit = filters.limit ? sql`LIMIT ${filters.limit}` : sql``;
	// Prefer system:chat-link Automations over other message.created Automations
	// that share the same channel (digests, recorders). Slash/button routing and
	// resolveForConnection take LIMIT 1 — without the chat-link preference, a
	// background Automation with a newer updated_at steals the interaction.
	// Tie-break: newest update, then stable automation_id.
	const order = filters.oldestFirst
		? sql`
			CASE WHEN w.tags @> ARRAY[${CHAT_LINK_TAG}]::text[] THEN 0 ELSE 1 END ASC,
			s.created_at ASC,
			s.automation_id ASC
		`
		: sql`
			CASE WHEN w.tags @> ARRAY[${CHAT_LINK_TAG}]::text[] THEN 0 ELSE 1 END ASC,
			s.updated_at DESC,
			s.automation_id DESC
		`;
	const rows = await sql`
		SELECT s.*
		FROM automation_message_subscriptions s
		JOIN automations w ON w.id = s.automation_id
		WHERE true
		  ${filters.chatLinkOnly ? sql`AND w.tags @> ARRAY[${CHAT_LINK_TAG}]::text[]` : sql``}
		  ${automationOrgFilter}
		  ${agentFilter}
		  ${connectionIdFilter}
		  ${connectionOrgFilter}
		  ${runtimeConnectionFilter}
		  ${channelFilter}
		ORDER BY ${order}
		${limit}
	`;
	return rows.map(rowToSubscription);
}

/**
 * Chat/preview adapter over canonical Automations. Reads project from the
 * `automation_message_subscriptions` view and writes create/update/archive a
 * tagged Automation. Automations are the only source of truth — no dual-write
 * to a legacy bindings table.
 */
export class AutomationSubscriptionService {
	async resolveForConnection(
		connectionId: string,
		channelId: string,
		connectionOrganizationId: string,
		options: ChatRoutingOptions = {},
	): Promise<ChatAutomationSubscription | null> {
		const sql = options.sql ?? getDb();
		const rows = await loadChatAutomationSubscriptions(sql, {
			chatLinkOnly: options.chatLinkOnly,
			automationOrganizationId: options.crossOrganization ? undefined : connectionOrganizationId,
			includeAuthorizedChatLinks: !options.crossOrganization,
			teamId: options.teamId,
			connectionOrganizationId,
			runtimeConnectionId: connectionId,
			channelId,
			limit: 1,
		});
		return rows[0] ?? null;
	}

	/**
	 * True when any active message.created Automation covers this connection+channel
	 * before message filters such as mention_only. Foreign links still require
	 * their exact optional team identity. This keeps filtered messages from
	 * receiving an incorrect "link your agent" notice.
	 */
	async channelHasMessageSubscription(
		connectionId: string,
		channelId: string,
		connectionOrganizationId: string,
		options: ChatRoutingOptions = {},
	): Promise<boolean> {
		return (await this.resolveForConnection(
			connectionId, channelId, connectionOrganizationId, options,
		)) !== null;
	}

	async healSubscriptionTeam(
		connectionId: string,
		channelId: string,
		organizationId: string,
		realTeamId: string,
	): Promise<void> {
		if (!realTeamId.trim()) return;
		const sql = getDb();
		const slug = runtimeConnectionIdToSlug(connectionId);
		const native = nativeChannelId("slack", channelId);
		await sql`
			UPDATE automations w
			SET triggers = (
				SELECT jsonb_agg(
					CASE
						WHEN trigger->>'kind' = 'event'
						 AND trigger->>'connector_key' = c.connector_key
						 AND c.id = CASE
							WHEN jsonb_typeof(trigger->'connection_id') = 'number'
								THEN (trigger->>'connection_id')::bigint
							ELSE NULL
						 END
						 AND trigger->'match'->>'channel_id' = ${native}
						 AND COALESCE(trigger->'match'->>'team_id', '') = ''
							THEN jsonb_set(
								trigger,
								'{match,team_id}',
								to_jsonb(${realTeamId}::text),
								true
							)
						ELSE trigger
					END
					ORDER BY ordinal
				)
				FROM jsonb_array_elements(w.triggers)
					WITH ORDINALITY AS item(trigger, ordinal)
			),
			updated_at = current_timestamp
			FROM connections c
			WHERE w.organization_id = ${organizationId}
			  AND w.status = 'active'
			  AND w.tags @> ARRAY[${CHAT_LINK_TAG}]::text[]
			  AND c.slug = ${slug}
			  AND c.connector_key = 'slack'
			  AND c.deleted_at IS NULL
			  AND EXISTS (
				SELECT 1
				FROM jsonb_array_elements(COALESCE(w.triggers, '[]'::jsonb)) existing
				WHERE existing->>'kind' = 'event'
				  AND existing->>'connector_key' = c.connector_key
				  AND jsonb_typeof(existing->'connection_id') = 'number'
				  AND (existing->>'connection_id')::bigint = c.id
				  AND existing->'event_types' ? 'message.created'
				  AND existing->'match'->>'channel_id' = ${native}
				  AND COALESCE(existing->'match'->>'team_id', '') = ''
			  )
		`;
	}

	/**
	 * Materialize the chat-link Automation after a group message routes through the
	 * connection-owner fallback. Returns false when the active, org-scoped chat
	 * connection cannot be resolved. createChatAutomation serializes concurrent
	 * attempts for the same connection and channel.
	 */
	async materializeConnectionFallbackLink(
		connectionId: string,
		organizationId: string,
		agentId: string,
		platform: string,
		channelId: string,
		teamId: string | undefined,
	): Promise<boolean> {
		const sql = getDb();
		const slug = runtimeConnectionIdToSlug(connectionId);
		const rows = (await sql`
			SELECT id
			FROM connections
			WHERE slug = ${slug}
			  AND organization_id = ${organizationId}
			  AND connector_key = ${platform}
			  AND credential_mode IS NOT NULL
			  AND status = 'active'
			  AND deleted_at IS NULL
			LIMIT 1
		`) as Array<{ id: number | string }>;
		const numericId = rows[0] ? Number(rows[0].id) : NaN;
		if (!Number.isInteger(numericId) || numericId < 1) return false;
		const channelLabel = await resolveChatChannelLabel(connectionId, channelId);
		// create-only: never overwrite an explicit link that a concurrent
		// `/lobu link` may have committed — the check happens under the advisory
		// lock inside createChatAutomation, so it is race-safe across replicas.
		await this.createChatAutomation(agentId, platform, channelId, teamId, {
			organizationId,
			connectionId: numericId,
			createOnly: true,
			channelLabel,
		});
		return true;
	}

	async createChatAutomation(
		agentId: string,
		platform: string,
		channelId: string,
		teamId: string | undefined,
		options: {
			configuredBy?: string;
			/** Preserve the original author when renewing a foreign installation grant. */
			requireAuthorizedAuthor?: boolean;
			organizationId?: string;
			sql?: DbClient;
			connectionId: number;
			model?: string;
			/**
			 * Create-only: when a chat-link already covers this connection+channel,
			 * preserve it and return instead of relinking it to `agentId`. Used by
			 * the connection-owner fallback so it can never overwrite an explicit
			 * `/lobu link` that committed between the caller's check and this write
			 * — the decision is made under the advisory lock, so it holds across
			 * replicas. Explicit link/relink flows omit it and keep relinking.
			 */
			createOnly?: boolean;
			/**
			 * Human label for the channel (`#general` in `Acme Slack`), resolved
			 * by the caller with resolveChatChannelLabel before any transaction
			 * opens. Names a newly created link and its feed; a relink never
			 * renames either.
			 */
			channelLabel?: ChatChannelLabel | null;
		},
	): Promise<ChatLinkResult> {
		if (!Number.isInteger(options.connectionId) || options.connectionId < 1) {
			throw new Error("connectionId must be a positive integer");
		}
		const sql = options.sql ?? getDb();
		const organizationId = requireOrgId(
			options.organizationId,
			"AutomationSubscriptionService.createChatAutomation",
		);
		const model = options.model?.trim() || null;
		const trigger = eventTrigger({
			platform,
			connectionId: options.connectionId,
			channelId,
			teamId,
		});
		// A relink keeps whatever name the Automation has; the user may have changed it.
		const label = options.channelLabel ?? null;
		const name = label
			? `Messages in ${label.channel} (${label.source})`
			: `Messages in ${channelId}`;

		const native = nativeChannelId(platform, channelId);
		const write = async (tx: DbClient): Promise<ChatLinkResult> => {
			// Serialize concurrent create/relink/move for the same connection+channel
			// across every workspace: a chat is linked in at most one of them.
			await tx`
				SELECT pg_advisory_xact_lock(
					hashtext('automation_chat_link'),
					hashtext(${`${options.connectionId}:${native}`})
				)
			`;
			const connectionRows = await tx`
				SELECT organization_id
				FROM connections
				WHERE id = ${options.connectionId}
				  AND connector_key = ${platform}
				  AND deleted_at IS NULL
				LIMIT 1
			`;
			if (connectionRows.length === 0) {
				throw new Error(
					`Connection ${options.connectionId} is not an active ${platform} connection.`,
				);
			}

			const existing = await tx<{ automation_id: number; created_by: string }>`
				SELECT w.id AS automation_id, w.created_by
				FROM automations w
				CROSS JOIN LATERAL jsonb_array_elements(COALESCE(w.triggers, '[]'::jsonb)) trigger
				WHERE w.status = 'active'
				  AND w.organization_id = ${organizationId}
				  AND trigger->>'kind' = 'event'
				  AND trigger->>'connector_key' = ${platform}
				  AND jsonb_typeof(trigger->'connection_id') = 'number'
				  AND (trigger->>'connection_id')::bigint = ${options.connectionId}
				  AND trigger->'event_types' ? 'message.created'
				  AND trigger->'match'->>'channel_id' = ${native}
				  AND w.tags @> ARRAY[${CHAT_LINK_TAG}]::text[]
				ORDER BY w.updated_at DESC, w.id DESC
				LIMIT 1
				FOR UPDATE OF w
			`;
			// A chat-link already covers this connection+channel. Under create-only
			// (the connection-owner fallback), leave it untouched — this is where a
			// racing explicit `/lobu link` is preserved.
			if (existing[0] && options.createOnly) return { linked: true, movedFrom: [] };

			// The same chat linked in other workspaces. Linking here moves it, so
			// the caller must administer each of them.
			const foreign = await tx<{
				automation_id: number;
				organization_id: string;
				organization_slug: string;
				triggers: unknown;
			}>`
				SELECT w.id AS automation_id, w.organization_id,
					o.slug AS organization_slug, w.triggers
				FROM automations w
				JOIN organization o ON o.id = w.organization_id
				WHERE w.status = 'active'
				  AND w.organization_id <> ${organizationId}
				  AND w.tags @> ARRAY[${CHAT_LINK_TAG}]::text[]
				  AND EXISTS (
					SELECT 1
					FROM jsonb_array_elements(COALESCE(w.triggers, '[]'::jsonb)) trigger
					WHERE trigger->>'kind' = 'event'
					  AND trigger->>'connector_key' = ${platform}
					  AND jsonb_typeof(trigger->'connection_id') = 'number'
					  AND (trigger->>'connection_id')::bigint = ${options.connectionId}
					  AND trigger->'event_types' ? 'message.created'
					  AND trigger->'match'->>'channel_id' = ${native}
				  )
				ORDER BY w.id
				FOR UPDATE OF w
			`;
			if (foreign.length > 0) {
				if (options.createOnly) return { linked: true, movedFrom: [] };
				for (const orgId of new Set(foreign.map((row) => row.organization_id))) {
					if (
						!options.configuredBy ||
						!isAdminOrOwnerRole(await getWorkspaceRole(tx, orgId, options.configuredBy))
					) {
						return { linked: false, reason: "linked_elsewhere" };
					}
				}
			}

			// created_by is immutable audit attribution and the durable grant
			// principal. A different caller cannot silently replace that authority.
			if (existing[0] && options.requireAuthorizedAuthor && !(await canLinkChatOrganizations(
				tx, existing[0].created_by, organizationId, connectionRows[0].organization_id,
			))) return { linked: false, reason: "authority_revoked" };

			// Retire the other workspaces' trigger for this chat. Their other
			// triggers stay; a link left with no trigger is archived.
			for (const row of foreign) {
				const prev = Array.isArray(row.triggers) ? row.triggers : [];
				const kept = prev.filter(
					(candidate) => !isChatTriggerFor(candidate, platform, options.connectionId, native),
				);
				await tx`
					UPDATE automations
					SET triggers = ${tx.json(kept)},
						status = CASE WHEN ${kept.length} = 0 THEN 'archived' ELSE status END,
						updated_at = current_timestamp
					WHERE id = ${row.automation_id}
				`;
			}
			const movedFrom = [...new Set(foreign.map((row) => row.organization_slug))];
			// A previous workspace keeps its feed for this chat only while another
			// of its Automations still subscribes; resolveChannelFeedId below
			// gives this workspace its own.
			const channelKey = `${platform}:${native}`;
			for (const orgId of new Set(foreign.map((row) => row.organization_id))) {
				if (!(await hasChannelSubscription(tx, orgId, String(options.connectionId), channelKey))) {
					await softDeleteChannelFeed({
						connectionId: options.connectionId,
						channelKey,
						organizationId: orgId,
						sql: tx,
					});
				}
			}

			if (existing[0]) {
				// Relink must not wipe user-added triggers (schedule, extra events)
				// on the same Automation — only replace the chat message.created
				// trigger for this connection+channel.
				const [row] = await tx<{ triggers: unknown }>`
					SELECT triggers FROM automations WHERE id = ${existing[0].automation_id}
				`;
				const prev = Array.isArray(row?.triggers) ? row.triggers : [];
				const kept = prev.filter(
					(candidate) => !isChatTriggerFor(candidate, platform, options.connectionId, native),
				);
				await tx`
					UPDATE automations
					SET managed_agent_id = ${agentId},
						triggers = ${tx.json([...kept, trigger])},
						execution_config = CASE
							WHEN ${model}::text IS NULL
								THEN NULLIF(COALESCE(execution_config, '{}'::jsonb) - 'model', '{}'::jsonb)
							ELSE COALESCE(execution_config, '{}'::jsonb) || jsonb_build_object('model', ${model}::text)
						END,
						updated_at = current_timestamp
					WHERE id = ${existing[0].automation_id}
				`;
				return { linked: true, movedFrom };
			}

			const createdBy = await resolveCreatedBy(
				tx,
				organizationId,
				agentId,
				options.configuredBy,
			);
			const automationId = await getNextNumericId(tx, "automations");
			const versionId = await getNextNumericId(tx, "automation_versions");
			await tx`
				INSERT INTO automations (
					id, name, slug, description, organization_id, entity_ids,
					schedule, next_run_at, triggers, managed_agent_id, model_config,
					execution_config, sources, version, current_version_id, tags,
					status, created_by, created_at, updated_at, automation_group_id,
					next_window_start
				) VALUES (
					${automationId}, ${name}, ${`chat-${platform}-${automationId}`},
					'Chat subscription', ${organizationId}, '{}'::bigint[],
					NULL, NULL, ${tx.json([trigger])}, ${agentId}, '{}'::jsonb,
					${model ? tx.json({ model }) : null}, '[]'::jsonb, 1, NULL,
					ARRAY[${CHAT_LINK_TAG}]::text[], 'active', ${createdBy},
					current_timestamp, current_timestamp, ${automationId},
					date_trunc('milliseconds', current_timestamp) + interval '1 millisecond'
				)
			`;
			await tx`
				INSERT INTO automation_versions (
					id, automation_id, version, name, description, prompt,
					version_sources, change_notes, created_by, created_at
				) VALUES (
					${versionId}, ${automationId}, 1, ${name},
					'Chat subscription', ${CHAT_LINK_PROMPT}, '[]'::jsonb,
					'Created from chat link', ${createdBy}, current_timestamp
				)
			`;
			await tx`
				UPDATE automations SET current_version_id = ${versionId}
				WHERE id = ${automationId}
			`;
			return { linked: true, movedFrom };
		};
		const result = options.sql ? await write(sql) : await sql.begin(write);
		if (!result.linked) return result;

		await resolveChannelFeedId({
			connectionId: String(options.connectionId),
			organizationId,
			channelKey: `${platform}:${native}`,
			// Only a newly created feed takes the label; an existing one keeps its
			// name. The feed sits under its own connection, which already names
			// the workspace and platform, so it carries the channel alone.
			displayName: label?.channel ?? null,
			sql,
		});
		logger.info(`Created chat Automation: ${platform}/${channelId} → ${agentId}`);
		return result;
	}

	async archiveChatAutomation(
		agentId: string,
		channelId: string,
		connectionId: number,
		organizationId: string,
		options?: { sql?: DbClient },
	): Promise<boolean> {
		const sql = options?.sql ?? getDb();
		const orgId = requireOrgId(
			organizationId,
			"AutomationSubscriptionService.archiveChatAutomation",
		);
		const write = async (tx: DbClient): Promise<boolean> => {
			const rows = await tx<{ id: number; platform: string }>`
				SELECT w.id, trigger->>'connector_key' AS platform
				FROM automations w
				CROSS JOIN LATERAL jsonb_array_elements(COALESCE(w.triggers, '[]'::jsonb)) trigger
				WHERE w.status = 'active'
				  AND w.organization_id = ${orgId}
				  AND w.managed_agent_id = ${agentId}
				  AND trigger->>'kind' = 'event'
				  AND jsonb_typeof(trigger->'connection_id') = 'number'
				  AND (trigger->>'connection_id')::bigint = ${connectionId}
				  AND trigger->'event_types' ? 'message.created'
				  AND trigger->'match'->>'channel_id' = ${nativeChannelIdFromAny(channelId)}
				  AND w.tags @> ARRAY[${CHAT_LINK_TAG}]::text[]
				FOR UPDATE OF w
			`;
			const archived = rows[0];
			if (!archived) return false;
			await tx`
				UPDATE automations
				SET status = 'archived', updated_at = current_timestamp
				WHERE id = ANY(${pgBigintArray(rows.map((row) => row.id))}::bigint[])
			`;
			const native = nativeChannelIdFromAny(channelId);
			const canonicalChannelId = `${archived.platform}:${native}`;
			if (
				!(await hasChannelSubscription(
					tx,
					orgId,
					String(connectionId),
					canonicalChannelId,
				))
			) {
				await softDeleteChannelFeed({
					connectionId: String(connectionId),
					channelKey: canonicalChannelId,
					organizationId: orgId,
					sql: tx,
				});
			}
			return true;
		};
		return options?.sql ? write(sql) : sql.begin(write);
	}

	async listChatAutomations(
		agentId: string,
		organizationId: string,
	): Promise<ChatAutomationSubscription[]> {
		const sql = getDb();
		const orgId = requireOrgId(
			organizationId,
			"AutomationSubscriptionService.listChatAutomations",
		);
		return loadChatAutomationSubscriptions(sql, {
			automationOrganizationId: orgId,
			agentId,
			oldestFirst: true,
		});
	}

	async archiveAllChatAutomations(
		agentId: string,
		organizationId: string,
	): Promise<number> {
		const sql = getDb();
		const orgId = requireOrgId(
			organizationId,
			"AutomationSubscriptionService.archiveAllChatAutomations",
		);
		return sql.begin(async (tx) => {
			const rows = await tx<{
				automation_id: number;
				connection_id: string;
				channel_id: string;
			}>`
				SELECT
					w.id AS automation_id,
					(trigger->>'connection_id')::text AS connection_id,
					COALESCE(
						NULLIF(trigger->'match'->>'channel_key', ''),
						(trigger->>'connector_key') || ':' || (trigger->'match'->>'channel_id')
					) AS channel_id
				FROM automations w
				CROSS JOIN LATERAL jsonb_array_elements(COALESCE(w.triggers, '[]'::jsonb)) trigger
				WHERE w.status = 'active'
				  AND w.organization_id = ${orgId}
				  AND w.managed_agent_id = ${agentId}
				  AND trigger->>'kind' = 'event'
				  AND jsonb_typeof(trigger->'connection_id') = 'number'
				  AND trigger->'event_types' ? 'message.created'
				  AND trigger->'match'->>'channel_id' IS NOT NULL
				  AND w.tags @> ARRAY[${CHAT_LINK_TAG}]::text[]
				FOR UPDATE OF w
			`;
			if (rows.length > 0) {
				await tx`
					UPDATE automations
					SET status = 'archived', updated_at = current_timestamp
					WHERE id = ANY(${pgBigintArray(rows.map((row) => row.automation_id))}::bigint[])
				`;
			}
			for (const row of rows) {
				if (
					!(await hasChannelSubscription(tx, orgId, row.connection_id, row.channel_id))
				) {
					await softDeleteChannelFeed({
						connectionId: row.connection_id,
						channelKey: row.channel_id,
						organizationId: orgId,
						sql: tx,
					});
				}
			}
			return rows.length;
		});
	}
}
