import type {
	ActivatePageRequest,
	ActivatePageResponse,
} from "@lobu/core/contracts/worker/protocol";
import type { Context } from "hono";
import { resolveOwnerMemoryResource } from "../authz/personal-memory";
import { ToolUserError } from "../utils/errors";
import { insertEvent } from "../utils/insert-event";
import { toPgText } from "../utils/pg-text";
import { getDb, pgTextArray } from "../db/client";
import type { Env } from "../index";
import { normalizePageActivationUrl, supportsExactPageActivation } from "../runs/page-activation";
import { resolveDeviceActivationOrgs } from "../utils/device-claimable-orgs";
import { DEVICE_MOVED_TOMBSTONE } from "../utils/device-pin-tombstones";

type PageContext = Context<{ Bindings: Env }>;

async function readPageRequest(c: PageContext) {
	if (c.var.workerAuthMode !== "user" || !c.var.workerUserId) {
		return c.json({ error: "User-scoped worker token required" }, 403);
	}

	let body: ActivatePageRequest;
	try {
		body = await c.req.json<ActivatePageRequest>();
	} catch {
		return c.json({ error: "Invalid or missing JSON body" }, 400);
	}
	if (
		typeof body?.worker_id !== "string" || !body.worker_id ||
		typeof body.url !== "string" ||
		!Number.isSafeInteger(body.run_id) ||
		body.run_id < 1 ||
		!Number.isSafeInteger(body.tab_id) ||
		body.tab_id < 0
	) {
		return c.json({ error: "Invalid page activation request" }, 400);
	}
	const boundWorkerId = c.var.mcpAuthInfo?.workerId ?? null;
	if (boundWorkerId && boundWorkerId !== body.worker_id) {
		return c.json({ error: "worker_id_mismatch" }, 403);
	}

	let normalizedUrl: string;
	try {
		normalizedUrl = normalizePageActivationUrl(body.url);
	} catch {
		return c.json({ error: "Invalid page activation URL" }, 400);
	}

	const sql = getDb();
	const devices = await sql<{ id: string; app_version: string | null }>`
		SELECT id, app_version
		FROM device_workers
		WHERE user_id = ${c.var.workerUserId}
		  AND worker_id = ${body.worker_id}
		  AND platform = 'chrome-extension'
		LIMIT 1
	`;
	const deviceId = devices[0]?.id;
	if (!deviceId) return c.json({ error: "Chrome worker not registered" }, 403);

	if (!supportsExactPageActivation(devices[0].app_version)) {
		return c.json({ error: "Update the Chrome extension to activate this draft" }, 409);
	}

	// The device's current placement, not its credential's org: a Devices-page
	// move leaves the token bound to the workspace the device left.
	const orgIds = await resolveDeviceActivationOrgs(sql, {
		deviceWorkerId: deviceId,
		ownerUserId: c.var.workerUserId,
	});
	return { body, deviceId, orgIds, normalizedUrl, owner: c.var.workerUserId };
}

export async function activatePageRun(c: PageContext): Promise<Response> {
	const request = await readPageRequest(c);
	if (request instanceof Response) return request;
	const { body, deviceId, orgIds, normalizedUrl, owner } = request;
	const sql = getDb();
	if (orgIds.length === 0) {
		return c.json<ActivatePageResponse>({ status: "unavailable" });
	}
	const updated = await sql<{ id: number }>`
		UPDATE runs
		SET activated_at = current_timestamp,
		    activated_by_device_worker_id = ${deviceId},
		    activation_tab_id = ${body.tab_id},
		    run_metadata = jsonb_set(run_metadata, '{page_activation_url}', to_jsonb(${normalizedUrl}::text))
		WHERE id = ${body.run_id}
		  AND organization_id = ANY(${pgTextArray(orgIds)}::text[])
		  AND created_by_user_id = ${owner}
		  AND run_type = 'action'
		  AND status = 'pending'
		  AND approval_status IN ('auto', 'approved')
		  AND activation_kind = 'page_visit'
		  AND (target_device_worker_id IS NULL OR target_device_worker_id = ${deviceId}::uuid)
		  AND run_metadata->>'page_activation_identity' = 'exact'
		  AND activated_at IS NULL
		  AND expires_at > current_timestamp
		  AND ${normalizedUrl} = ANY(activation_target_urls)
		  -- A move unpinned and paused this device's connections there.
		  AND NOT EXISTS (
		    SELECT 1 FROM connections moved
		    WHERE moved.id = runs.connection_id
		      AND moved.error_message = ${DEVICE_MOVED_TOMBSTONE}
		  )
		RETURNING id
	`;
	return c.json<ActivatePageResponse>({
		status: updated.length === 1 ? "activated" : "unavailable",
	});
}

