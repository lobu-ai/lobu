/**
 * The gateway's Standard Webhooks sender: the only executor of an action whose
 * connector declares `delivery: 'standard_webhook'` (the built-in
 * `outbound-webhook` connector). A direct `operations.execute` admits the run
 * through connector policy as usual; this module then freezes the request body,
 * parks the run and hands each HTTP attempt to a durable gateway task, because
 * connector action runs get no queue retries of their own.
 *
 * Between attempts the run is `pending` and carries
 * {@link STANDARD_WEBHOOK_DELIVERY_METADATA_KEY}, which worker polls exclude, so
 * only the gateway ever resolves the destination's `url` and `signing_secret`
 * credentials. Before every attempt the sender rechecks the stored requester's
 * connector policy and the destination connection. Run output records only the
 * delivery's identity, attempt count, last status and outcome; response bodies
 * are discarded unread.
 */
import { createHash, createHmac } from "node:crypto";
import {
	fetchCredentialedPublicUrl,
	MalformedHostError,
	parseCredentialedHttpsUrl,
	PrivateAddressError,
} from "@lobu/connector-worker/egress";
import type { ToolErrorCode } from "@lobu/core";
import { runClearedHold } from "../authz/connector-policy";
import { resolveRunConnectorPolicy } from "../authz/operation-run-policy";
import { type DbClient, getDb } from "../db/client";
import { PolicyEvaluationNeeded } from "../policies/custom";
import { keepInlineRunLeaseAlive, newGatewayInlineOwner, runLeaseFence } from "../runs/run-lease";
import {
	STANDARD_WEBHOOK_DELIVERY_METADATA_KEY,
	STANDARD_WEBHOOK_DELIVERY_TASK,
	type StandardWebhookDeliveryTaskPayload,
} from "../scheduled/task-definitions";
import { enqueueTasksInTransaction } from "../scheduled/task-scheduler";
import { resolveAuthCredentials } from "../utils/auth-credential-secrets";
import { getAuthProfileById } from "../utils/auth-profiles";
import logger from "../utils/logger";
import { terminalizeInlineOperationRun } from "./operation-run-card";

/** R5: the largest body the sender posts. */
export const STANDARD_WEBHOOK_MAX_BODY_BYTES = 262_144;
/** R10: each attempt's timeout. */
const ATTEMPT_TIMEOUT_MS = 10_000;
/** R10: attempts per delivery, about 64 minutes of backoff in total. */
export const STANDARD_WEBHOOK_MAX_ATTEMPTS = 8;
const BASE_BACKOFF_SECONDS = 30;
const MAX_BACKOFF_SECONDS = 3_600;
/**
 * How long a parked delivery may wait before the stale-run reaper times it
 * out. It outlasts every scheduled attempt (at most ~78 minutes with jitter),
 * so the reaper only ever ends a delivery whose task chain was lost.
 */
const DELIVERY_HORIZON_SECONDS = 90 * 60;
/** An attempt is not scheduled closer to the horizon than this. */
const HORIZON_MARGIN_SECONDS = 60;

const SECRET_PREFIX = "whsec_";
const MIN_SECRET_BYTES = 24;
const MAX_SECRET_BYTES = 64;

export const DESTINATION_GONE_MESSAGE =
	"The destination answered 410 Gone and no longer accepts deliveries.";

type Outcome = "received" | "rejected" | "exhausted" | "revoked";
/** The typed run errors of Appendix B, carried as `output.code` on a failed delivery. */
type DeliveryErrorCode =
	| "destination_rejected"
	| "delivery_exhausted"
	| "destination_revoked"
	| "payload_too_large"
	| "egress_blocked";

/** The catalog code each typed delivery error is reported under on the run. */
const TOOL_ERROR_CODES = {
	destination_rejected: "ACTION_FAILED",
	delivery_exhausted: "UPSTREAM_UNAVAILABLE",
	destination_revoked: "PRECONDITION_FAILED",
	payload_too_large: "VALIDATION",
	egress_blocked: "PRECONDITION_FAILED",
} as const satisfies Record<DeliveryErrorCode, ToolErrorCode>;

export interface StandardWebhookOutput {
	webhook_id: string;
	attempts: number;
	last_status: number | null;
	outcome: Outcome;
	code?: DeliveryErrorCode;
	[key: string]: unknown;
}

/** What the parked run remembers between attempts. Nothing in it is secret. */
interface DeliveryState {
	webhook_id: string;
	/** R6: the exact body bytes, frozen when the delivery was queued. */
	body: string;
	/** The attempt the parked run waits for, 1-based. */
	attempt: number;
	last_status: number | null;
	/** HMAC of the URL under the signing secret: a changed destination revokes. */
	destination: string;
}

