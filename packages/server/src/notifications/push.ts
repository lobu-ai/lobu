import { isExpiredSsoSession, ssoProviderIdOf, ssoWorkspaceOfSession } from "../auth/sso/access";
import { getDb, parsePgTextArray } from "../db/client";
import { emit } from "../events/emitter";
import logger from "../utils/logger";
import { buildResourcePermalink } from "../utils/url-builder";
import { type PushAlert, type SendPush, sendApns } from "./apns";
import type { PushTaskPayload } from "./push-queue";
import { createNotificationForUsers, unreadNotificationFilter } from "./service";

/**
 * Notifications on the phones their readers are signed in on. The inbox stays
 * the source of truth: an alert only says that something waits, never what it
 * says, and the app reads the rest from Lobu when the user opens it.
 */

interface PushRow {
	type: string;
	resource_url: string | null;
	slug: string;
	workspace: string;
	role: string | null;
	sso_required: boolean;
	address: string;
	sso_provider: string | null;
	signed_in_at: Date | string;
	approval_run_id: number | null;
	draft_run_id: number | null;
	draft_expires_at: Date | string | null;
	site: string | null;
	favicon_domain: string | null;
	connector_key: string | null;
	announced: boolean;
}

/** The rules of `roleForRequest` for a session that is not making a request. */
function sessionOpensWorkspace(row: PushRow, organizationId: string): boolean {
	const session = { ssoProviderId: row.sso_provider, createdAt: row.signed_in_at };
	if (ssoWorkspaceOfSession(session)) {
		return row.sso_provider === ssoProviderIdOf(organizationId) && !isExpiredSsoSession(session);
	}
	return !row.sso_required || row.role === "owner";
}

/** A phone that was off this long finds the rest in the inbox. */
const DAY_MS = 24 * 60 * 60 * 1000;

function buildAlert(eventId: number, row: PushRow): PushAlert {
	const site = row.site ?? "Lobu";
	const draft = row.draft_run_id !== null;
	const [title, kind] = draft ? [`${site} draft ready`, "draft"]
		: row.type === "action_approval_needed" ? ["Approval needed", "approval"]
		: row.type === "connection_permission_request" || row.type === "browser_auth_expired" ? ["Sign-in needed", "access"]
		: row.type === "invitation_received" ? ["Workspace invitation", "invitation"]
		: ["New message", "message"];
	// Apple carries this. Messages and questions keep sender-supplied URLs on their own pages.
	const page = (kind === "access" || kind === "invitation") && row.resource_url?.startsWith("/") && !row.resource_url.startsWith("//")
		? row.resource_url
		: buildResourcePermalink(row.slug, kind === "approval" && row.approval_run_id !== null
			? { kind: "run", runId: row.approval_run_id }
			: { kind: "event", eventId }) ?? `/${row.slug}/events`;
	return {
		title,
		body: row.workspace,
		thread: draft ? `draft:${row.connector_key}` : kind,
		collapseId: draft ? `draft-${row.draft_run_id}` : `event-${eventId}`,
		quiet: kind === "message",
		expiresAt: new Date(Math.min(
			Date.now() + DAY_MS,
			draft && row.draft_expires_at ? new Date(row.draft_expires_at).getTime() : Infinity,
		)),
		lobu: {
			event: eventId,
			kind,
			workspace: row.slug,
			page,
			...(draft ? { run: row.draft_run_id! } : {}),
			...(row.favicon_domain
				? { icon: `https://www.google.com/s2/favicons?domain=${encodeURIComponent(row.favicon_domain)}&sz=128` }
				: {}),
		},
	};
}