// A decision belongs to the verified fill. It never edits the operation result,
// publishes content, or copies the page URL or draft text into the note.
export async function savePageFeedback(c: PageContext): Promise<Response> {
	const request = await readPageRequest(c);
	if (request instanceof Response) return request;
	const { body, deviceId, orgIds, normalizedUrl, owner } = request;
	const { decision, reason } = body as ActivatePageRequest & { decision?: unknown; reason?: unknown };
	if (
		(decision !== "reject" && decision !== "useful") ||
		(reason !== undefined && (typeof reason !== "string" || reason.length > 500 || reason.includes("\0")))
	) return c.json({ error: "Invalid draft feedback" }, 400);
	const note = toPgText(reason?.trim() ?? "") || null;
	const unavailable = () => c.json({ error: "Draft unavailable" }, 404);
	if (!orgIds.length) return unavailable();
	const sql = getDb();
	try {
		return await sql.begin(async (tx) => {
			// Serialize submissions on the existing run, including simultaneous clicks
			// on different replicas. A replay can only acknowledge the same decision.
			const [run] = await tx<{ organization_id: string; connector_key: string; action_key: string }>`
				SELECT r.organization_id, r.connector_key, r.action_key
				FROM runs r
				JOIN device_workers d ON d.id = r.activated_by_device_worker_id
				JOIN connections conn ON conn.id = r.connection_id AND conn.organization_id = r.organization_id
				WHERE r.id = ${body.run_id} AND r.organization_id = ANY(${pgTextArray(orgIds)}::text[])
					AND d.id = ${deviceId}::uuid AND d.user_id = ${owner} AND d.worker_id = ${body.worker_id}
					AND r.created_by_user_id = ${owner} AND r.activation_tab_id = ${body.tab_id}
					AND r.activation_kind = 'page_visit' AND r.activated_at IS NOT NULL
					AND r.run_metadata->>'page_activation_identity' = 'exact'
					AND r.run_metadata->>'page_activation_url' = ${normalizedUrl}
					AND ${normalizedUrl} = ANY(r.activation_target_urls)
					AND (conn.device_worker_id IS NULL OR conn.device_worker_id = d.id)
					AND conn.error_message IS DISTINCT FROM ${DEVICE_MOVED_TOMBSTONE}
					AND r.run_type = 'action' AND r.status = 'completed'
					AND r.completed_at BETWEEN now() - interval '7 days' AND now()
					AND r.action_output->'prepared' = 'true'::jsonb
					AND (r.action_output->'submitted' IS NULL OR r.action_output->'submitted' = 'false'::jsonb)
				FOR UPDATE OF r
			`;
			if (!run) return unavailable();
			const organizationId = run.organization_id;
			const originId = `page-feedback:${body.run_id}`;
			const [prior] = await tx<{ decision: string; reason: string | null }>`
				SELECT metadata->>'decision' AS decision, payload_text AS reason FROM events
				WHERE organization_id = ${organizationId} AND origin_id = ${originId}
					AND created_by = ${owner} AND semantic_type = 'note'
				LIMIT 1
			`;
			if (prior) {
				return prior.decision === decision && prior.reason === note
					? c.json({ status: "already_saved" })
					: c.json({ error: "Feedback already recorded" }, 409);
			}
			const audience = await resolveOwnerMemoryResource(tx, { organizationId }, owner);
			await insertEvent({
				organizationId, originId, createdBy: owner, entityIds: [audience],
				semanticType: "note", title: "Draft feedback", content: note,
				metadata: {
					decision, run_id: body.run_id,
					connector_key: run.connector_key, operation_key: run.action_key,
				},
			}, { sql: tx });
			return c.json({ status: "saved" });
		});
	} catch (err) {
		if (err instanceof ToolUserError && err.httpStatus === 403) return unavailable();
		throw err;
	}
}