interface Destination {
	url: URL;
	secret: Buffer;
	fingerprint: string;
}

type DestinationLookup =
	| { ok: true; destination: Destination }
	| { ok: false; code: "destination_revoked" | "egress_blocked"; message: string };

/**
 * R9: the webhook-id is one function of the organization, the destination
 * connection and the caller's idempotency key, so the same key always names
 * the same delivery. A call without a key gets its run's own identity.
 * `events.id` never takes part: a resync replaces it.
 */
export function standardWebhookId(params: {
	organizationId: string;
	connectionId: number;
	idempotencyKey: string | null;
	runId: number;
}): string {
	const identity = params.idempotencyKey === null
		? { run_id: params.runId }
		: { idempotency_key: params.idempotencyKey };
	const digest = createHash("sha256")
		.update(JSON.stringify(["standard_webhook", params.organizationId, params.connectionId, identity]))
		.digest("hex");
	return `lobu_${digest.slice(0, 32)}`;
}

function trimPadding(value: string): string {
	let end = value.length;
	while (end > 0 && value[end - 1] === "=") end -= 1;
	return value.slice(0, end);
}

/** The HMAC key of a `whsec_` secret, or null unless it holds 24 to 64 base64 bytes. */
export function decodeStandardWebhookSecret(value: unknown): Buffer | null {
	if (typeof value !== "string" || !value.startsWith(SECRET_PREFIX)) return null;
	const encoded = value.slice(SECRET_PREFIX.length);
	const bytes = Buffer.from(encoded, "base64");
	// Buffer.from skips characters outside the alphabet; only a canonical
	// encoding of the decoded bytes is the secret the receiver holds.
	if (trimPadding(bytes.toString("base64")) !== trimPadding(encoded)) return null;
	return bytes.length >= MIN_SECRET_BYTES && bytes.length <= MAX_SECRET_BYTES ? bytes : null;
}

/** The Standard Webhooks `webhook-signature` value for one attempt. */
export function signStandardWebhook(secret: Buffer, webhookId: string, timestamp: number, body: string): string {
	return `v1,${createHmac("sha256", secret).update(`${webhookId}.${timestamp}.${body}`).digest("base64")}`;
}

/** The connection's current destination, resolved in the gateway only. */
async function resolveDestination(
	sql: DbClient,
	organizationId: string,
	connectionId: number,
): Promise<DestinationLookup> {
	const revoked = (message: string): DestinationLookup => ({ ok: false, code: "destination_revoked", message });
	const [connection] = await sql<{ auth_profile_id: number | null }>`
		SELECT auth_profile_id FROM connections
		WHERE id = ${connectionId} AND organization_id = ${organizationId}
			AND status = 'active' AND deleted_at IS NULL
	`;
	if (!connection) return revoked("The destination connection is no longer active.");
	const profile = await getAuthProfileById(organizationId, connection.auth_profile_id);
	if (!profile || profile.profile_kind !== "env" || profile.status !== "active") {
		return revoked("The destination connection has no active url and signing_secret credentials.");
	}
	const credentials = await resolveAuthCredentials({
		organizationId,
		authProfileId: profile.id,
		authData: profile.auth_data ?? {},
	});
	const secret = decodeStandardWebhookSecret(credentials.signing_secret);
	if (!secret) {
		return revoked("The destination's signing_secret must be whsec_ followed by 24 to 64 base64-encoded bytes.");
	}
	let url: URL;
	try {
		// R14: HTTPS only. The message never repeats the URL, a credential.
		url = parseCredentialedHttpsUrl(credentials.url ?? "");
	} catch {
		return { ok: false, code: "egress_blocked", message: "The destination url must be a valid HTTPS URL." };
	}
	const fingerprint = createHmac("sha256", secret).update(url.href).digest("base64url");
	return { ok: true, destination: { url, secret, fingerprint } };
}

/** The frozen request body (R5, R6, R8): a pointer to the event, never its content. */
function deliveryBody(webhookId: string, input: Record<string, unknown>): string {
	return JSON.stringify({
		eventId: webhookId,
		name: input.name,
		timestamp: new Date().toISOString(),
		data: { event_id: input.event_id },
	});
}

function output(state: Pick<DeliveryState, "webhook_id" | "last_status">, attempts: number, outcome: Outcome,
	code?: DeliveryErrorCode): StandardWebhookOutput {
	return { webhook_id: state.webhook_id, attempts, last_status: state.last_status, outcome, ...(code ? { code } : {}) };
}