/** Everything is read again here: what was settled or revoked meanwhile stays silent. */
export async function pushNotificationTask(
	{ organizationId, eventId, sessionId }: PushTaskPayload,
	send: SendPush = sendApns,
): Promise<"sent" | "gone" | "skipped"> {
	const sql = getDb();
	const [session] = await sql<{ userId: string }>`
		SELECT "userId" FROM session
		WHERE id = ${sessionId} AND "pushAddress" IS NOT NULL AND "expiresAt" > current_timestamp
	`;
	if (!session) return "skipped";
	const filter = unreadNotificationFilter(sql, session.userId, { organizationId });
	const [row] = await sql<PushRow>`
		SELECT COALESCE(e.metadata->>'notification_type', 'generic') AS type,
			e.metadata->>'resource_url' AS resource_url,
			o.slug, o.name AS workspace, o."ssoRequiredAt" IS NOT NULL AS sso_required,
			m.role, s."pushAddress" AS address, s."ssoProviderId" AS sso_provider, s."createdAt" AS signed_in_at,
			ar.id AS approval_run_id,
			draft.id AS draft_run_id, draft.expires_at AS draft_expires_at,
			COALESCE(draft.connector_key, e.connector_key) AS connector_key,
			site.name AS site, site.favicon_domain,
			-- An agent may announce a draft that was announced already.
			draft.id IS NOT NULL AND EXISTS (
				SELECT 1 FROM notification_targets earlier
				WHERE earlier.browser_run_id = draft.id AND earlier.user_id = t.user_id AND earlier.event_id < t.event_id
			) AS announced
		FROM notification_targets t
		JOIN events e ON e.id = t.event_id AND e.organization_id = ${organizationId}
		JOIN organization o ON o.id = e.organization_id
		JOIN session s ON s.id = ${sessionId} AND s."userId" = t.user_id
		LEFT JOIN member m ON m."organizationId" = e.organization_id AND m."userId" = t.user_id
		${filter.join}
		-- A draft that still waits for approval is an approval.
		LEFT JOIN runs draft ON draft.id = t.browser_run_id AND draft.organization_id = e.organization_id
			AND draft.activation_kind = 'page_visit' AND draft.approval_status IN ('auto', 'approved')
			AND e.metadata->>'notification_type' IS DISTINCT FROM 'action_approval_needed'
		LEFT JOIN connector_definitions site ON site.organization_id = e.organization_id
			AND site.key = COALESCE(draft.connector_key, e.connector_key, pc.connector_key) AND site.status = 'active'
		WHERE t.event_id = ${eventId} AND t.user_id = ${session.userId}
			AND s."pushAddress" IS NOT NULL
			AND ${filter.visible} AND ${filter.unread}
			AND (t.browser_run_id IS NULL OR e.metadata->>'notification_type' = 'action_approval_needed' OR (
				draft.run_type = 'action' AND draft.status = 'pending'
				AND draft.activated_at IS NULL
				AND draft.run_metadata->>'page_activation_identity' = 'exact'
				AND draft.expires_at > current_timestamp
				AND EXISTS (
					SELECT 1 FROM connections dc
					WHERE dc.id = draft.connection_id AND dc.status = 'active' AND dc.deleted_at IS NULL
				)
			))
		LIMIT 1
	`;
	if (!row || row.announced || !sessionOpensWorkspace(row, organizationId)) return "skipped";
	const outcome = await send(row.address, buildAlert(eventId, row));
	if (outcome === "gone") {
		// Only this address: the app may have registered a new one meanwhile.
		await sql`UPDATE session SET "pushAddress" = NULL WHERE id = ${sessionId} AND "pushAddress" = ${row.address}`;
		logger.info({ eventId }, "[push] Apple no longer knows this phone; its address was removed");
	}
	return outcome;
}

/** How long an agent has to announce its own draft, with its own words. */
const AGENT_ANNOUNCES_SECONDS = 120;

/**
 * A browser draft waits for its owner to open its page, so its owner must hear
 * about it. Agents usually send that notice; this writes it for a draft nobody
 * announced. It reads the drafts that wait now, so it covers every way one gets
 * ready: created, confirmed or approved.
 */
export async function announceDrafts(): Promise<number> {
	const sql = getDb();
	const drafts = await sql<{
		id: number;
		organization_id: string;
		user_id: string;
		urls: string | string[];
		site: string | null;
	}>`
		SELECT r.id, r.organization_id, r.created_by_user_id AS user_id,
			r.activation_target_urls AS urls, site.name AS site
		FROM runs r
		JOIN member m ON m."organizationId" = r.organization_id AND m."userId" = r.created_by_user_id
		JOIN connections c ON c.id = r.connection_id AND c.deleted_at IS NULL AND c.status = 'active'
		LEFT JOIN connector_definitions site ON site.organization_id = r.organization_id
			AND site.key = r.connector_key AND site.status = 'active'
		WHERE r.status = 'pending' AND r.run_type = 'action'
			AND r.activation_kind = 'page_visit' AND r.activated_at IS NULL
			AND r.approval_status IN ('auto', 'approved')
			AND r.run_metadata->>'page_activation_identity' = 'exact'
			AND r.expires_at > current_timestamp
			AND GREATEST(r.created_at, r.run_at) < current_timestamp - ${AGENT_ANNOUNCES_SECONDS}::int * interval '1 second'
			AND NOT EXISTS (SELECT 1 FROM notification_targets t WHERE t.browser_run_id = r.id)
		ORDER BY r.id
		LIMIT 100
	`;
	let announced = 0;
	for (const draft of drafts) {
		const { created } = await createNotificationForUsers([draft.user_id], {
			organizationId: draft.organization_id,
			type: "generic",
			title: `${draft.site ?? "Browser"} draft ready`,
			body: "Open the page to review it. Nothing is posted until you do it.",
			browserUrl: parsePgTextArray(draft.urls)[0] ?? null,
			browserRunId: Number(draft.id),
			idempotencyKey: `browser-draft:${draft.id}`,
		});
		if (!created) continue;
		announced += 1;
		emit(draft.organization_id, { keys: ["notifications", "notifications-unread-count"] });
	}
	return announced;
}