function outcomeFor(code: DeliveryErrorCode): Outcome {
	if (code === "delivery_exhausted") return "exhausted";
	if (code === "destination_revoked") return "revoked";
	return "rejected";
}

/** A delivery that ends without being received: the failed run's message, codes and output. */
export interface StandardWebhookFailure {
	message: string;
	errorCode: ToolErrorCode;
	output: StandardWebhookOutput;
	/** A revoked delivery is the destination's lifecycle, not a connector issue. */
	recordIssue: boolean;
}

function failure(state: Pick<DeliveryState, "webhook_id" | "last_status">, attempts: number, code: DeliveryErrorCode,
	message: string): StandardWebhookFailure {
	return {
		message,
		errorCode: TOOL_ERROR_CODES[code],
		output: output(state, attempts, outcomeFor(code), code),
		recordIssue: code !== "destination_revoked",
	};
}

export type StandardWebhookQueueResult =
	| { status: "queued" }
	| { status: "lost" }
	| { status: "failed"; failure: StandardWebhookFailure };

/**
 * Queue an admitted run's delivery. The run must be `running` under
 * `claimedBy`; it goes back to `pending`, unowned, with its frozen request and
 * its first attempt task on one transaction. Its `expires_at` becomes the
 * delivery horizon, so the reaper ends it only if the task chain is lost.
 */
export async function queueStandardWebhookDelivery(params: {
	runId: number;
	organizationId: string;
	connectionId: number;
	input: Record<string, unknown>;
	claimedBy: string;
}): Promise<StandardWebhookQueueResult> {
	const { runId, organizationId, connectionId, claimedBy } = params;
	const sql = getDb();
	const [run] = await sql<{ action_idempotency_key: string | null }>`
		SELECT action_idempotency_key FROM runs WHERE id = ${runId} AND organization_id = ${organizationId}
	`;
	const webhookId = standardWebhookId({
		organizationId,
		connectionId,
		idempotencyKey: run?.action_idempotency_key ?? null,
		runId,
	});
	const unsent = { webhook_id: webhookId, last_status: null };
	const lookup = await resolveDestination(sql, organizationId, connectionId);
	if (!lookup.ok) return { status: "failed", failure: failure(unsent, 0, lookup.code, lookup.message) };
	const body = deliveryBody(webhookId, params.input);
	if (Buffer.byteLength(body, "utf8") > STANDARD_WEBHOOK_MAX_BODY_BYTES) {
		return {
			status: "failed",
			failure: failure(unsent, 0, "payload_too_large", `The delivery body exceeds ${STANDARD_WEBHOOK_MAX_BODY_BYTES} bytes; nothing was sent.`),
		};
	}
	const state: DeliveryState = {
		webhook_id: webhookId,
		body,
		attempt: 1,
		last_status: null,
		destination: lookup.destination.fingerprint,
	};
	const parked = await sql.begin(async (tx) => {
		const [row] = await tx`
			UPDATE runs SET status = 'pending', claimed_by = NULL, claimed_at = NULL,
				last_heartbeat_at = NULL, run_at = current_timestamp,
				expires_at = current_timestamp + (${DELIVERY_HORIZON_SECONDS}::int * interval '1 second'),
				run_metadata = COALESCE(run_metadata, '{}'::jsonb) || ${tx.json({ [STANDARD_WEBHOOK_DELIVERY_METADATA_KEY]: state })}::jsonb
			WHERE id = ${runId} AND organization_id = ${organizationId} AND run_type = 'action'
				${runLeaseFence(tx, claimedBy)}
			RETURNING id
		`;
		if (!row) return false;
		await enqueueAttempt(tx, { organizationId, runId, attempt: 1 }, 0);
		return true;
	});
	return parked ? { status: "queued" } : { status: "lost" };
}

async function enqueueAttempt(tx: DbClient, payload: StandardWebhookDeliveryTaskPayload, delaySeconds: number): Promise<void> {
	await enqueueTasksInTransaction<StandardWebhookDeliveryTaskPayload>(tx, [{
		name: STANDARD_WEBHOOK_DELIVERY_TASK,
		payload,
		opts: {
			idempotencyKey: `${STANDARD_WEBHOOK_DELIVERY_TASK}:${payload.runId}:${payload.attempt}`,
			organizationId: payload.organizationId,
			delaySeconds,
		},
	}]);
}

/** R10: min(30s × 2^(n-1), 1h) after attempt n, with ±20% jitter. */
function backoffSeconds(attempt: number): number {
	const base = Math.min(BASE_BACKOFF_SECONDS * 2 ** (attempt - 1), MAX_BACKOFF_SECONDS);
	return Math.round(base * (0.8 + Math.random() * 0.4));
}

/** R13: the stored requester's connector policy still lets this run send. */
async function requesterStillAllowed(
	organizationId: string,
	runId: number,
	run: { approval_status: string; run_metadata: Record<string, unknown> | null },
): Promise<boolean> {
	let policy: Awaited<ReturnType<typeof resolveRunConnectorPolicy>>;
	try {
		policy = await resolveRunConnectorPolicy({ organizationId, runId });
	} catch (error) {
		// A code condition whose inputs changed since admission is decided fresh.
		if (!(error instanceof PolicyEvaluationNeeded)) throw error;
		policy = await resolveRunConnectorPolicy({ organizationId, runId, code: { mode: "live" } });
	}
	// A hold the run has not cleared (a new Ask or Check rule) also stops it:
	// it was admitted without that hold, and no person is asked mid-delivery.
	return policy !== null && runClearedHold(policy.effect, run);
}

type AttemptResult =
	| { kind: "received"; status: number }
	| { kind: "retry"; status: number | null }
	| { kind: "failed"; code: DeliveryErrorCode; status: number | null; message: string };

/** One POST (R14): block-private transport, HTTPS, no redirects, body discarded unread (R15). */
async function postOnce(destination: Destination, state: DeliveryState): Promise<AttemptResult> {
	const timestamp = Math.floor(Date.now() / 1000);
	let response: Response;
	try {
		response = await fetchCredentialedPublicUrl(destination.url, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"webhook-id": state.webhook_id,
				"webhook-timestamp": String(timestamp),
				"webhook-signature": signStandardWebhook(destination.secret, state.webhook_id, timestamp, state.body),
			},
			body: state.body,
			redirect: "manual",
			signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
		});
	} catch (error) {
		if (error instanceof PrivateAddressError || error instanceof MalformedHostError) {
			return {
				kind: "failed",
				code: "egress_blocked",
				status: null,
				message: "The destination resolves to a private, internal or invalid address; nothing was sent.",
			};
		}
		// A network error or the attempt timeout.
		return { kind: "retry", status: null };
	}
	await response.body?.cancel().catch(() => undefined);
	const status = response.status;
	if (status >= 200 && status < 300) return { kind: "received", status };
	if (status === 410) return { kind: "failed", code: "destination_revoked", status, message: DESTINATION_GONE_MESSAGE };
	if (status === 408 || status === 429 || status >= 500) return { kind: "retry", status };
	return { kind: "failed", code: "destination_rejected", status, message: `The destination rejected the delivery with HTTP ${status}.` };
}

/**
 * Run one attempt of a parked delivery. The claim is the fence: it takes the
 * run only while it is pending and parked for THIS attempt, so a redelivered
 * task, a second replica, a cancellation or the reaper leave exactly one
 * sender or none.
 */
export async function runStandardWebhookDeliveryAttempt(payload: StandardWebhookDeliveryTaskPayload): Promise<void> {
	const { organizationId, runId, attempt } = payload;
	const sql = getDb();
	const owner = newGatewayInlineOwner();
	const [run] = await sql<{
		connection_id: number;
		approval_status: string;
		run_metadata: Record<string, unknown>;
		expires_at: Date | null;
	}>`
		UPDATE runs SET status = 'running', claimed_by = ${owner},
			claimed_at = current_timestamp, last_heartbeat_at = current_timestamp
		WHERE id = ${runId} AND organization_id = ${organizationId} AND run_type = 'action'
			AND status = 'pending' AND approval_status IN ('auto', 'approved')
			AND run_metadata -> ${STANDARD_WEBHOOK_DELIVERY_METADATA_KEY}::text -> 'attempt' = ${sql.json(attempt)}::jsonb
		RETURNING connection_id, approval_status, run_metadata, expires_at
	`;
	if (!run) return;
	const state = run.run_metadata[STANDARD_WEBHOOK_DELIVERY_METADATA_KEY] as DeliveryState;
	const stopHeartbeat = keepInlineRunLeaseAlive(runId, organizationId, owner);
	try {
		let destination: Destination;
		try {
			if (!(await requesterStillAllowed(organizationId, runId, run))) {
				await settleFailed(runId, organizationId, owner, failure(state, attempt - 1, "destination_revoked",
					"Connector policy no longer allows this delivery for its requester."));
				return;
			}
			const lookup = await resolveDestination(sql, organizationId, Number(run.connection_id));
			if (!lookup.ok || lookup.destination.fingerprint !== state.destination) {
				const message = lookup.ok ? "The destination url or signing_secret changed after this delivery was queued." : lookup.message;
				await settleFailed(runId, organizationId, owner, failure(state, attempt - 1, "destination_revoked", message));
				return;
			}
			destination = lookup.destination;
		} catch (error) {
			// Nothing was sent. Park this attempt again for the task's own retry,
			// unless the run was cancelled, reaped or re-claimed meanwhile.
			await sql`
				UPDATE runs SET status = 'pending', claimed_by = NULL, claimed_at = NULL, last_heartbeat_at = NULL
				WHERE id = ${runId} AND organization_id = ${organizationId} ${runLeaseFence(sql, owner)}
			`;
			throw error;
		}

		const result = await postOnce(destination, state);
		const lastStatus = result.status;
		const answered = { webhook_id: state.webhook_id, last_status: lastStatus };
		logger.info(
			{ run_id: runId, attempt, status: lastStatus, result: result.kind },
			"[standard-webhook] Delivery attempt finished",
		);
		if (result.kind === "received") {
			const held = await terminalizeInlineOperationRun(runId, organizationId, owner, {
				status: "completed",
				output: output(answered, attempt, "received"),
			});
			if (!held) logger.warn({ run_id: runId, attempt }, "[standard-webhook] Lost the run lease after a received delivery");
			return;
		}
		if (result.kind === "failed") {
			if (result.status === 410) await markDestinationGone(organizationId, Number(run.connection_id));
			// A blocked destination was never dialled, so it is not an attempt.
			const attempts = result.code === "egress_blocked" ? attempt - 1 : attempt;
			await settleFailed(runId, organizationId, owner, failure(answered, attempts, result.code, result.message));
			return;
		}
		const delaySeconds = backoffSeconds(attempt);
		const horizon = run.expires_at ? new Date(run.expires_at).getTime() : 0;
		if (attempt >= STANDARD_WEBHOOK_MAX_ATTEMPTS ||
			Date.now() + (delaySeconds + HORIZON_MARGIN_SECONDS) * 1000 > horizon) {
			await settleFailed(runId, organizationId, owner, failure(answered, attempt, "delivery_exhausted",
				`The destination did not accept the delivery after ${attempt} attempts.`));
			return;
		}
		const next: DeliveryState = { ...state, attempt: attempt + 1, last_status: lastStatus };
		const parked = await sql.begin(async (tx) => {
			const [row] = await tx`
				UPDATE runs SET status = 'pending', claimed_by = NULL, claimed_at = NULL, last_heartbeat_at = NULL,
					run_at = current_timestamp + (${delaySeconds}::int * interval '1 second'),
					run_metadata = run_metadata || ${tx.json({ [STANDARD_WEBHOOK_DELIVERY_METADATA_KEY]: next })}::jsonb
				WHERE id = ${runId} AND organization_id = ${organizationId} ${runLeaseFence(tx, owner)}
				RETURNING id
			`;
			if (!row) return false;
			await enqueueAttempt(tx, { organizationId, runId, attempt: attempt + 1 }, delaySeconds);
			return true;
		});
		if (!parked) logger.warn({ run_id: runId, attempt }, "[standard-webhook] Lost the run lease before the next attempt");
	} finally {
		stopHeartbeat();
	}
}

async function settleFailed(runId: number, organizationId: string, owner: string, ended: StandardWebhookFailure): Promise<void> {
	const held = await terminalizeInlineOperationRun(runId, organizationId, owner, {
		status: "failed",
		errorMessage: ended.message,
		output: ended.output,
		errorCode: ended.errorCode,
		...(ended.recordIssue ? {} : { recordIssue: false }),
		...(ended.output.attempts === 0 ? { notStarted: true as const } : {}),
	});
	if (!held) logger.warn({ run_id: runId }, "[standard-webhook] Lost the run lease before ending the delivery");
}

/**
 * A 410 ends the destination for good: the connection is marked revoked, so
 * later deliveries fail before anything is sent and in-flight ones stop at
 * their next recheck.
 */
async function markDestinationGone(organizationId: string, connectionId: number): Promise<void> {
	await getDb()`
		UPDATE connections SET status = 'revoked', error_message = ${DESTINATION_GONE_MESSAGE}, updated_at = NOW()
		WHERE id = ${connectionId} AND organization_id = ${organizationId}
			AND status = 'active' AND deleted_at IS NULL
	`;
}
