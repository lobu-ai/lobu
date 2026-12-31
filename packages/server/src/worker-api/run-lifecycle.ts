/**
 * Run lifecycle endpoints.
 *
 * Handlers for the in-flight and completion phases of connector/automation/auth
 * runs: heartbeat, stream, complete, complete-automation, complete-action,
 * complete-auth, complete-embeddings, fetch-events, emit-auth-artifact,
 * poll-auth-signal.
 */

import { extendHeartbeatedTurnMarker, isStaleAgentTurnReport, lockAgentTurnRun, pendingAgentTurnInputs, recordAgentTurnCredentialProven } from '../runs/agent-turn-inputs';
import { browserProfileForKey } from '../connectors/browser-profiles';
import { isSourceFeedRead } from '../lib/device-feed-read-protocol';
import { DEVICE_QUERY_RESULT_KEY } from '../lib/device-query-contract';
import { readDeviceQueryResult } from '../lib/device-query-result';
import type {
	CompleteActionRequest,
	CompleteAuthRequest,
	CompleteAutomationRequest,
	CompleteEmbeddingsRequest,
	CompleteRequest,
	EmitAuthArtifactRequest,
	HeartbeatRequest,
	HeartbeatResponse,
	PollAuthSignalRequest,
	StreamBatch,
} from "@lobu/core/contracts/worker/protocol";
import { ContentItemSchema, FeedSourceAckSchema, HeartbeatRequestSchema } from "@lobu/core/contracts/worker/protocol";
import { type AgentErrorCode, classifyErrorMessage, toAgentErrorCode, toToolErrorCode } from "@lobu/core";
import { Value } from "@sinclair/typebox/value";
import type { Context } from "hono";
import {
	activateAutomationSignal,
	type AutomationActivationResult,
	dispatchAutomationRunsBestEffort,
} from "../automations/activation";
import {
	deriveConnectorActivationSignals,
	loadConnectorDeriveFeedContext,
	type ConnectorDeriveFeedContext,
} from "../automations/connector-derived";
import { materializeConnectorAutomationSignal } from "../automations/connector-signal";
import { feedRetryAtSql } from "../connectors/feed-backoff";
import {
	FeedPageUnavailableError,
	lockFeedPage,
	withFeedPageTransaction,
} from "../connectors/feed-page-commit";
import {
	announceFeedAutoPause,
	applyFeedSyncFailure,
	type RecordedFeedSyncFailure,
} from "../connectors/feed-sync-failure";
import { parseDependencyUnavailableError } from "../connectors/dependency-unavailable";
import { getDb, parsePgNumberArray } from "../db/client";
import { isTransientDbError, noteDbConnRetry } from "../db/with-retry";
import { eventArtifactBinding } from "../gateway/files/artifact-store";
import { emit } from "../events/emitter";
import { parseJsonBody } from "../gateway/routes/shared/helpers";
import type { Env } from "../index";
import { type DeviceGrantRequest, notifyBrowserAuthExpired, notifyDeviceGrantNeeded, readDeviceGrant } from "../notifications/triggers";
import { supersedeActionEvent } from "../tools/admin/approval-events";
import {
	type AuthProfileKind,
	type AuthProfileRow,
	getBrowserSessionReadiness,
	OAUTH_APP_ROUTE_METADATA_KEY,
} from "../utils/auth-profiles";
import { toSecretRefAuthData } from "../utils/auth-credential-secrets";
import { nextRunAt as nextRunAtFromCron } from "../utils/cron";
import {
	dequeueEmbeddedEvent,
	getConfiguredEmbeddingModel,
	needsEmbeddingSql,
} from "../utils/embeddings";
import { applyEventAttributions } from "../utils/entity-link-upsert";
import { errorMessage } from "../utils/errors";
import { validateConnectorEventSemanticType } from "../utils/event-kind-validation";
import {
	deleteMaterializedArtifacts,
	materializeActionOutputAttachments,
	materializeInlineAttachments,
	triggerAudioTranscriptions,
} from "../utils/inline-attachments";
import { insertEvent, recordLifecycleEvent } from "../utils/insert-event";
import logger from "../utils/logger";
import { notifyDeviceActionSettled } from "../runs/device-action-wakeup";
import { logRunFailure } from "../runs/log-run-failure";
import { operationFailureMessage, recordOperationFailure } from "../runs/operation-failure";
import { recordSyncFailure, type SyncFailure } from "../runs/sync-failure";
import { getLocalActionOutputFiles } from "../operations/connector-operations";
import { reconcileConnectorRelationshipClaims } from "../utils/relationship-claims";
import { toPgText, toPgTextDeep } from "../utils/pg-text";
import {
	isBrowserConnectorKey,
	sanitizeBrowserActionOutput,
	sanitizeBrowserIngestionFields,
	sanitizeBrowserPayload,
	sanitizeBrowserText,
} from "../utils/browser-ingestion-sanitizer";
import {
	bumpDeviceFinalizeNudge,
	resolveFinalizeNudgeBudget,
} from "../automations/run-completion";
import { advanceScheduleAfterTerminalFailure } from "../automations/schedule-cursor";
import { recordAutomationRunFailure } from "../automations/scheduled-failure-policy";
import {
	publishTurnDeltaBestEffort,
	publishTurnStatusBestEffort,
	publishTurnToolEventsBestEffort,
} from "./agent-turn";
import { authorizeRunForWorker } from "./shared";
import { lockLiveOrganization } from "../workspace/deletion-state";
import { classifyRunOutcome } from "../runs/run-outcome";
import { runLeaseFence, runOwnerFence } from "../runs/run-lease";
import {
	EMBEDDING_OUTBOX_RETRY_ALERT_THRESHOLD,
	EMBEDDING_OUTBOX_RETRY_ASSIGNMENTS,
	recordEmbeddingOutboxRetriesAtThreshold,
} from "../scheduled/embedding-outbox-retry";
import { dispatchNextEmbedBackfill } from "../scheduled/trigger-embed-backfill";
import { redactedFailure, routeFailure } from '../diagnostics';

type DbClient = ReturnType<typeof getDb>;
type SqlFragment = ReturnType<DbClient>;

/**
 * Caps on `runs.dry_run_preview`. A dry run exists so an operator can see the
 * SHAPE of what a connector would ingest; it is not a second copy of `events`,
 * and an uncapped preview of a feed that emits thousands of long-bodied items
 * would be a large jsonb write on every batch. `total` in the stored preview is
 * always the true count, so truncation is visible rather than silent.
 */
const DRY_RUN_PREVIEW_LIMIT = 50;
const DRY_RUN_CONTENT_CHARS = 500;

/**
 * Atomic terminal-state transition guarded on `status = 'running' AND
 * claimed_by = worker_id`. If the run was already finalized by another path
 * (e.g. the gateway reaped it on a timeout and the worker reports in late) or
 * this worker isn't the claimant, the UPDATE matches zero rows — the caller
 * must then skip every side effect and ack idempotently. This is the F2
 * guard shared by every /complete handler; do not relax it.
 *
 * `extraSet` carries handler-specific column writes (e.g. items_collected,
 * exit metadata) and is spliced into the SET list. `returning` is the
 * handler's RETURNING column list. Both are nested `sql` fragments.
 */
async function finalizeRun(
	sql: DbClient,
	params: {
		runId: number;
		workerId: string;
		status: "completed" | "failed";
		extraSet?: SqlFragment;
		returning?: SqlFragment;
	}
): Promise<Array<Record<string, unknown>>> {
	const status = params.status;
	const extra = params.extraSet ?? sql``;
	const returning = params.returning ?? sql`id`;
	return (await sql`
    UPDATE runs
    SET status = ${status},
        completed_at = current_timestamp${extra}
    WHERE id = ${params.runId}
      ${runLeaseFence(sql, params.workerId)}
    RETURNING ${returning}
  `) as unknown as Array<Record<string, unknown>>;
}

async function readRunCompletionFlags(
	sql: DbClient,
	runId: number
): Promise<{ profile: ReturnType<typeof browserProfileForKey>; browser: boolean; sourceRead: boolean; temporaryQuery: boolean; agentTurn: boolean }> {
	const rows = (await sql`
    SELECT connector_key, run_metadata, run_type = 'agent_turn' AS agent_turn FROM runs WHERE id = ${runId} LIMIT 1
  `) as unknown as Array<{ connector_key: string | null; run_metadata: Record<string, unknown> | null; agent_turn: boolean }>;
	return {
		profile: browserProfileForKey(rows[0]?.connector_key ?? ""),
		browser: isBrowserConnectorKey(rows[0]?.connector_key),
		sourceRead: isSourceFeedRead(rows[0]?.run_metadata),
		temporaryQuery: rows[0]?.run_metadata?.[DEVICE_QUERY_RESULT_KEY] === true,
		agentTurn: rows[0]?.agent_turn === true,
	};
}

/** The `outputFiles` declaration of the connector action a run executed. */
async function readRunActionOutputFiles(
	sql: DbClient,
	runId: number
): Promise<"source-copy" | undefined> {
	const [run] = (await sql`
    SELECT organization_id, connection_id, action_key FROM runs WHERE id = ${runId} LIMIT 1
  `) as unknown as Array<{ organization_id: string; connection_id: number | null; action_key: string | null }>;
	if (!run?.connection_id || !run.action_key) return undefined;
	return getLocalActionOutputFiles(run.organization_id, run.connection_id, run.action_key, sql);
}

/**
 * Reactivate the auth profile and connections awaiting it after a successful
 * auth run. Feed lifecycle and due cursors are independent of auth readiness.
 */
async function reactivateProfileCascade(
	tx: DbClient,
	authProfileId: number,
	organizationId: string,
	profileKind: AuthProfileKind,
	authData: {
		credentials: Record<string, unknown>;
		metadata: Record<string, unknown>;
	}
): Promise<void> {
	// Only flat bearer-credential kinds (env, oauth_account, …) get their
	// auth_data stored as `secret://` refs. `browser_session` / `interactive`
	// profiles hold structured session state (cookie jars, Baileys creds) that
	// execution passes through verbatim as `sessionState` and never resolves as
	// refs — secret-ref'ing them would both strip their non-string values
	// (normalizeAuthValues keeps only strings) and leave unresolvable refs on
	// the worker. So those kinds pass their session state through unchanged.
	//
	// Secret upsert + profile activation still share one transaction so a
	// partial failure cannot leave a rotated secret without the matching
	// auth_data row (or vice versa).
	const isSessionStateProfile =
		profileKind === "browser_session" || profileKind === "interactive";
	const nextAuthData = isSessionStateProfile
		? authData.credentials
		: await toSecretRefAuthData({
				organizationId,
				authProfileId,
				credentials: authData.credentials,
				db: tx,
			});
	// The HTTP binding and an OAuth app's route are gateway-owned: a worker's
	// metadata can neither replace nor remove them.
	await tx`
      UPDATE auth_profiles
      SET auth_data = ${tx.json(nextAuthData)},
          metadata = (${tx.json(authData.metadata)}::jsonb - 'http' - ${OAUTH_APP_ROUTE_METADATA_KEY}::text)
            || CASE WHEN metadata ? 'http' THEN jsonb_build_object('http', metadata->'http') ELSE '{}'::jsonb END
            || CASE WHEN metadata ? ${OAUTH_APP_ROUTE_METADATA_KEY}::text
              THEN jsonb_build_object(${OAUTH_APP_ROUTE_METADATA_KEY}::text, metadata->(${OAUTH_APP_ROUTE_METADATA_KEY}::text))
              ELSE '{}'::jsonb END,
          status = 'active',
          updated_at = current_timestamp
      WHERE id = ${authProfileId}
    `;
	await tx`
      UPDATE connections
      SET status = 'active', updated_at = current_timestamp
      WHERE auth_profile_id = ${authProfileId}
        AND status = 'pending_auth'
        AND deleted_at IS NULL
    `;
}

/**
 * The profile a finishing run writes back to, locked. Null once the workspace
 * is deleted: its credentials are gone, and the run must not store one again.
 */
async function readCompletionAuthProfile(sql: DbClient, organizationId: string, id: number) {
	if (!(await lockLiveOrganization(sql, organizationId))) return null;
	const rows = (await sql`
    SELECT id, profile_kind, auth_data, slug FROM auth_profiles
    WHERE organization_id = ${organizationId} AND id = ${id}
    FOR UPDATE
  `) as Array<Pick<AuthProfileRow, 'id' | 'profile_kind' | 'auth_data' | 'slug'>>;
	return rows[0] ?? null;
}

/** Lock before feed bookkeeping; persistence uses this same profile snapshot. */
async function readSyncCompletionAuthProfile(
	tx: DbClient,
	req: CompleteRequest,
	connectionId: number | null,
) {
	if (req.status !== "success" || !req.auth_update || !connectionId) return null;
	const connectionRows = (await tx`
        SELECT c.organization_id, c.connector_key, c.auth_profile_id
        FROM connections c
        WHERE c.id = ${connectionId}
        LIMIT 1
      `) as Array<{
		organization_id: string;
		connector_key: string;
		auth_profile_id: number | null;
	}>;
	const connection = connectionRows[0];
	if (connection?.auth_profile_id == null) return null;
	const authProfile = await readCompletionAuthProfile(
		tx,
		connection.organization_id,
		connection.auth_profile_id
	);
	return authProfile ? { connectionId, connection, authProfile } : null;
}

/** Caller owns the run/feed/profile transaction; notifications follow commit. */
async function persistSyncAuthUpdate(
	tx: DbClient,
	req: CompleteRequest,
	auth: Awaited<ReturnType<typeof readSyncCompletionAuthProfile>>,
): Promise<Parameters<typeof notifyBrowserAuthExpired>[0] | undefined> {
	// Persist refreshed browser auth data on the auth profile.
	//
	// Deliberately NOT gated on dry_run: this is credential liveness, not
	// ingested data. Session-state connectors (browser cookies, Baileys creds)
	// rotate their tokens on every real connect — the connector genuinely ran,
	// so discarding the rotation would leave the profile holding invalidated
	// credentials and break the next REAL sync. "Persist nothing" means the
	// workspace's data, never the auth state the run consumed.
	if (req.status === "success" && req.auth_update && auth) {
		const { connectionId, connection, authProfile } = auth;

		if (authProfile?.profile_kind === "browser_session" &&
        (authProfile.auth_data?.mode === 'live' || req.auth_update.mode === 'live')) {
        // Live identity is established only by the gateway's browser probe.
        // A worker completion can neither replace it nor turn a cookie profile into one.
        logger.warn({ run_id: req.run_id }, '[completeWorkerJob] ignored worker update to gateway-owned browser identity');
      } else if (authProfile?.profile_kind === "browser_session") {
			const nextAuthData = {
				...(authProfile.auth_data ?? {}),
				...req.auth_update,
			};
			const nextStatus = (
				await getBrowserSessionReadiness(
					nextAuthData,
					connection.connector_key
				)
			).usable
				? "active"
				: "pending_auth";

			await tx`
            UPDATE auth_profiles
            SET auth_data = ${tx.json(nextAuthData)},
                status = ${nextStatus},
                updated_at = current_timestamp
            WHERE id = ${authProfile.id}
          `;

			// Routine cookie rotations leave active connections alone. Recovery
			// claims only pending_auth rows, so concurrent completions cannot
			// overwrite an operator pause after the first recovery commits.
			if (nextStatus === "active") {
				await tx`
              UPDATE connections
              SET status = 'active', updated_at = current_timestamp
              WHERE auth_profile_id = ${authProfile.id}
                AND status = 'pending_auth'
                AND deleted_at IS NULL
            `;
				return;
			}

			await tx`
            UPDATE connections
            SET status = 'pending_auth', updated_at = current_timestamp
            WHERE auth_profile_id = ${authProfile.id}
              AND deleted_at IS NULL
              AND status <> 'paused'
          `;

			if (nextStatus === "pending_auth") {
				return {
					orgId: connection.organization_id,
					connectionId,
					connectorKey: connection.connector_key,
					authProfile: { slug: authProfile.slug, kind: authProfile.profile_kind },
				};
			}
		} else if (authProfile?.profile_kind === "interactive") {
			// Interactive profiles (e.g. WhatsApp/Baileys) manage their own session
			// tokens. Merge the connector's auth_update into auth_data. A sentinel
			// { creds: null } wipes the profile and forces re-pair.
			const update = (req.auth_update ?? {}) as Record<string, unknown>;
			const wiped = update.creds === null;
			const nextAuthData = wiped
				? {}
				: { ...(authProfile.auth_data ?? {}), ...update };
			const nextStatus = wiped ? "pending_auth" : "active";

			await tx`
          UPDATE auth_profiles
          SET auth_data = ${tx.json(nextAuthData)},
              status = ${nextStatus},
              updated_at = current_timestamp
          WHERE id = ${authProfile.id}
        `;

			if (wiped) {
				await tx`
            UPDATE connections
            SET status = 'pending_auth',
                updated_at = current_timestamp
            WHERE auth_profile_id = ${authProfile.id}
              AND deleted_at IS NULL
              AND status <> 'paused'
          `;
			}
		}
	}
	return undefined;
}

/**
 * POST /api/workers/heartbeat
 *
 * Worker sends periodic heartbeat to indicate it's still processing.
 */
export async function heartbeat(c: Context<{ Bindings: Env }>) {
	try {
		const raw: unknown = await c.req.json();
		const body = raw as HeartbeatRequest;
		const { run_id, worker_id, progress, agent_session } = body;

		const denied = await authorizeRunForWorker(c, run_id, worker_id);
		if (denied) return denied;

		// The streamed fields are bounded by the schema (`TURN_DELTA_MAX_CHARS`,
		// `TURN_TOOL_OUTPUT_MAX_CHARS`) and the bound only holds if it is checked
		// here: a span that fails it is dropped unpublished and unacknowledged, so
		// the worker cannot push an unbounded delta into `thread_response`, and
		// the beat itself still counts — liveness is not the streamed text's
		// problem.
		const wellFormed = Value.Check(HeartbeatRequestSchema, raw);
		if (!wellFormed && (body.turn_delta || body.turn_tool_events)) {
			logger.warn(
				{ runId: run_id, workerId: worker_id },
				"heartbeat carried a malformed or oversize turn payload; dropped",
			);
		}
		const turn_delta = wellFormed ? body.turn_delta : undefined;
		const turn_tool_events = wellFormed ? body.turn_tool_events : undefined;

		// An agent turn rides its streamed reply on the heartbeat it already
		// sends, so the client sees the answer arrive rather than a blank screen
		// for the length of the turn. Best-effort and awaited: the publish is
		// fenced on the same lease the heartbeat below re-asserts, and a failure
		// must never fail the heartbeat itself.
		//
		// The outcome is answered rather than swallowed. The worker holds the
		// text it sent until this ack names its sequence, so an unacknowledged
		// batch is re-sent instead of lost; `undefined` here (the publish threw)
		// deliberately produces no ack.
		const turnDeltaAck = turn_delta
			? await publishTurnDeltaBestEffort(run_id, worker_id, turn_delta, body.turn_credential)
			: undefined;
		// Tool traces ride the same beat. Unlike the liveness signal itself they
		// ARE acknowledged: `turn_tool_ack.received` names how many of the sent
		// traces the server durably stored, and the worker re-sends the rest. A
		// beat that sent no traces acknowledges none — liveness success never
		// retires evidence — and a failed publish yields no ack at all, which is
		// what keeps the worker's queue intact.
		const turnToolAck = turn_tool_events && turn_tool_events.length > 0
			? await publishTurnToolEventsBestEffort(
				run_id,
				worker_id,
				turn_tool_events,
				body.turn_credential
			)
			: undefined;
		const ackBody: Pick<HeartbeatResponse, "turn_delta_ack" | "turn_tool_ack"> =
			turn_delta && turnDeltaAck
				? {
						turn_delta_ack: {
							sequence: turn_delta.sequence,
							published: turnDeltaAck.published,
						},
						...(turnToolAck !== undefined ? { turn_tool_ack: { received: turnToolAck } } : {}),
					}
				: turnToolAck !== undefined
					? { turn_tool_ack: { received: turnToolAck } }
					: {};

		const sql = getDb();
		// Stamped with the reporting worker so poll can only resume an agent
		// session on the device that owns it.
		const agentSessionCheckpoint = agent_session
			? sql`, run_metadata = jsonb_set(
              COALESCE(run_metadata, '{}'::jsonb),
              '{device_agent_session}',
              ${sql.json({
								protocol: agent_session.protocol,
								agent_kind: agent_session.agent_kind,
								session_id: agent_session.session_id,
								worker_id,
								updated_at: new Date().toISOString(),
							})}::jsonb,
              true
            )`
			: sql``;

		// `authorizeRunForWorker` already checked both of these, but it read the
		// row in a separate statement. This write is not idempotent — it stamps
		// `device_agent_session` with the reporting worker — so a run cancelled or
		// re-claimed in the gap would get another device's session pinned onto it
		// and poll would resume it on the wrong machine. Re-assert the lease in
		// the UPDATE itself; the 409 below is the same body and status
		// `authorizeRunForWorker` returns for the same condition, so it is not a
		// new outcome for the worker to handle.
		const updateHeartbeat = (tx: typeof sql, nonNative: boolean) => tx<{ id: number; run_type: string }>`
      UPDATE runs SET last_heartbeat_at = current_timestamp,
        items_collected = COALESCE(${progress?.items_collected_so_far ?? null}, items_collected)${agentSessionCheckpoint}
      WHERE id = ${run_id} AND (${!nonNative} OR run_type <> 'agent_turn')
        ${runLeaseFence(tx, worker_id)} RETURNING id, run_type
    `;
		let updated: Array<{ id: number; run_type: string }> = await updateHeartbeat(sql, true);
		let steer: NonNullable<HeartbeatResponse['steer']> = [];
		let cancelRequested = false;
		if (!updated.length) {
			({ updated, steer, cancelRequested } = await sql.begin(async (tx) => {
				const nativeRun = await lockAgentTurnRun(tx, run_id);
				// The reaper can rotate the credential after request admission. Check
				// while holding its row lock, before writes or steering this attempt.
				const current = nativeRun && !isStaleAgentTurnReport(nativeRun, body.turn_credential);
				const updated = current ? await updateHeartbeat(tx, false) : [];
				if (updated.length > 0 && nativeRun) await recordAgentTurnCredentialProven(tx, nativeRun, body.turn_credential);
				const owned = updated.length > 0 && nativeRun;
				const cancelRequested = !!owned && !!nativeRun.run_metadata?.cancel_requested_at;
				return { updated, cancelRequested, steer: owned && !cancelRequested ? await pendingAgentTurnInputs(tx, nativeRun) : [] };
			}));
		}
		// A heartbeat is the isolate lane's liveness signal, so it must refresh the
		// TURN marker too, not just `runs.last_heartbeat_at`. There are two
		// independent deadlines: the run reaper reads the heartbeat column, while
		// the marker carries its own `run_at`. Refreshing only the column let any
		// turn outliving that marker's deadline collect a spurious
		// WORKER_UNRESPONSIVE mid-flight, while it was still working.
		// `extendTurnDeadlines` never throws and skips a provider-failed turn, so a
		// wedged run still lapses into the backstop.
		if (updated.some((row) => row.run_type === 'agent_turn')) {
			void extendHeartbeatedTurnMarker(run_id, body.turn_credential);
			// A beat carrying neither text nor a tool trace is the SILENT case —
			// thinking, or a tool still running. That is most of a long turn, and
			// with no signal at all it looks exactly like a dead worker to the
			// client. Emit the liveness status here, where the run type is already
			// known, so no other lane pays a query for it. `void` for the same
			// reason as the marker extension: it must not delay the beat's reply.
			//
			// Read off the RAW body, not the sanitized fields above: a beat whose
			// payload was dropped as malformed/oversize DID carry something, and
			// the contract for that beat is that it publishes nothing at all.
			const beatWasSilent =
				body.turn_delta === undefined && body.turn_tool_events === undefined;
			if (beatWasSilent) {
				void publishTurnStatusBestEffort(run_id, worker_id, body.turn_credential);
			}
		}
		if (updated.length === 0) {
			// The fence requires `status = 'running'`, so a cancelled run fails it
			// exactly like a lost lease does. The agent-turn lane has to tell those
			// apart: on a cancel it still owns the run and stops the model rather
			// than spending the rest of the turn; on a lost lease another worker
			// owns it and this one must touch nothing. Re-read on ownership alone
			// to say which. Every OTHER lane keeps the 409: the automation CLI
			// daemon and the Chrome heartbeat detect a cancel only through a
			// non-2xx, so a 200 here would leave their runs going.
			const [owned] = (await sql`
        SELECT status, run_type FROM runs
        WHERE id = ${run_id}
          ${runOwnerFence(sql, worker_id)}
        LIMIT 1
      `) as unknown as Array<{ status: string; run_type: string } | undefined>;
			if (owned?.status === 'cancelled' && owned.run_type === 'agent_turn') {
				return c.json<HeartbeatResponse>({
					continue: false,
					stop_reason: 'cancelled',
				});
			}
			return c.json({ error: 'Run is not in progress' }, 409);
		}

		if (updated[0].run_type !== 'agent_turn') {
			return c.json<HeartbeatResponse>({ continue: true, ...ackBody });
		}

		if (cancelRequested) {
			return c.json<HeartbeatResponse>({ continue: false, stop_reason: 'cancelled' });
		}

		return c.json<HeartbeatResponse>({
			continue: true,
			...ackBody,
			...(steer.length > 0 ? { steer } : {}),
		});
	} catch (err: unknown) {
		throw routeFailure(c, c.json({ error: errorMessage(err) }, 500), err);
	}
}

/**
 * Byte bound on a connector-supplied origin_id. events indexes origin_id in
 * btrees ((connection_id, origin_id, created_at), (organization_id,
 * origin_id), the webhook dedupe key), whose row limit is 2704 bytes; a longer
 * incompressible key makes the INSERT throw mid-page. 2048 leaves room for the
 * other key columns and tuple header.
 */
export const MAX_ORIGIN_ID_BYTES = 2048;

/** Where one connector page lands: a sync run's feed, or a live provider record. */
interface ConnectorIngestTarget {
	/** The sync run that produced the page (lease fence, `events.run_id`); null for a live record. */
	runId: number | null;
	workerId: string | null;
	organizationId: string;
	connectionId: number | null;
	connectorKey: string;
	feedId: number | null;
	feedKey: string | null;
	entityIds: number[];
	dryRun: boolean;
	/** Verified delivery's feed snapshot: fenced at commit; activation skips the prior-poll gate. */
	liveRecord?: { feedKey: string; config: Record<string, unknown> | null };
	browserRun?: boolean;
	browserSourceOriginIds?: WeakMap<object, string>;
}

type ConnectorIngestOutcome =
	| { status: "rejected"; rejectedItems: Array<{ id: string; semantic_type?: string; errors: string[] }> }
	| { status: "unavailable" }
	| { status: "committed"; totalItems: number; dryPreview: Array<Record<string, unknown>> };

/**
 * Validate, attribute, store and activate one connector page in the feed-page
 * transaction. Shared by worker-streamed sync pages and live `record` webhook
 * deliveries, so both land through the same attribution and activation path.
 */
export async function ingestConnectorItems(
	sql: DbClient,
	target: ConnectorIngestTarget,
	items: StreamBatch["items"],
	checkpoint: Record<string, unknown> | null,
): Promise<ConnectorIngestOutcome> {
	// Only a sync run owns a checkpoint. A live record never moves the feed's
	// poll state, so a page without a run cannot carry one.
	if (checkpoint !== null && (target.runId === null || target.liveRecord !== undefined)) {
		throw new Error("A connector page without a sync run cannot carry a checkpoint");
	}
	const entityIds = target.entityIds;
	// A dry run executes the connector for real — same code, same credentials,
	// same validation, the same INSERTs — and then throws the writes away by
	// rolling back. Read from the run row rather than the request so a worker
	// cannot elect to skip writes, and so any replica handling this callback
	// reaches the same decision.
	//
	// Why rollback rather than a guard on each write. The set of things a dry
	// run must NOT do is open-ended — it grows every time anyone adds a write
	// to this path, and nothing makes them notice. The set it must KEEP is
	// closed: the preview, and that's it. So the code enumerates the closed
	// set and lets the transaction cover the open one. A write added below
	// tomorrow is rolled back without anyone remembering this feature exists.
	//
	// The bonus is the point of the feature: because the real INSERTs actually
	// run, a dry run answers "would this sync work?" honestly. A constraint
	// violation, a bad enum or a NOT NULL surfaces exactly as it would on the
	// real path. Skipping the insert would have reported success on data that
	// could never land.
	//
	// What rollback does NOT cover is anything that leaves Postgres, and those
	// are guarded individually below (marked ESCAPES THE TX). That is a
	// mechanically checkable category — "does this call escape the tx?" — not
	// a list someone has to keep in their head.
	const isDry = target.dryRun;
	const dryPreview: Array<Record<string, unknown>> = [];

	// Validate the connector-authored payload before attribution adds any
	// server-owned identity projection keys. Besides making strict
	// additionalProperties:false schemas compatible with tenant scope, this
	// keeps a rejected event from creating or accreting an entity that will
	// never have a corresponding durable event.
	const rejectedItems: Array<{
		id: string;
		semantic_type?: string;
		errors: string[];
	}> = [];
	for (const item of items) {
		const originIdBytes = Buffer.byteLength(item.id, "utf8");
		if (originIdBytes > MAX_ORIGIN_ID_BYTES) {
			rejectedItems.push({
				id: item.id,
				errors: [
					`origin_id is ${originIdBytes} bytes, which exceeds ${MAX_ORIGIN_ID_BYTES} bytes; the connector must emit a bounded source id (e.g. a digest of a long URL).`,
				],
			});
			continue;
		}
		const itemOriginType = item.origin_type ?? null;
		const itemSemanticType = item.semantic_type ?? itemOriginType ?? "content";
		const validationType = itemOriginType ?? itemSemanticType;
		if (validationType && target.feedKey) {
			const kindResult = await validateConnectorEventSemanticType(
				validationType,
				item.metadata as Record<string, unknown> | undefined,
				target.connectorKey,
				target.feedKey,
				target.organizationId
			);
			if (!kindResult.valid) {
				logger.warn(
					{
						run_id: target.runId,
						item_id: target.browserRun ? "[browser-item]" : item.id,
						semantic_type: validationType,
						errors: kindResult.errors,
					},
					"Connector event semantic type validation failed — rejecting event"
				);
				rejectedItems.push({
					id: item.id,
					semantic_type: validationType,
					errors: kindResult.errors,
				});
			}
		}
	}

	// Any rejection fails the WHOLE batch before a single event write or
	// checkpoint advance. Splitting the batch (ingest the valid items,
	// report the rejected ones) looks friendlier but is the silent
	// data-loss path: the cursor the worker commits next describes the
	// page as consumed, so the rejected items are never offered again
	// even after the connector is fixed. A failed batch advances nothing;
	// the run fails loudly with rejected_items on the response, the
	// author fixes the reported validation errors, and the next sync
	// re-collects the page in full.
	if (rejectedItems.length > 0) return { status: "rejected", rejectedItems };

	// ESCAPES THE TX: inline attachments are published to the artifact store
	// before the page transaction opens, because nothing that leaves Postgres
	// may run inside it (see connectors/feed-page-commit.ts). Each item keeps
	// the ids it published so the ones no stored row references are reclaimed
	// below — all of them if the page does not commit.
	const stagedItems: Array<{
		item: (typeof items)[number];
		sourceOriginId: string | undefined;
		pendingTranscriptions: Awaited<
			ReturnType<typeof materializeInlineAttachments>
		>["pendingTranscriptions"];
		publishedArtifactIds: string[];
	}> = [];
	try {
		for (const acceptedItem of items) {
			const sourceOriginId = target.browserSourceOriginIds?.get(acceptedItem);
			if (isDry) {
				stagedItems.push({
					item: acceptedItem,
					sourceOriginId,
					pendingTranscriptions: [],
					publishedArtifactIds: [],
				});
				continue;
			}
			const materialized = await materializeInlineAttachments(
				[acceptedItem],
				() =>
					eventArtifactBinding({
						organizationId: target.organizationId,
						connectionId: target.connectionId,
						feedId: target.feedId,
						originId: acceptedItem.id,
					})
			);
			stagedItems.push({
				item: materialized.items[0] as typeof acceptedItem,
				sourceOriginId,
				pendingTranscriptions: materialized.pendingTranscriptions,
				publishedArtifactIds: materialized.publishedArtifactIds,
			});
		}
	} catch (err) {
		await deleteMaterializedArtifacts(
			stagedItems.flatMap((staged) => staged.publishedArtifactIds)
		);
		throw err;
	}

	// The page: every event, its attribution and Automation activation rows,
	// and the checkpoint, written in the one transaction that also holds the
	// run's lease (feed-page-commit.ts). State is local to one call because a
	// deadlock victim runs it again from the start.
	let connectionRetried = false;
	// Set once writePage has returned inside the transaction. After that only
	// COMMIT is left, and a connection drop there may have landed the commit,
	// so replaying the page would see every row as unchanged and then delete
	// the artifacts the committed rows reference.
	let pageWritten = false;
	const writePage = async (db: DbClient) => {
		dryPreview.length = 0;
		let totalItems = 0;
		const activations: AutomationActivationResult[] = [];
		const pendingTranscriptions: Parameters<
			typeof triggerAudioTranscriptions
		>[1] = [];
		const referencedArtifactIds = new Set<string>();

		// Resolve or create entities declared via eventKinds[kind].attributions
		// before inserting events. One query per (entityType, matchField) per
		// batch — cheap compared to the per-event inserts that follow.
		//
		// Runs on a dry run too, against `db`: it creates entity rows, and those
		// roll back with everything else. Running it is what makes the inserts
		// below realistic — events carry the entity ids it resolves.
		const appliedAttributions = await applyEventAttributions(
			{
				connectorKey: target.connectorKey,
				connectionId: target.connectionId,
				feedKey: target.feedKey,
				orgId: target.organizationId,
				items: stagedItems.map((staged) => staged.item),
			},
			db
		);

		// Platform-derived Automation activation: loaded once per batch, shared
		// by every item. A connector that still attaches `automation_signals`
		// (legacy) wins for those items. Loading is part of durable delivery:
		// failure aborts the batch so a retry cannot persist an event without
		// its matching Automation run.
		let deriveContext: ConnectorDeriveFeedContext | null = null;
		if (
			target.feedId != null &&
			target.feedKey &&
			stagedItems.some(
				(staged) => (staged.item.automation_signals?.length ?? 0) === 0
			)
		) {
			deriveContext = await loadConnectorDeriveFeedContext(
				{
					organizationId: target.organizationId,
					connectorKey: target.connectorKey,
					feedKey: target.feedKey,
					feedId: target.feedId,
					liveRecord: target.liveRecord !== undefined,
				},
				db
			);
		}

		for (const [itemIndex, staged] of stagedItems.entries()) {
			const { item, sourceOriginId } = staged;
			try {
				const itemOriginType = item.origin_type ?? null;
				const itemSemanticType =
					item.semantic_type ?? itemOriginType ?? "content";

				// An item with neither text nor a title is still a source record —
				// its content can live wholly in payload_data. It is stored like
				// any other: skipping it while the page's checkpoint advanced past
				// it lost it for good.
				const inserted = await insertEvent(
					{
						entityIds: [...new Set([
							...entityIds,
							...(appliedAttributions.entityIdsByItem.get(itemIndex) ?? []),
						])],
						organizationId: target.organizationId,
						originId: item.id,
						title: item.title,
						payloadType: item.payload_type,
						content: item.payload_text,
						payloadData: item.payload_data,
						attachments: item.attachments,
						authorName: item.author_name,
						sourceUrl: item.source_url,
						occurredAt: item.occurred_at,
						score: item.score,
						embedding: item.embedding,
						embeddingModel: item.embedding_model,
						metadata: item.metadata as Record<string, unknown> | undefined,
						semanticType: itemSemanticType,
						originType: itemOriginType,
						connectorKey: target.connectorKey,
						connectionId: target.connectionId,
						feedKey: target.feedKey,
						feedId: target.feedId,
						runId: target.runId,
						parentOriginId: item.origin_parent_id,
					},
					{
						onConflictUpdate: true,
						// applyEventAttributions scrubbed connector input and rebuilt
						// these reserved fields from identities in the transaction above.
						trustedIdentityScopeProjections: true,
						sourceOriginId,
						// The page transaction. insertEvent takes the item's dedup lock
						// inside it (already held — lockFeedPage took every identity
						// in key order), so concurrent ingests of the same
						// (connection_id, origin_id) still serialize across replicas.
						sql: db,
						afterPersist: async (persisted, tx) => {
							// Keyed by `origin_type`, like attribution rules. A declaration
							// naming an endpoint the item never mentioned is omitted below,
							// and an empty desired set means this source no longer asserts
							// the edge. An endpoint the item DID mention but that failed to
							// resolve is handled separately — see below.
							const relationshipDeclarations = itemOriginType
								? (appliedAttributions.relationshipsByKind[itemOriginType] ??
									[])
								: [];
							if (
								relationshipDeclarations.length > 0 &&
								target.connectionId == null
							) {
								throw new Error(
									"Connector-declared relationships require a source connection"
								);
							}
							if (target.connectionId != null) {
								const named =
									appliedAttributions.namedEntityIdsByItem.get(itemIndex) ??
									new Map<string, number>();
								const unresolved =
									appliedAttributions.unresolvedNamedAttributionsByItem.get(
										itemIndex
									) ?? new Set<string>();
								const hasUnresolvedRelationshipEndpoint =
									relationshipDeclarations.some(
										(declaration) =>
											unresolved.has(declaration.from) ||
											unresolved.has(declaration.to)
									);
								// A named endpoint that the item asserted but that resolved to
								// nothing (ambiguous merge candidate, create declined) is a
								// transient read failure, not a withdrawal. Reconciliation is
								// all-or-nothing per source item because the claim key covers the
								// item's whole edge set: partially reconciling would retract the
								// unreadable edge. Hold every edge until the next sync reads the
								// item completely.
								if (hasUnresolvedRelationshipEndpoint) {
									logger.warn(
										{
											organizationId: target.organizationId,
											connectionId: target.connectionId,
											originId: persisted.origin_id,
											unresolvedAttributions: [...unresolved],
										},
										"Connector relationship reconciliation skipped because an endpoint attribution did not resolve"
									);
								} else {
									await reconcileConnectorRelationshipClaims(tx, {
										organizationId: target.organizationId,
										connectionId: target.connectionId,
										originId: persisted.origin_id,
										desired: relationshipDeclarations.flatMap((declaration) => {
											const fromEntityId = named.get(declaration.from);
											const toEntityId = named.get(declaration.to);
											return fromEntityId === undefined ||
												toEntityId === undefined
												? []
												: [{ declaration, fromEntityId, toEntityId }];
										}),
									});
								}
							}
							const drafts = item.automation_signals ?? [];
							if (drafts.length > 0) {
								for (const [draftIndex, draft] of drafts.entries()) {
									const signal = materializeConnectorAutomationSignal({
										draft,
										change: persisted.change,
										connectorKey: target.connectorKey,
										connectionId: target.connectionId,
										deliveryId: `${target.runId === null ? "record" : `sync:${target.runId}`}:event:${persisted.id}:${draftIndex}`,
									});
									if (!signal) continue;
									activations.push(
										...(await activateAutomationSignal({
											organizationId: target.organizationId,
											signal,
											db: tx,
										}))
									);
								}
							} else if (deriveContext) {
								const derived = deriveConnectorActivationSignals(
									deriveContext,
									{
										connectionId: target.connectionId,
										originId: item.id,
										kind: itemOriginType ?? itemSemanticType,
										title: item.title ?? null,
										payloadText: item.payload_text ?? null,
										sourceUrl: item.source_url ?? null,
										occurredAt: item.occurred_at ?? null,
										previousOccurredAt: persisted.previous_occurred_at,
										metadata: item.metadata as
											| Record<string, unknown>
											| undefined,
									},
									persisted.change,
									persisted.id
								);
								for (const signal of derived) {
									activations.push(
										...(await activateAutomationSignal({
											organizationId: target.organizationId,
											signal,
											db: tx,
										}))
									);
								}
							}
						},
					}
				);
				// `unchanged` reuses the pre-existing row, which still points at the
				// artifacts published by an earlier sync — the ones we just published
				// were never referenced by any row, so they are reclaimed after
				// commit. `state_updated` reconciles counters on the existing row and
				// leaves `attachments` untouched, so it reuses the earlier sync's
				// artifacts exactly as `unchanged` does.
				if (
					inserted.change !== "unchanged" &&
					inserted.change !== "state_updated"
				) {
					for (const id of staged.publishedArtifactIds) {
						referencedArtifactIds.add(id);
					}
					const transcriptionConnectionId = target.connectionId;
					if (transcriptionConnectionId != null) {
						pendingTranscriptions.push(
							...staged.pendingTranscriptions.map((job) => ({
								...job,
								originId: inserted.origin_id,
								baseEventId: inserted.id,
								connectionId: transcriptionConnectionId,
								title: inserted.title,
							}))
						);
					} else if (staged.pendingTranscriptions.length > 0) {
						logger.warn(
							{ run_id: target.runId },
							"[stream] Audio transcription skipped — source connection missing"
						);
					}
				}
				totalItems++;
				// Captured after a successful insert, so the preview describes rows
				// that really did land (and would land again on a real sync) rather
				// than rows we merely hoped would.
				if (isDry && dryPreview.length < DRY_RUN_PREVIEW_LIMIT) {
					dryPreview.push({
						origin_id: item.id,
						title: item.title,
						semantic_type: itemSemanticType,
						payload_type: item.payload_type,
						occurred_at: item.occurred_at,
						author_name: item.author_name,
						source_url: item.source_url,
						// Bounded: a preview is for eyeballing shape, and some
						// connectors emit very large bodies.
						content_preview:
							typeof item.payload_text === "string"
								? item.payload_text.slice(0, DRY_RUN_CONTENT_CHARS)
								: null,
						attachment_count: item.attachments?.length ?? 0,
					});
				}
			} catch (err) {
				// The first connection failure is retried with a fresh page transaction.
				if (!connectionRetried && isTransientDbError(err)) throw err;
				logger.error(
					{
						run_id: target.runId,
						origin_id: item.id,
						sanitized: target.browserRun,
						err: target.browserRun ? sanitizeBrowserText(errorMessage(err)) : err,
					},
					"[stream] Insert failed for item"
				);
				throw err;
			}
		}

		// Source acknowledgments advance only on successful completion; streaming
		// checkpoints must preserve the last committed acknowledgment.
		// Update feed + run checkpoint if provided (so mid-run state like QR
		// codes surface in UI via recent_runs[0].checkpoint before the run
		// completes). No dry-run guard: on a dry run these write to the tx and
		// vanish with it, which is exactly right — advancing the feed checkpoint
		// would silently change what the NEXT real sync collects, making the
		// rows this run previewed unreachable.
		if (checkpoint) {
			if (target.feedId) {
				await db`
      UPDATE feeds
      SET checkpoint = (${db.json(checkpoint)}::jsonb - 'source_ack') ||
          CASE WHEN checkpoint ? 'source_ack' THEN jsonb_build_object('source_ack', checkpoint->'source_ack') ELSE '{}'::jsonb END,
          updated_at = current_timestamp
      WHERE id = ${target.feedId}
    `;
			}
			await db`
      UPDATE runs
      SET checkpoint = ${db.json(checkpoint)}
      WHERE id = ${target.runId}
    `;
		}

		return {
			totalItems,
			activations,
			pendingTranscriptions,
			referencedArtifactIds,
		};
	};
	const writePageTracked = async (db: DbClient) => {
		pageWritten = false;
		const written = await writePage(db);
		pageWritten = true;
		return written;
	};

	const page = {
		runId: target.runId,
		workerId: target.workerId,
		organizationId: target.organizationId,
		connectionId: target.connectionId,
		feedId: target.feedId,
		originIds: stagedItems.map((staged) => staged.item.id),
		liveRecord: target.liveRecord,
	};

	// The real path commits the page. The dry path runs the same closure
	// under the same locks and then rolls back unconditionally. postgres.js
	// rolls back when the `begin` callback throws, so the throw IS the
	// mechanism — a sentinel, not an error condition. Catching only that exact
	// object means a genuine failure inside the batch still propagates to the
	// 500 handler below instead of being swallowed as "rolled back fine".
	const DRY_RUN_ROLLBACK = Symbol("dry-run-rollback");
	let outcome: Awaited<ReturnType<typeof writePage>> | null = null;
	try {
		for (;;) {
			try {
				if (isDry) {
					try {
						await sql.begin(async (tx) => {
							await lockFeedPage(tx, page);
							outcome = await writePageTracked(tx);
							throw DRY_RUN_ROLLBACK;
						});
					} catch (err) {
						if (err !== DRY_RUN_ROLLBACK) throw err;
					}
				} else {
					outcome = await withFeedPageTransaction(sql, page, writePageTracked);
				}
				break;
			} catch (err) {
				if (connectionRetried || pageWritten || !isTransientDbError(err)) {
					throw err;
				}
				// Retry the whole page once on a fresh connection. withDbRetry
				// allows two retries; external effects still wait for commit.
				connectionRetried = true;
				noteDbConnRetry("stream.page", 1, err as Error);
			}
		}
	} catch (err) {
		// Once writePage has returned, a failure (a connection drop during COMMIT)
		// is ambiguous: the page may be durable and reference these artifacts.
		// Deleting them would silently destroy committed data, so keep them. A
		// leaked orphan is recoverable; a deleted referenced artifact is not.
		if (isDry || !pageWritten) {
			await deleteMaterializedArtifacts(
				stagedItems.flatMap((staged) => staged.publishedArtifactIds)
			);
		}
		if (err instanceof FeedPageUnavailableError) {
			// Reaped, cancelled or re-claimed after this request was authorized.
			// A deleted feed/connection reaches the same fence. Nothing was written.
			return { status: "unavailable" };
		}
		throw err;
	}
	// Unreachable: the page either assigns `outcome` or throws (and a throw
	// that is not the rollback sentinel is rethrown above). Asserted rather
	// than defaulted to {totalItems: 0} — TypeScript cannot see the assignment
	// through the transaction closure, and a silent zero here would report
	// "ingested nothing" for a batch that may well have ingested plenty.
	if (outcome === null) {
		throw new Error("[stream] batch completed without an outcome");
	}
	const committed = outcome as Awaited<ReturnType<typeof writePage>>;
	const { totalItems } = committed;

	if (!isDry) {
		// ESCAPES-THE-TX effects run only after the page is durable, never on a
		// transaction retry.
		await deleteMaterializedArtifacts(
			stagedItems
				.flatMap((staged) => staged.publishedArtifactIds)
				.filter((id) => !committed.referencedArtifactIds.has(id))
		);
		// Dispatches real Automation runs to the worker fleet; their activation
		// rows committed with the page.
		await dispatchAutomationRunsBestEffort(committed.activations);
		// Transcription is an external, paid API call, fired detached.
		triggerAudioTranscriptions(
			target.organizationId,
			committed.pendingTranscriptions
		);
	}

	return { status: "committed", totalItems, dryPreview };
}

/**
 * POST /api/workers/stream
 *
 * Worker streams content batch for a sync run.
 */
export async function streamContent(c: Context<{ Bindings: Env }>) {
	let browserRun = false;
	const browserSourceOriginIds = new WeakMap<object, string>();
	try {
		let batch = await c.req.json<StreamBatch>();

		// Connector-supplied checkpoints (feed cursors, browser
		// scrapes) can carry stray NUL (0x00), which Postgres rejects when written
		// to the jsonb checkpoint column (unsupported Unicode escape sequence).
		// Item payloads go through insertEvent which already sanitizes; the
		// checkpoint writes below are raw sql.json, so strip it here.
		if (batch.checkpoint) {
			batch.checkpoint = toPgTextDeep(batch.checkpoint) as Record<
				string,
				unknown
			>;
		}

		const denied = await authorizeRunForWorker(
			c,
			batch.run_id,
			batch.worker_id
		);
		if (denied) return denied;

		// The worker is an external writer; TypeScript cannot constrain a wire
		// payload. Validate the declared fields and format before committing any
		// item or advancing the feed checkpoint.
		for (const item of batch.items) {
			if (
				Object.keys(item).some((key) => !Object.hasOwn(ContentItemSchema.properties, key)) ||
				(item.payload_type !== undefined &&
					!Value.Check(ContentItemSchema.properties.payload_type, item.payload_type))
			) {
				return c.json({ error: "Content item fields or payload format are outside the worker contract" }, 422);
			}
		}

		const sql = getDb();

		// Look up run details for event columns
		const runRows = (await sql`
    SELECT r.feed_id, r.connection_id, r.connector_key, r.organization_id,
           r.dry_run, r.claimed_by,
           f.feed_key, f.entity_ids
    FROM runs r
    LEFT JOIN feeds f ON f.id = r.feed_id
    WHERE r.id = ${batch.run_id}
  `) as unknown as Array<{
			feed_id: number | null;
			connection_id: number | null;
			connector_key: string;
			organization_id: string;
			dry_run: boolean;
			claimed_by: string | null;
			feed_key: string | null;
			entity_ids: number[] | null;
		}>;

		if (runRows.length === 0) {
			return c.json({ error: "Run not found" }, 404);
		}

		const run = runRows[0];
		if (browserProfileForKey(run.connector_key)) {
			return c.json({ error: "Browser profile runs cannot stream sync content" }, 409);
		}
		const entityIds = parsePgNumberArray(run.entity_ids);
		browserRun = isBrowserConnectorKey(run.connector_key);
		if (browserRun) {
			batch = {
				...batch,
				items: batch.items.map((item) => {
					const sanitized = sanitizeBrowserIngestionFields({
						originId: item.id,
						parentOriginId: item.origin_parent_id,
						title: item.title,
						content: item.payload_text,
						sourceUrl: item.source_url,
						payloadData: item.payload_data,
						attachments: item.attachments,
						metadata: item.metadata,
					});
					const next = {
						...item,
						id: sanitized.originId ?? item.id,
						origin_parent_id: sanitized.parentOriginId,
						title: sanitized.title,
						payload_text: sanitized.content ?? item.payload_text,
						source_url: sanitized.sourceUrl,
						payload_data: sanitized.payloadData,
						attachments: sanitized.attachments,
						metadata: sanitized.metadata,
						automation_signals: sanitizeBrowserPayload(item.automation_signals),
						embedding: undefined,
					};
					if (next.id !== item.id) browserSourceOriginIds.set(next, item.id);
					return next;
				}),
				checkpoint: sanitizeBrowserPayload(batch.checkpoint),
			};
		}

		const ingested = await ingestConnectorItems(
			sql,
			{
				runId: batch.run_id,
				workerId: batch.worker_id || null,
				organizationId: run.organization_id,
				connectionId: run.connection_id,
				connectorKey: run.connector_key,
				feedId: run.feed_id,
				feedKey: run.feed_key,
				entityIds,
				dryRun: run.dry_run === true,
				browserRun,
				browserSourceOriginIds,
			},
			batch.items,
			batch.checkpoint ?? null,
		);
		if (ingested.status === "unavailable") {
			// Same answer the authorization gate gives a run it already lost.
			return c.json({ error: "Run is not in progress" }, 409);
		}
		const isDry = run.dry_run === true;
		if (ingested.status === "rejected") {
			const { rejectedItems } = ingested;
			// Workers truncate HTTP bodies (Chrome at 200 characters), before the
			// rejected_items details. Keep the diagnosis where it is still complete;
			// failed completion carries this same error into the feed's last_error.
			const compact = (value: string, limit: number) =>
				toPgText(browserRun ? sanitizeBrowserText(value) ?? "" : value)
					.replace(/\s+/g, " ")
					.trim().slice(0, limit);
			const details = rejectedItems.slice(0, 5).map(({ id, errors }) =>
				// Metadata errors start with a heading, then the first AJV reason.
				// The full Expected schema comes last and is deliberately omitted.
				`${compact(id, 80)}: ${compact(errors.slice(0, 2).join(" "), 240)}`
			);
			const message = `422 batch_rejected: ${details.join("; ")}${
				rejectedItems.length > 5 ? `; +${rejectedItems.length - 5} more rejected items` : ""
			}`;
			const recorded = await sql`
      UPDATE runs SET error_message = ${message}
      WHERE id = ${batch.run_id}
        ${batch.worker_id
					? runLeaseFence(sql, batch.worker_id)
					: sql`AND status = 'running' ${runOwnerFence(sql, run.claimed_by)}`}
      RETURNING id
    `;
			if (recorded.length === 0) {
				return c.json({ error: "Run is not in progress" }, 409);
			}
			// Non-2xx: the worker must fail the run, not report the offered item
			// count as collected. No event was written and no checkpoint moved, so
			// a corrected connector re-collects this page on its next sync.
			return c.json(
				{
					error: "batch_rejected",
					error_description:
						"One or more offered items failed validation; the whole batch was rejected, nothing was ingested and no checkpoint was advanced. Fix the reported item validation errors in the connector and re-sync.",
					rejected_items: rejectedItems,
				},
				422
			);
		}

		const { totalItems, dryPreview } = ingested;

		if (isDry) {
			// Written AFTER the rollback, on the singleton — this is the one thing a
			// dry run keeps, so it must not be inside the transaction it discards.
			// Accumulates across batches: a sync streams many, and the preview should
			// describe the whole run rather than only its last chunk. The per-batch
			// JS cap only bounds one request's payload, so the stored array is
			// re-capped here — without the ordinality slice a long sync would grow
			// the preview by up to DRY_RUN_PREVIEW_LIMIT per batch, unbounded.
			// `total` counts everything that would have been ingested even past the
			// cap, so the number stays honest when `items` is truncated.
			await sql`
      UPDATE runs
      SET dry_run_preview = jsonb_build_object(
            'items',
            (SELECT COALESCE(jsonb_agg(e.value ORDER BY e.ord), '[]'::jsonb)
             FROM jsonb_array_elements(
               COALESCE(dry_run_preview -> 'items', '[]'::jsonb)
                 || ${sql.json(dryPreview)}::jsonb
             ) WITH ORDINALITY AS e(value, ord)
             WHERE e.ord <= ${DRY_RUN_PREVIEW_LIMIT}),
            'total',
            COALESCE((dry_run_preview ->> 'total')::int, 0) + ${totalItems},
            'truncated',
            LEAST(
              jsonb_array_length(
                COALESCE(dry_run_preview -> 'items', '[]'::jsonb)
                  || ${sql.json(dryPreview)}::jsonb
              ),
              ${DRY_RUN_PREVIEW_LIMIT}
            ) < COALESCE((dry_run_preview ->> 'total')::int, 0) + ${totalItems}
          )
      WHERE id = ${batch.run_id}
    `;
		}

		return c.json({
			batches_received: 1,
			total_items: totalItems,
			...(isDry && { dry_run: true }),
		});
	} catch (err: unknown) {
		const rawMessage = errorMessage(err);
		const rawStack = err instanceof Error ? err.stack : undefined;
		const message = browserRun ? sanitizeBrowserText(rawMessage) : rawMessage;
		const stack = browserRun ? sanitizeBrowserText(rawStack) : rawStack;
		// A browser run's text can carry page content; only the sanitized copy is reported.
		const cause = browserRun ? { ...redactedFailure(err), message, ...(stack ? { stack } : {}) } : err;
		throw routeFailure(c, c.json({ error: message, stack }, 500), cause, "[stream] Error");
	}
}

/**
 * POST /api/workers/complete
 *
 * Worker signals sync run completion (success or failure).
 */
export async function completeWorkerJob(c: Context<{ Bindings: Env }>) {
	try {
		const req = await c.req.json<CompleteRequest>();

		// Strip NUL (0x00) from connector- and worker-supplied payloads before they
		// hit Postgres (see streamContent). The final checkpoint and refreshed
		// browser auth_update are written via raw sql.json below; output_tail is
		// the raw subprocess stdout tail and error_message its failure text, so
		// both carry whatever bytes the OS shell emitted.
		if (req.checkpoint) {
			req.checkpoint = toPgTextDeep(req.checkpoint) as Record<string, unknown>;
		}
		if (req.checkpoint?.source_ack != null && !Value.Check(FeedSourceAckSchema, req.checkpoint.source_ack)) {
			return c.json({ error: "Invalid source acknowledgment checkpoint" }, 400);
		}
		if (req.auth_update) {
			req.auth_update = toPgTextDeep(req.auth_update) as Record<
				string,
				unknown
			>;
		}
		if (req.error_message) req.error_message = toPgText(req.error_message);
		const dependencyUnavailable =
			req.status === "failed"
				? parseDependencyUnavailableError(req.error_message)
				: null;
		if (dependencyUnavailable) req.error_message = dependencyUnavailable.message;
		// The failure's typed code: a dependency marker's, else the worker's.
		const failureCode =
			req.status === "failed"
				? (dependencyUnavailable?.code ?? toToolErrorCode(req.error_code) ?? null)
				: null;
		if (req.output_tail) req.output_tail = toPgText(req.output_tail);

		const denied = await authorizeRunForWorker(c, req.run_id, req.worker_id);
		if (denied) return denied;

		const sql = getDb();
		// The lane that owns its own completion route, resolved in ONE
		// primary-key read alongside the browser/source-read flags below: this
		// runs on every generic completion, so each extra round trip is paid by
		// every connector run.
		const { profile, browser: isBrowserRun, agentTurn: isAgentTurn } = await readRunCompletionFlags(sql, req.run_id);
		if (profile) {
			return c.json({ error: "Browser profile runs must use the complete-action endpoint" }, 409);
		}
		if (isAgentTurn) {
			// An agent turn carries a transcript and a reply; finalizing it with
			// sync semantics would drop both and mark the turn done. Refuse, leave
			// the run in progress, and let the lane's own endpoint (or the
			// stale-run reaper) terminalize it.
			return c.json(
				{ error: "Agent turn runs must use the complete-agent-turn endpoint" },
				409
			);
		}
		if (isBrowserRun) {
			req.error_message = sanitizeBrowserText(req.error_message) ?? undefined;
			req.output_tail = sanitizeBrowserText(req.output_tail) ?? undefined;
			req.checkpoint = sanitizeBrowserPayload(req.checkpoint);
		}

		// Atomic terminal-state transition with the shared F2 guard (see
		// finalizeRun). A no-op (0 rows) means the run was already finalized by
		// another path (e.g. the gateway reaped it on timeout and the worker is
		// reporting in late) or this worker isn't the claimant — without it a late
		// completion resurrects a reaped run and the feed/auth bookkeeping below
		// double-applies (consecutive_failures, items_collected, next_run_at,
		// auth_data). The failed path also stamps exit diagnostics.
		//
		// The terminal transition, credential rotation and feed bookkeeping (outcome,
		// failure budget, FINAL checkpoint, next_run_at) commit together: apart,
		// a crash between them left a completed run whose feed never advanced or
		// reset, or a failed run that never counted against its feed. The run row
		// locks before the feed row — the order a feed page takes them in
		// (connectors/feed-page-commit.ts).
		const finalized = await sql.begin(async (tx) => {
			let recordedFailure: RecordedFeedSyncFailure | null = null;
			let syncFailure: SyncFailure | null = null;
			// The checkpoint write is CASE-guarded on `dry_run` and failure in SQL
			// (rather than read-then-branch in JS) so the guard rides the same atomic
			// UPDATE as the terminal transition: a dry run or failed stream never
			// records a new connector checkpoint.
			const dryGuardedCheckpoint = tx`
	          checkpoint = CASE WHEN dry_run OR ${req.status === "failed"} THEN checkpoint
	                       ELSE COALESCE(${req.checkpoint ? tx.json(req.checkpoint) : null}, checkpoint) END`;

			const updatedRuns = (await finalizeRun(tx, {
				runId: req.run_id,
				workerId: req.worker_id,
				status: req.status === "failed" ? "failed" : "completed",
				extraSet:
					req.status === "failed"
						? tx`,
	          items_collected = ${req.items_collected ?? 0},
	          -- A batch rejection recorded by /stream outranks the worker's truncated relay of it.
	          error_message = COALESCE(error_message, ${req.error_message ?? null}),${dryGuardedCheckpoint},
	          output_tail = ${req.output_tail ?? null},
	          exit_code = ${req.exit_code ?? null},
	          exit_signal = ${req.exit_signal ?? null},
	          exit_reason = ${req.exit_reason ?? null}${
							failureCode
								? tx`,
	          -- Typed only when the worker's failure is the error this run records.
	          run_metadata = CASE WHEN error_message IS NULL
	                         THEN COALESCE(run_metadata, '{}'::jsonb) || ${tx.json({ error_code: failureCode })}::jsonb
	                         ELSE run_metadata END`
								: tx``
						}`
						: tx`,
	          items_collected = ${req.items_collected ?? 0},
	          error_message = ${req.error_message ?? null},${dryGuardedCheckpoint}`,
				returning: tx`id, status, run_type, connector_key, exit_reason, exit_code, exit_signal, feed_id, connection_id, organization_id, dry_run, error_message, checkpoint IS NOT NULL AS committed_checkpoint`,
			})) as unknown as Array<Parameters<typeof logRunFailure>[0] & {
				feed_id: number | null;
				connection_id: number | null;
				organization_id: string;
				dry_run: boolean;
				error_message: string | null;
				committed_checkpoint: boolean;
			}>;

			if (updatedRuns.length === 0) return null;
			const recordedError = updatedRuns[0].error_message;
			// The code describes the worker's failure, so it is stored only when
			// that failure is the recorded error (a batch rejection /stream
			// recorded first outranks it, and carries no code).
			const recordedCode = recordedError === (req.error_message ?? null) ? failureCode : null;

			// Update the feed's sync state
			const runRows = updatedRuns;
			// Auth recovery and profile edits lock profile before feed. Take that
			// same lock order here. Auth readiness never changes feed lifecycle.
			const syncAuth = await readSyncCompletionAuthProfile(tx, req, runRows[0]?.connection_id ?? null);
			const feedId = runRows[0]?.feed_id;
			const isDry = runRows[0]?.dry_run === true;
			const committedCheckpoint = runRows[0]?.committed_checkpoint === true;

			// Never for a dry run: this block stamps last_sync_at/status, resets or
			// increments consecutive_failures, adds items_collected, ADVANCES THE FEED
			// CHECKPOINT, and moves next_run_at (with backoff/auto-pause on failure).
			// Every one of those durably changes what the next REAL sync does or how
			// the feed reports its last real outcome — exactly the state a dry run
			// exists to leave untouched.
			//
			// Why this stays an explicit guard while streamContent uses a rolled-back
			// transaction instead. Two reasons, and they are the reasons — not an
			// oversight to be tidied up later:
			//
			//  1. This function's write set is closed and cannot grow the way an
			//     item-ingest loop grows: it finalizes one run row and stamps one feed
			//     row. One guard covers one block; there is no open set to lose track of.
			//  2. The keep/discard sets are INTERLEAVED. A dry run must still finalize
			//     its own run row — that is real working state, and finalizeRun's whole
			//     purpose is that the terminal transition is atomic. Rolling back here
			//     would mean lifting the run update out of the transaction and giving up
			//     that guarantee to buy uniformity. Not a trade worth making.
			if (feedId && !isDry) {
				const feedRows = (await tx`
	      SELECT schedule, timezone, feed_key FROM feeds WHERE id = ${feedId}
	    `) as unknown as Array<{
					schedule: string | null;
					timezone: string | null;
					feed_key: string;
				}>;
				const run = runRows[0];
				// A failed sync is an issue occurrence, recorded after commit. A
				// cancellation is a stop someone asked for, not a fault.
				if (req.status === "failed" && run.exit_reason !== "cancelled" && run.connector_key && feedRows[0]) {
					syncFailure = {
						runId: Number(run.id),
						organizationId: run.organization_id,
						connectorKey: run.connector_key,
						feedId: Number(feedId),
						feedKey: feedRows[0].feed_key,
						errorMessage: recordedError,
						exitReason: run.exit_reason ?? null,
						exitCode: run.exit_code ?? null,
						exitSignal: run.exit_signal ?? null,
						dependencyReason: dependencyUnavailable?.reason ?? null,
						errorCode: recordedCode,
					};
				}

				// No cron baseline for manual feeds; failures below arm a backoff retry.
				const schedule = feedRows[0]?.schedule ?? null;
				const nextRun = schedule
					? nextRunAtFromCron(schedule, new Date(), feedRows[0]?.timezone ?? null)
					: null;

				// A connector that could not reach a required execution dependency never
				// reached the source. Preserve the last real source-health result, do not
				// consume the hard-pause budget, and keep the ordinary schedule armed. A
				// feed with no cron has no schedule to re-arm, so it keeps a retry at its
				// current backoff instead of losing the sync it was asked for.
				if (dependencyUnavailable) {
					await tx`
	          UPDATE feeds
	          SET last_error = ${recordedError},
	              last_error_code = ${recordedCode},
	              next_run_at = ${
									schedule
										? tx`${nextRun}::timestamptz`
										: feedRetryAtSql(tx, tx`consecutive_failures`)
								},
	              updated_at = current_timestamp
	          WHERE id = ${feedId}
	        `;
				} else if (req.status === "failed") {
					// Backoff + hard auto-pause (item 5, #2033) live in the shared helper
					// so the gateway-side poll failure lane applies the same policy.
					recordedFailure = await applyFeedSyncFailure(tx, {
						feedId,
						errorMessage: recordedError,
						errorCode: recordedCode,
						runId: req.run_id,
					});
				} else {
					// Success: reset consecutive_failures to 0 and use the plain cron
					// next_run_at so a recovered feed immediately resumes normal cadence.
					await tx`
	        UPDATE feeds
	        SET last_sync_at = current_timestamp,
	            last_sync_status = 'success',
	            last_error = NULL,
	            last_error_code = NULL,
	            consecutive_failures = 0,
	            first_failure_at = NULL,
	            items_collected = items_collected + ${req.items_collected ?? 0},
	            checkpoint = COALESCE(${req.checkpoint ? tx.json(req.checkpoint) : null}, checkpoint),
	            -- Enqueue consumes the previous due time. A newly-due value belongs
	            -- to a notification received during this run; preserve it under the
	            -- same row lock as completion/checkpoint commit. A pass that stopped
	            -- early with work remaining runs again now, but only if it committed
	            -- a checkpoint: one that moved nothing would otherwise loop.
	            next_run_at = CASE
	              WHEN ${req.more === true} AND ${committedCheckpoint} THEN current_timestamp
	              WHEN next_run_at <= current_timestamp THEN next_run_at
	              ELSE ${nextRun}::timestamptz
	            END,
	            updated_at = current_timestamp
	        WHERE id = ${feedId}
	      `;
				}
			}
			const expiredBrowserAuth = await persistSyncAuthUpdate(tx, req, syncAuth);
			return { runRows, recordedFailure, syncFailure, expiredBrowserAuth };
		});

		if (finalized === null) {
			// The run was already finalized (timeout race) or this worker isn't the
			// claimant. Skip all feed/auth bookkeeping and return an idempotent
			// already-finalized response.
			logger.info(
				{
					run_id: req.run_id,
					worker_id: req.worker_id,
					claimed_status: req.status,
				},
				"[completeWorkerJob] no-op: run already in terminal state (likely gateway timeout)"
			);
			return c.json({ success: false, reason: "already_finalized" });
		}
		const { runRows } = finalized;
		// The sync failure record carries the run's exit diagnostics; logging the
		// generic run failure too would count a crash or timeout twice.
		if (finalized.syncFailure) recordSyncFailure(finalized.syncFailure);
		else logRunFailure(runRows[0]);
		await announceFeedAutoPause(finalized.recordedFailure);

		if (finalized.expiredBrowserAuth) {
			notifyBrowserAuthExpired(finalized.expiredBrowserAuth).catch(() => {});
		}

		if (req.status === "success") logger.info({ run_id: req.run_id, status: req.status }, "Run completed");

		return c.json({ success: true });
	} catch (err: unknown) {
		throw routeFailure(c, c.json({ error: errorMessage(err) }, 500), err, "[completeWorkerJob] Error");
	}
}

/**
 * Prompt appended to the re-spawned CLI when a device Automation exited without
 * calling completeWindow. Module-level so a granted resume and its idempotent
 * replay hand the device byte-identical instructions.
 *
 * It names no CLI command: the device builds the completion contract above it
 * from its own release, so only that contract knows which command its bundled
 * `lobu` CLI runs.
 */
const MISSING_COMPLETE_WINDOW_NUDGE =
	"Device CLI exited without calling completeWindow. Re-run the Automation task and " +
	"finalize exactly as the completion contract in this prompt says: " +
	"client.knowledge.read({ automation_id }) then " +
	"client.automations.completeWindow({ window_token, extracted_data, run_id }). " +
	"Do not only print a summary.";

/**
 * POST /api/workers/me/runs/:runId/complete-automation
 *
 * Device-side EXIT REPORT for an automation run executed by a local CLI agent
 * (Claude Code, agy, etc.) on the user's machine. The Owletto Mac app's
 * `AutomationDispatcher` posts here once the subprocess exits.
 *
 * The agent is expected to complete window Automations itself — via Lobu MCP
 * tools (`query_sdk` / `run_sdk` → `completeWindow`) and/or the local
 * `lobu` CLI, as the device-built completion contract instructs. This
 * endpoint records process exit metadata and enforces the finalize contract:
 *
 * - body.error set → the subprocess crashed/timed out → run failed.
 * - clean exit + run already completed (by complete_window) → ack; stamp
 *   exit metadata and the window's wall-clock.
 * - clean exit + event-turn Automation still running → complete without a
 *   window (turn path has no completeWindow step).
 * - clean exit + window Automation still running + finalize budget left →
 *   status `resume` (run stays claimed/running; Mac re-spawns with nudge).
 * - clean exit + window Automation still running + budget exhausted →
 *   failed with reason_code `missing_complete_window`.
 * - a replay of a report already answered with a resume (body
 *   `finalize_attempt` behind the stored count, i.e. the device never saw the
 *   response) → the same `resume` again, consuming no further attempt.
 *
 * Authorization: the caller must own the claim — same gate as
 * /api/workers/complete (status='running' AND claimed_by === worker_id).
 */
export async function completeAutomationRun(c: Context<{ Bindings: Env }>) {
	const runIdParam = c.req.param("runId");
	if (!runIdParam) {
		return c.json({ error: "runId is required" }, 400);
	}
	const runId = Number(runIdParam);
	if (!Number.isFinite(runId) || runId <= 0) {
		return c.json({ error: "Invalid runId" }, 400);
	}

	const body = await parseJsonBody<CompleteAutomationRequest>(
		c,
		"Invalid or missing JSON body"
	);
	if (body instanceof Response) return body;

	// allowTerminal: when the CLI agent already completed the run via MCP
	// complete_window, the exit report arrives against a terminal run — that's
	// the happy path. Ownership (scope + claimed_by) is still enforced.
	const denied = await authorizeRunForWorker(c, runId, body.worker_id, {
		allowTerminal: true,
	});
	if (denied) return denied;

	const sql = getDb();
	// Reload the row now that authorization has cleared. Status drives the
	// exit-report decision; the status-and-claim predicates on the writes below
	// remain authoritative if this read races another terminal path.
	const runRows = (await sql`
    SELECT id, organization_id, automation_id, approved_input, run_type,
           claimed_at, claimed_by, status
    FROM runs
    WHERE id = ${runId}
    LIMIT 1
  `) as unknown as Array<{
		id: number;
		organization_id: string;
		automation_id: number | null;
		approved_input: Record<string, unknown> | null;
		run_type: string;
		claimed_at: string | Date | null;
		claimed_by: string | null;
		status: string;
	}>;
	const run = runRows[0];
	if (!run) return c.json({ error: "Run not found" }, 404);
	if (run.run_type !== "automation") {
		return c.json({ error: "Not an Automation run" }, 409);
	}
	if (run.automation_id == null) {
		return c.json({ error: "Automation run missing automation_id" }, 500);
	}
	if (run.claimed_by !== body.worker_id) {
		return c.json({ ok: true, status: run.status, idempotent: true });
	}

	const automationId = Number(run.automation_id);
	const approved = (run.approved_input ?? {}) as Record<string, unknown>;

	// `body.worker_id` is client-supplied, so on its own it would let a
	// same-user token complete as any other registered worker by posting that
	// worker's id. Two checks close that, and only the first depends on how the
	// token was minted: a `workerId`-bound token (child PATs from
	// /api/me/devices/mint-child-token — NOT OAuth access tokens, which carry no
	// binding) must post its own id, and any caller completing a device-pinned
	// run must own the pinned device. `pollWorkerJob` uses the same pair.
	if (c.var.workerAuthMode === "user") {
		const workerUserId = c.var.workerUserId;
		const boundWorkerId = c.var.mcpAuthInfo?.workerId ?? null;
		const pinnedDeviceWorkerId =
			typeof approved.device_worker_id === "string"
				? approved.device_worker_id
				: null;

		// An unbound token has no id to compare against, so it carries only the
		// ownership check below.
		if (boundWorkerId && boundWorkerId !== body.worker_id) {
			logger.warn(
				{
					run_id: runId,
					body_worker_id: body.worker_id,
					bound_worker_id: boundWorkerId,
				},
				"[completeAutomationRun] body.worker_id != token-bound worker_id — rejecting"
			);
			return c.json(
				{
					error: "worker_id_mismatch",
					error_description: `this token is bound to worker_id '${boundWorkerId}'`,
				},
				403
			);
		}
		// Past the check above `body.worker_id` IS the bound id whenever there is
		// one, so bound and unbound callers key the same ownership lookup.
		if (workerUserId && pinnedDeviceWorkerId) {
			const deviceRows = (await sql`
        SELECT id
        FROM device_workers
        WHERE user_id = ${workerUserId}
          AND worker_id = ${body.worker_id}
        LIMIT 1
      `) as unknown as Array<{ id: string }>;
			const callerDeviceWorkerId = deviceRows[0]?.id ?? null;
			if (
				!callerDeviceWorkerId ||
				callerDeviceWorkerId !== pinnedDeviceWorkerId
			) {
				logger.warn(
					{
						run_id: runId,
						body_worker_id: body.worker_id,
						bound_worker_id: boundWorkerId,
						caller_device: callerDeviceWorkerId,
						pinned_device: pinnedDeviceWorkerId,
					},
					"[completeAutomationRun] device_worker_id mismatch — rejecting"
				);
				return c.json({ error: "Forbidden: device worker mismatch" }, 403);
			}
		}
	}

	// The device CLI's stdout/stderr reach us verbatim, so both can carry NUL
	// (0x00) that Postgres rejects (see streamContent). Strip once here: these
	// two feed every downstream write — output_tail, the resume nudge's tail,
	// error_message, and the completion lifecycle event.
	if (typeof body.error === "string") body.error = toPgText(body.error);
	const hasError = typeof body.error === "string" && body.error.trim() !== "";
	const output = typeof body.output === "string" ? toPgText(body.output) : "";
	const durationMs =
		typeof body.duration_ms === "number" && Number.isFinite(body.duration_ms)
			? Math.max(0, Math.floor(body.duration_ms))
			: null;

	// Mark the run failed and, for non-event dispatches, tick the schedule
	// forward. The RETURNING guard keeps a concurrent duplicate POST from
	// advancing `next_run_at` twice and skipping a window.
	// The stdout tail is stashed for diagnosis (why didn't the agent call
	// complete_window?); the worker redacts before sending.
	// A code the device's agent adapter reported by type decides the outcome
	// over its wording, as a cloud run's does (markAutomationRunFailed).
	const failRun = async (reason: string, errorCode?: AgentErrorCode): Promise<boolean> => {
		const transitioned = await sql.begin(async (tx) => {
			const failedRows = (await tx`
        UPDATE runs
        SET status = 'failed',
            outcome = ${classifyRunOutcome({ status: "failed", errorCode, errorMessage: reason })},
            completed_at = current_timestamp,
            error_message = ${reason},
            run_metadata = CASE WHEN ${errorCode ?? null}::text IS NULL THEN run_metadata
              ELSE COALESCE(run_metadata, '{}'::jsonb) || jsonb_build_object('error_code', ${errorCode ?? null}::text) END,
            output_tail = ${output ? output.slice(-2000) : null},
            exit_code = ${body.exit_code ?? null},
            exit_signal = ${body.exit_signal ?? null},
            exit_reason = ${body.exit_reason ?? "error_message"}
        WHERE id = ${runId}
          ${runLeaseFence(tx, body.worker_id)}
        RETURNING id
      `) as unknown as Array<{ id: number }>;
			if (failedRows.length === 0) return false;
			await tx`
        UPDATE automations
        SET last_fired_at = NOW(), updated_at = NOW()
        WHERE id = ${automationId}
      `;
			await recordAutomationRunFailure(tx, automationId, {
				dispatchSource:
					typeof approved.dispatch_source === "string"
						? approved.dispatch_source
						: null,
				executorKind: (() => {
					const kind = (approved.executor as { kind?: unknown } | null | undefined)?.kind;
					return typeof kind === "string" ? kind : null;
				})(),
			});
			await advanceScheduleAfterTerminalFailure(
				tx,
				automationId,
				typeof approved.dispatch_source === "string"
					? approved.dispatch_source
					: null
			);
			return true;
		});
		if (transitioned) logRunFailure({ id: runId, status: "failed", run_type: "automation",
			exit_reason: body.exit_reason, exit_code: body.exit_code, exit_signal: body.exit_signal });
		return transitioned;
	};

	const emitCompletionEvent = (
		outcome: "completed" | "failed",
		detail?: string
	) => {
		// Fire-and-forget: a "change" event so the dashboard's metric_series picks
		// up the device-CLI completion the same way it picks up server-side ones.
		// LifecycleOp is restricted to created/updated/deleted — we use 'updated'
		// and put the actual ran/errored detail under `extra`.
		recordLifecycleEvent({
			organizationId: run.organization_id,
			entityType: "automation",
			op: "updated",
			entityId: String(automationId),
			summary:
				outcome === "failed"
					? `Automation run ${runId} failed on device CLI: ${detail ?? "unknown error"}`
					: `Automation run ${runId} completed via device CLI`,
			extra: {
				run_id: runId,
				source: "device_worker",
				outcome,
				duration_ms: durationMs,
			},
		});
	};

	if (hasError) {
		// Older device reports only carry the CLI error. Persist the decision
		// here so the scheduler never has to reinterpret a provider message.
		const reason = body.error as string;
		const transitioned = await failRun(reason, toAgentErrorCode(body.error_code) ?? classifyErrorMessage(reason));
		if (!transitioned) {
			const finalRows = (await sql`
        SELECT status FROM runs WHERE id = ${runId} LIMIT 1
      `) as unknown as Array<{ status: string }>;
			return c.json({
				ok: true,
				status: finalRows[0]?.status ?? "failed",
				idempotent: true,
			});
		}
		emitCompletionEvent("failed", body.error ?? undefined);
		return c.json({ ok: true, status: "failed" });
	}

	// A standalone device daemon can be intentionally stopped while its local
	// CLI is still running. Preserve that terminal intent instead of sending the
	// run through the missing-completeWindow resume budget or failure taxonomy.
	if (body.exit_reason === "cancelled") {
		const cancelledRows = (await sql`
      UPDATE runs
      SET status = 'cancelled',
          completed_at = current_timestamp,
          error_message = NULL,
          output_tail = ${output ? output.slice(-2000) : null},
          exit_code = ${body.exit_code ?? null},
          exit_signal = ${body.exit_signal ?? null},
          exit_reason = 'cancelled'
      WHERE id = ${runId}
        ${runLeaseFence(sql, body.worker_id)}
      RETURNING id
    `) as unknown as Array<{ id: number }>;
		if (cancelledRows.length === 0) {
			return c.json({ ok: true, status: run.status, idempotent: true });
		}
		await sql`
      UPDATE automations
      SET last_fired_at = NOW(), updated_at = NOW()
      WHERE id = ${automationId}
    `;
		return c.json({
			ok: true,
			status: "cancelled",
			reason_code: "device_daemon_shutdown",
			run_id: runId,
		});
	}

	// Clean exit + run already completed: the agent finished the job over MCP
	// (query_sdk → completeWindow) before the subprocess exited. Stamp
	// the device-side provenance the pipeline can't know — exit metadata and
	// the subprocess wall-clock — plus the cooldown bookkeeping. The
	// `exit_reason IS NULL` filter makes this first-report-only: a duplicate
	// exit report matches zero rows and acks without re-firing side effects.
	if (run.status === "completed") {
		const stamped = (await sql`
      UPDATE runs
      SET exit_code = ${body.exit_code ?? null},
          exit_signal = ${body.exit_signal ?? null},
          exit_reason = ${body.exit_reason ?? "ok"}
      WHERE id = ${runId}
        AND exit_reason IS NULL
      RETURNING id
    `) as unknown as Array<{ id: number }>;
		if (stamped.length === 0) {
			return c.json({
				ok: true,
				status: "completed",
				run_id: runId,
				idempotent: true,
			});
		}
		const agentKind =
			typeof approved.agent_kind === "string" &&
			(approved.agent_kind as string).trim()
				? (approved.agent_kind as string).trim()
				: null;
		// The run's pinned agent_kind is trusted device provenance. An explicit
		// model passed by the agent still wins.
		await sql`
        UPDATE runs
        SET model_used = CASE
              WHEN model_used = 'external-client' OR model_used IS NULL
                THEN ${agentKind ? `device-cli:${agentKind}` : "device-cli"}
              ELSE model_used
            END,
            run_metadata = CASE
              -- jsonb_set is STRICT: a NULL new_value would null out the whole
              -- run_metadata. No duration from the device and none recorded →
              -- leave run_metadata untouched.
              WHEN COALESCE(
                ${durationMs}::bigint,
                (run_metadata->>'execution_time_ms')::bigint
              ) IS NULL THEN run_metadata
              ELSE jsonb_set(
                COALESCE(run_metadata, '{}'::jsonb),
                '{execution_time_ms}',
                to_jsonb(COALESCE(
                  ${durationMs}::bigint,
                  (run_metadata->>'execution_time_ms')::bigint
                ))
              )
            END
        WHERE id = ${runId}
      `;
		await sql`
      UPDATE automations
      SET last_fired_at = NOW(), updated_at = NOW()
      WHERE id = ${automationId}
    `;
		emitCompletionEvent("completed");
		return c.json({ ok: true, status: "completed", run_id: runId });
	}

	// Already failed/timed out (a concurrent report, the reconciler, or the
	// 2h sweep won): idempotent ack, no side effects.
	if (run.status !== "running") {
		return c.json({ ok: true, status: run.status, idempotent: true });
	}

	// Clean exit but the run is still `running`.
	// Event turns complete on agent reply — no completeWindow.
	if (approved.trigger_execution === "turn") {
		const agentKind =
			typeof approved.agent_kind === "string" &&
			(approved.agent_kind as string).trim()
				? (approved.agent_kind as string).trim()
				: null;
		const completedRows = await finalizeRun(sql, {
			runId,
			workerId: body.worker_id,
			status: "completed",
			extraSet: sql`,
        outcome = ${classifyRunOutcome({ status: "completed" })},
        error_message = NULL,
        model_used = COALESCE(
          NULLIF(model_used, 'external-client'),
          ${agentKind ? `device-cli:${agentKind}` : "device-cli"},
          model_used
        ),
        exit_code = ${body.exit_code ?? null},
        exit_signal = ${body.exit_signal ?? null},
        exit_reason = ${body.exit_reason ?? "ok"},
        output_tail = ${output ? output.slice(-2000) : null},
        run_metadata = CASE
          WHEN ${durationMs}::bigint IS NULL THEN COALESCE(run_metadata, '{}'::jsonb)
          ELSE jsonb_set(
            COALESCE(run_metadata, '{}'::jsonb),
            '{execution_time_ms}',
            to_jsonb(${durationMs}::bigint)
          )
        END`,
		});
		if (completedRows.length === 0) {
			const finalRows = (await sql`
        SELECT status FROM runs WHERE id = ${runId} LIMIT 1
      `) as unknown as Array<{ status: string }>;
			return c.json({
				ok: true,
				status: finalRows[0]?.status ?? "failed",
				idempotent: true,
			});
		}
		await sql`
      UPDATE automations
      SET last_fired_at = NOW(), updated_at = NOW()
      WHERE id = ${automationId}
    `;
		emitCompletionEvent("completed");
		return c.json({
			ok: true,
			status: "completed",
			reason_code: "event_turn",
			run_id: runId,
		});
	}

	// Window Automation: agent never called completeWindow. Bounded device-held
	// resume (same finalize_nudges budget as cloud) so the Mac can re-spawn.
	const executionConfig = Object.hasOwn(approved, 'execution_config')
		? approved.execution_config as Record<string, unknown> | null
		: (await sql<{ execution_config: Record<string, unknown> | null }>`
    SELECT execution_config
    FROM automations
    WHERE id = ${automationId}
    LIMIT 1
  `)[0]?.execution_config ?? null;
	const budget = resolveFinalizeNudgeBudget(executionConfig);
	const nudgeCount = Number(approved.finalize_nudge_count ?? 0);
	const attemptsSoFar = Number.isFinite(nudgeCount) ? nudgeCount : 0;

	// Replay guard. `finalize_attempt` is the finalize_nudge_count the reporting
	// spawn ran under (0 = first spawn, N = the spawn a resume #N granted). When
	// the stored count is already past it, this exact exit report was answered
	// with a resume the device never saw — its POST committed and the response
	// was lost. That is an ambiguous delivery outcome, not a fresh attempt, so
	// re-serve the same grant. Consuming another attempt here would fail the run
	// one spawn early, reinterpreting a lost response as work that happened.
	//
	// A device that omits the field (a build older than this endpoint's resume
	// contract) reads as "reporting the attempt the server has", i.e. the
	// pre-existing semantics — the field is what makes a retry safe, so the Mac
	// retry loop and this guard ship together.
	const reportedAttempt =
		typeof body.finalize_attempt === "number" &&
		Number.isFinite(body.finalize_attempt)
			? Math.max(0, Math.trunc(body.finalize_attempt))
			: attemptsSoFar;
	if (reportedAttempt < attemptsSoFar) {
		logger.info(
			{ run_id: runId, reported: reportedAttempt, granted: attemptsSoFar },
			"[completeAutomationRun] replayed exit report — re-serving the granted resume"
		);
		return c.json({
			ok: true,
			status: "resume",
			reason_code: "missing_complete_window",
			attempt: attemptsSoFar,
			max_attempts: budget,
			nudge: MISSING_COMPLETE_WINDOW_NUDGE,
			error: MISSING_COMPLETE_WINDOW_NUDGE,
			idempotent: true,
		});
	}

	// attemptsSoFar is how many resumes already granted; next spawn is attempt+1.
	// Budget N means N extra spawns after the first (same as cloud).
	if (attemptsSoFar < budget) {
		const nextAttempt = attemptsSoFar + 1;
		const bumped = await bumpDeviceFinalizeNudge(
			sql,
			runId,
			body.worker_id,
			nextAttempt,
			output ? output.slice(-2000) : null
		);
		if (!bumped) {
			const finalRows = (await sql`
        SELECT status,
               claimed_by,
               approved_input->>'finalize_nudge_count' AS finalize_nudge_count
        FROM runs
        WHERE id = ${runId}
        LIMIT 1
      `) as unknown as Array<{
				status: string;
				claimed_by: string | null;
				finalize_nudge_count: string | null;
			}>;
			const final = finalRows[0];
			const grantedAttempt = Number(final?.finalize_nudge_count);
			// The CAS can lose to an identical concurrent report after both
			// requests read the same count. Reconcile that committed grant into
			// the same replayable response; returning plain `running` would make
			// the device stop without ever receiving its nudge.
			if (
				final?.status === "running" &&
				final.claimed_by === body.worker_id &&
				Number.isFinite(grantedAttempt) &&
				grantedAttempt > attemptsSoFar
			) {
				return c.json({
					ok: true,
					status: "resume",
					reason_code: "missing_complete_window",
					attempt: grantedAttempt,
					max_attempts: budget,
					nudge: MISSING_COMPLETE_WINDOW_NUDGE,
					error: MISSING_COMPLETE_WINDOW_NUDGE,
					idempotent: true,
				});
			}
			return c.json({
				ok: true,
				status: final?.status ?? "failed",
				idempotent: true,
			});
		}
		logger.info(
			{ run_id: runId, attempt: nextAttempt, max: budget },
			"[completeAutomationRun] missing completeWindow — device resume"
		);
		return c.json({
			ok: true,
			status: "resume",
			reason_code: "missing_complete_window",
			attempt: nextAttempt,
			max_attempts: budget,
			// Total spawns allowed = first + budget resumes.
			// attempt is the resume index (1..budget); Mac should re-spawn now
			// and report back with finalize_attempt = attempt.
			nudge: MISSING_COMPLETE_WINDOW_NUDGE,
			error: MISSING_COMPLETE_WINDOW_NUDGE,
		});
	}

	const reason =
		"Device CLI exited without calling completeWindow " +
		(budget > 0
			? `after ${budget + 1} attempt(s)`
			: "(finalize nudges disabled)") +
		". Follow the completion contract in the Automation prompt (knowledge.read → completeWindow). " +
		"Check lobu CLI login/org, gateway reachability, " +
		"and that the device token has mcp:write if using MCP.";
	const transitioned = await failRun(reason);
	if (!transitioned) {
		const finalRows = (await sql`
      SELECT status FROM runs WHERE id = ${runId} LIMIT 1
    `) as unknown as Array<{ status: string }>;
		return c.json({
			ok: true,
			status: finalRows[0]?.status ?? "failed",
			idempotent: true,
		});
	}
	emitCompletionEvent("failed", reason);
	return c.json({
		ok: true,
		status: "failed",
		reason_code: "missing_complete_window",
		attempt: attemptsSoFar,
		max_attempts: budget,
		error: reason,
	});
}

/**
 * POST /api/workers/fetch-events
 *
 * Worker fetches event content for embedding generation.
 * Returns event IDs and payload_text for the given IDs.
 */
export async function fetchEventsForEmbedding(c: Context<{ Bindings: Env }>) {
	try {
		const { event_ids } = await c.req.json<{ event_ids: number[] }>();

		if (!event_ids || event_ids.length === 0) {
			return c.json({ events: [] });
		}

		const sql = getDb();

		// Build safe IN clause
		const safeIds = event_ids.filter((id) => Number.isInteger(id) && id > 0);
		if (safeIds.length === 0) {
			return c.json({ events: [] });
		}

		// Use the same representative-vector check as the backfill dispatcher.
		// Its anti-join keeps one row per event regardless of the number of chunks.
		const placeholders = safeIds.map((_, i) => `$${i + 1}`).join(",");
		const rows = await sql.unsafe(
			`SELECT e.id, e.payload_text, e.title
       FROM events e
       WHERE e.id IN (${placeholders})
         AND ${needsEmbeddingSql("e", getConfiguredEmbeddingModel())}`,
			safeIds
		);

		return c.json({
			events: rows.map((r) => ({
				id: Number(r.id),
				content: (r.payload_text as string) ?? "",
				title: (r.title as string) ?? null,
			})),
		});
	} catch (err: unknown) {
		throw routeFailure(c, c.json({ error: errorMessage(err) }, 500), err);
	}
}

/** Settle only the claimed run, and defer any unfinished queue rows atomically. */
async function finishEmbeddingRun(
	sql: DbClient,
	runId: number,
	workerId: string,
	errorMessage?: string
): Promise<boolean> {
	const remaining = await sql.begin(async (tx) => {
		const rows = await finalizeRun(tx, {
			runId,
			workerId,
			status: errorMessage ? "failed" : "completed",
			...(errorMessage ? { extraSet: tx`, error_message = ${errorMessage}` } : {}),
			returning: tx`run_type`,
		});
		if (rows[0]?.run_type !== "embed_backfill") return null;
		const assignments = errorMessage
			? tx.unsafe(EMBEDDING_OUTBOX_RETRY_ASSIGNMENTS)
			: tx`next_attempt_at = GREATEST(pending.next_attempt_at, now() + interval '20 minutes')`;
		return tx<{ attempts: number }>`
			UPDATE event_embedding_outbox pending
			SET ${assignments}
			FROM runs r
			CROSS JOIN LATERAL jsonb_array_elements_text(
				CASE WHEN jsonb_typeof(r.action_input->'event_ids') = 'array'
					THEN r.action_input->'event_ids' END
			) event_id
			JOIN events e ON e.id = CASE WHEN pg_input_is_valid(event_id.value, 'bigint')
				THEN event_id.value::bigint END
			WHERE r.id = ${runId}
			  AND pending.organization_id = r.organization_id
			  AND pending.event_id = e.id
			  AND ${tx.unsafe(needsEmbeddingSql('e', getConfiguredEmbeddingModel()))}
			RETURNING pending.attempts
		`;
	});
	if (errorMessage && remaining) {
		recordEmbeddingOutboxRetriesAtThreshold(
			remaining.filter((row) => row.attempts >= EMBEDDING_OUTBOX_RETRY_ALERT_THRESHOLD).length
		);
	}
	// A successful empty run that skipped blank text must not trigger
	// another run in a loop. Empty work completed elsewhere can drain on.
	return remaining?.length === 0;
}

/**
 * POST /api/workers/complete-embeddings
 *
 * Worker submits generated embeddings for a batch of events.
 * Used by embed_backfill runs.
 */
export async function completeEmbeddings(c: Context<{ Bindings: Env }>) {
	try {
		const req = await c.req.json<CompleteEmbeddingsRequest>();

		// Ownership gate — a worker can only finalize runs it claimed. Mirrors the
		// other /complete handlers; without it a leaked worker token could mark
		// arbitrary runs terminal.
		const denied = await authorizeRunForWorker(c, req.run_id, req.worker_id);
		if (denied) return denied;

		const sql = getDb();
		// Worker-reported text, so strip NUL first (see streamContent).
		const workerError = req.error_message ? toPgText(req.error_message) : undefined;

		if (!req.embeddings || req.embeddings.length === 0) {
			if (workerError) {
				// Guarded terminal transition (the status='running' AND claimed_by guard
				// inside finalizeRun won't resurrect a reaped run). Ownership is already
				// enforced by authorizeRunForWorker above.
				await finishEmbeddingRun(sql, req.run_id, req.worker_id, workerError);
				return c.json({ success: false, error: workerError }, 400);
			}
			// Empty batch: the events already had embeddings, or none had text to
			// embed — mark completed (best-effort; the guard makes it a no-op on
			// an already-finalized run).
			if (await finishEmbeddingRun(sql, req.run_id, req.worker_id)) dispatchNextEmbedBackfill();
			return c.json({ success: true, updated: 0 });
		}

		// Durability first, THEN finalize the run. Each (event, model)'s chunk set is
		// replaced in its OWN transaction (delete that model's rows, then insert):
		// per-(event, model) isolation so one bad write can't drop another's and so
		// old/new models can coexist during a zero-downtime swap. chunk_index
		// defaults to 0 for an older worker mid-deploy.
		const byEventModel = new Map<string, typeof req.embeddings>();
		for (const item of req.embeddings) {
			if (!item.embedding_model) continue; // unstamped vectors are unusable (search scopes by model)
			const key = `${item.event_id}\0${item.embedding_model}`;
			const group = byEventModel.get(key);
			if (group) group.push(item);
			else byEventModel.set(key, [item]);
		}
		let updated = 0;
		let failed = 0;
		for (const [, items] of byEventModel) {
			const eventId = items[0]!.event_id;
			const model = items[0]!.embedding_model!;
			try {
				await sql.begin(async (tx) => {
					// Serialize with insertEvent's supersede UPDATE before replacing the
					// vectors, so a concurrent superseder waits and deletes anything written
					// here after it acquires the row. A worker re-sends a report whose
					// answer it lost while this one may still be writing: the two must take
					// turns, or the second fails on the first one's new rows.
					const liveEvent = await tx`
						SELECT id
						FROM events
						WHERE id = ${eventId}
						  AND superseded_by IS NULL
						FOR NO KEY UPDATE
					`;
					await tx`DELETE FROM event_embeddings WHERE event_id = ${eventId} AND embedding_model = ${model}`;
					// Superseded between backfill selection and now: the delete above is the
					// whole job. It counts toward `updated`, not `failed` — the event is
					// finished work (discovery already skips superseded rows), so failing
					// the run over it would re-queue a healthy backfill.
					if (liveEvent.length === 0) return;
					for (const item of items) {
						const vectorStr = `[${item.embedding.join(",")}]`;
						await tx.unsafe(
							`INSERT INTO event_embeddings (event_id, chunk_index, embedding, embedding_model)
               VALUES ($1, $2, $3::vector, $4)`,
							[eventId, item.chunk_index ?? 0, vectorStr, model]
						);
					}
					if (items.some((item) => (item.chunk_index ?? 0) === 0)) {
						await dequeueEmbeddedEvent(tx, eventId, model);
					}
				});
				updated++;
			} catch (err) {
				failed++;
				logger.error(
					{ event_id: eventId, model, error: err },
					"[completeEmbeddings] Failed to write embeddings for event (stays stale, will re-queue)"
				);
			}
		}

		// Finalize AFTER the writes, and only as completed if nothing failed — a
		// failed write must not be hidden behind a "completed" run; mark the run
		// failed so the events get re-queued and the failure is visible. The same
		// holds when the worker stopped early on an embeddings error and reports
		// only the vectors it got: those are kept, and the failed run makes the
		// dispatcher back off and retry the rest. Headless backfills (run_id=-1)
		// make finalizeRun a harmless no-op either way.
		const failureMessages = [
			...(workerError ? [workerError] : []),
			...(failed > 0 ? [`${failed}/${byEventModel.size} event embedding writes failed`] : []),
		];
		await finishEmbeddingRun(sql, req.run_id, req.worker_id, failureMessages.join("; ") || undefined);

		await sql`
      UPDATE runs
      SET items_collected = ${updated}
      WHERE id = ${req.run_id}
        ${runOwnerFence(sql, req.worker_id)}
    `;

		logger.info(
			{ run_id: req.run_id, total: req.embeddings.length, updated, failed },
			"Embedding backfill completed"
		);

		if (failureMessages.length === 0) dispatchNextEmbedBackfill();
		return c.json({ success: failureMessages.length === 0, updated, failed });
	} catch (err: unknown) {
		throw routeFailure(c, c.json({ error: errorMessage(err) }, 500), err, "[completeEmbeddings] Error");
	}
}

/**
 * POST /api/workers/emit-auth-artifact
 *
 * Worker streams an auth artifact (QR, redirect URL, prompt) into the run
 * checkpoint so the UI can render it.
 */
export async function emitAuthArtifact(c: Context<{ Bindings: Env }>) {
	try {
		const { run_id, worker_id, artifact } = await c.req.json<EmitAuthArtifactRequest>();
		const denied = await authorizeRunForWorker(c, run_id, worker_id, { signInOnly: true });
		if (denied) return denied;

		const sql = getDb();

		// Fenced on the lease: the run can end or be re-claimed after the check.
		const shown = await sql`
      UPDATE runs
      SET checkpoint = ${sql.json({ artifact, emitted_at: new Date().toISOString() })},
          last_heartbeat_at = current_timestamp
      WHERE id = ${run_id}
        ${runLeaseFence(sql, worker_id)}
      RETURNING id
    `;
		if (shown.length === 0) return c.json({ error: "Run is not in progress" }, 409);

		return c.json({ success: true });
	} catch (err: unknown) {
		throw routeFailure(c, c.json({ error: errorMessage(err) }, 500), err);
	}
}

/**
 * POST /api/workers/poll-auth-signal
 *
 * Worker polls for a pending signal on an auth run. The signal is consumed
 * (cleared from the run row) when delivered.
 */
export async function pollAuthSignal(c: Context<{ Bindings: Env }>) {
	try {
		const { run_id, worker_id, signal_name } = await c.req.json<PollAuthSignalRequest>();
		const denied = await authorizeRunForWorker(c, run_id, worker_id, { signInOnly: true });
		if (denied) return denied;

		const sql = getDb();

		// Fenced on the lease: the run can end or be re-claimed after the check.
		const consumed = await sql.begin(async (tx) => {
			const rows = (await tx`
        SELECT auth_signal FROM runs
        WHERE id = ${run_id}
          ${runLeaseFence(tx, worker_id)}
        FOR UPDATE
      `) as Array<{ auth_signal: Record<string, unknown> | null }>;
			if (rows.length === 0) return undefined;

			const current = rows[0].auth_signal;
			if (!current) return null;
			if (current.name !== signal_name) return null;

			await tx`UPDATE runs SET auth_signal = NULL WHERE id = ${run_id}`;
			return current.payload ?? {};
		});

		if (consumed === undefined) return c.json({ error: "Run is not in progress" }, 409);
		return c.json(consumed ? { signal: consumed } : {});
	} catch (err: unknown) {
		throw routeFailure(c, c.json({ error: errorMessage(err) }, 500), err);
	}
}

/**
 * POST /api/workers/complete-auth
 *
 * Worker signals auth run completion. On success, credentials + metadata are
 * written to the linked auth_profiles row and the profile moves to 'active'.
 */
export async function completeAuthRun(c: Context<{ Bindings: Env }>) {
	try {
		const req = await c.req.json<CompleteAuthRequest>();

		// Strip NUL (0x00) from the worker-reported exit diagnostics before they
		// hit Postgres (see streamContent): output_tail is the raw subprocess
		// stdout tail and error_message its failure text.
		if (req.error_message) req.error_message = toPgText(req.error_message);
		if (req.output_tail) req.output_tail = toPgText(req.output_tail);

		// Ownership gate — a worker can only finalize runs it claimed. Mirrors the
		// other /complete handlers. Without it a leaked worker token could finalize
		// an arbitrary auth run and inject credentials into the linked auth_profiles
		// row. authorizeRunForWorker waves through token-auth (non-'user') mode, so
		// the claimant/status guard inside finalizeRun is what protects that path.
		const denied = await authorizeRunForWorker(c, req.run_id, req.worker_id, { signInOnly: true });
		if (denied) return denied;

		const sql = getDb();
		const { browser: isBrowserAuth } = await readRunCompletionFlags(sql, req.run_id);
		if (isBrowserAuth) {
			req.error_message = sanitizeBrowserText(req.error_message) ?? undefined;
			req.output_tail = sanitizeBrowserText(req.output_tail) ?? undefined;
		}

		// Atomic terminal transition with the shared F2 guard (see finalizeRun), so
		// a late/reaped completion is a no-op rather than resurrecting the run and
		// double-applying the auth_profile/connection/feed side effects below. The
		// failed path also clears auth_signal and stamps exit diagnostics. Profile,
		// secret and connection/feed writes commit with the terminal transition.
		const runRows = await sql.begin(async (tx) => {
			const updatedRuns = (await finalizeRun(tx, {
				runId: req.run_id,
				workerId: req.worker_id,
				status: req.status === "failed" ? "failed" : "completed",
				extraSet:
					req.status === "failed"
						? tx`,
	          error_message = ${req.error_message ?? null},
	          auth_signal = NULL,
	          output_tail = ${req.output_tail ?? null},
	          exit_code = ${req.exit_code ?? null},
	          exit_signal = ${req.exit_signal ?? null},
	          exit_reason = ${req.exit_reason ?? null}`
						: tx`,
	          error_message = ${req.error_message ?? null},
	          auth_signal = NULL`,
				returning: tx`id, status, run_type, connector_key, exit_reason, exit_code, exit_signal, auth_profile_id, organization_id`,
			})) as unknown as Array<Parameters<typeof logRunFailure>[0] & {
				auth_profile_id: number | null;
				organization_id: string;
			}>;

			if (updatedRuns.length === 0) return null;

			const runRows = updatedRuns;
			const authProfileId = runRows[0]?.auth_profile_id ?? null;
			const organizationId = runRows[0]?.organization_id;

			const authProfile =
				authProfileId && organizationId
					? await readCompletionAuthProfile(tx, organizationId, authProfileId)
					: null;
			if (!authProfile) return updatedRuns;

			if (req.status === "success" && req.credentials) {
				// The profile kind decides whether the returned credentials are
				// secret-ref'd (bearer kinds) or written through as session state
				// (browser_session / interactive) — see reactivateProfileCascade.
				await reactivateProfileCascade(
					tx,
					Number(authProfile.id),
					organizationId,
					authProfile.profile_kind,
					{
						credentials: req.credentials,
						metadata: req.metadata ?? {},
					}
				);
			} else if (req.status === "failed") {
				await tx`
	        UPDATE auth_profiles
	        SET status = 'error',
	            updated_at = current_timestamp
	        WHERE id = ${authProfile.id}
	      `;
			}
			return updatedRuns;
		});

		if (runRows === null) {
			// Already finalized (timeout race) or not the claimant. Skip all
			// auth_profile/connection/feed side effects and ack idempotently.
			logger.info(
				{
					run_id: req.run_id,
					worker_id: req.worker_id,
					claimed_status: req.status,
				},
				"[completeAuthRun] no-op: run already in terminal state (likely gateway timeout)"
			);
			return c.json({ success: false, reason: "already_finalized" });
		}

		logRunFailure(runRows[0]);
		if (req.status === "success" && req.credentials && runRows[0]?.auth_profile_id) {
			emit(runRows[0].organization_id, { keys: ["connections", "auth-profiles"] });
		}

		if (req.status === "success") logger.info(
			{ run_id: req.run_id, status: req.status },
			"Auth run completed"
		);
		return c.json({ success: true });
	} catch (err: unknown) {
		throw routeFailure(c, c.json({ error: errorMessage(err) }, 500), err, "[completeAuthRun] Error");
	}
}

/** Tell the device's owner about the grant a refused action waited for. */
async function remindDeviceOwner(orgId: string, runId: number, grant: DeviceGrantRequest): Promise<void> {
	try {
		await notifyDeviceGrantNeeded({ orgId, runId, grant });
	} catch (error) {
		// The run is already final; a lost reminder must not fail its completion.
		logger.warn({ run_id: runId, error: errorMessage(error) }, "[completeActionRun] device grant notification failed");
	}
}

/**
 * POST /api/workers/complete-action
 *
 * Worker signals action run completion (for async high-risk actions).
 */
export async function completeActionRun(c: Context<{ Bindings: Env }>) {
	let publishedActionArtifactIds: string[] = [];
	try {
		const req = await c.req.json<CompleteActionRequest>();

		// Strip NUL (0x00) from worker-reported output before it reaches Postgres
		// (see streamContent). An action's output and error text carry raw
		// subprocess bytes, so both the jsonb action_output and the text
		// error_message can arrive with a NUL an OS shell emitted.
		if (req.action_output) {
			req.action_output = toPgTextDeep(req.action_output) as Record<
				string,
				unknown
			>;
		}
		if (req.error_message) req.error_message = toPgText(req.error_message);
		// Only a failure carries a code, and only one the catalog knows: a worker
		// on a newer catalog must not fail its own completion over it.
		let errorCode = req.status === "failed" ? toToolErrorCode(req.error_code) : undefined;

		// Same ownership check as the other /complete endpoints — a worker
		// can only finalize runs it claimed. Without this, a leaked worker
		// token could overwrite action_output on arbitrary runs. A refusal that
		// names a device grant is still heard after its run closed: the browser
		// holds a step for the owner's answer and can outlast the step's waiter.
		const namesDeviceGrant = req.status === "failed" && readDeviceGrant(req.action_output) !== null;
		const denied = await authorizeRunForWorker(c, req.run_id, req.worker_id, { allowTerminal: namesDeviceGrant });
		if (denied) return denied;

		const sql = getDb();
		const { profile, browser: isBrowserAction, sourceRead, temporaryQuery } = await readRunCompletionFlags(sql, req.run_id);
		if (profile) {
			const [pin] = await sql`
				SELECT r.claimed_by, dw.user_id,
					(r.expires_at IS NULL OR r.expires_at > now()) AS current
				FROM runs r
				JOIN connections con ON con.id = r.connection_id AND con.organization_id = r.organization_id
				JOIN device_workers dw ON dw.id = con.device_worker_id AND dw.organization_id = con.organization_id
				WHERE r.id = ${req.run_id} AND r.status = 'running' AND r.action_key = ${profile.action}
				  AND con.deleted_at IS NULL AND con.status = 'active' AND con.visibility = 'private'
				  AND con.created_by = dw.user_id AND dw.platform = ${profile.platform}
				  AND dw.id = r.target_device_worker_id AND dw.id = r.executed_by_device_worker_id
				  AND dw.worker_id = r.claimed_by AND con.connector_key = r.connector_key
			`;
			if (!pin || pin.claimed_by !== req.worker_id || c.var.workerAuthMode !== "user" ||
				pin.user_id !== c.var.workerUserId ||
				(c.var.mcpAuthInfo?.workerId && c.var.mcpAuthInfo.workerId !== req.worker_id)) {
				return c.json({ error: "Forbidden" }, 403);
			}
			if (req.status !== "success" || !pin.current || !profile.validOutput(req.action_output)) {
				req.action_output = undefined;
				req.status = "failed";
				req.error_message = "The browser could not complete this read.";
			}
		}
		if (isBrowserAction) {
			req.action_output = sanitizeBrowserActionOutput(req.action_output);
			req.error_message = sanitizeBrowserText(req.error_message) ?? undefined;
		}
		const materializedActionOutput = req.action_output && !sourceRead && !temporaryQuery
			? await materializeActionOutputAttachments(req.run_id, req.action_output, {
					outputFiles: Array.isArray(req.action_output.attachments)
						? await readRunActionOutputFiles(sql, req.run_id)
						: undefined,
				})
			: undefined;
		// Source rows travel through the run to its waiter; attachments must not
		// become durable artifacts before the transient payload is scrubbed.
    const queryOutput = temporaryQuery && req.status === "success"
      ? readDeviceQueryResult(req.action_output) : null;
    if (temporaryQuery && req.status === "success" && !queryOutput) {
      req.status = "failed";
      req.error_message = "The device returned an invalid SQLite query result.";
      errorCode = "ACTION_FAILED";
    }
		const actionOutput = temporaryQuery ? queryOutput
      : sourceRead ? req.action_output : materializedActionOutput?.output;
    const cardOutput = queryOutput ? {
      row_count: queryOutput.rows.length,
      bytes: Buffer.byteLength(JSON.stringify(queryOutput)),
      truncated: queryOutput.truncated,
    } : actionOutput;
		publishedActionArtifactIds =
			materializedActionOutput?.publishedArtifactIds ?? [];

		// Atomic terminal-state transition with the shared F2 guard (see
		// finalizeRun) AND the operation card supersede in ONE transaction, so a
		// card INSERT failure rolls the run terminal state back instead of
		// leaving a terminal run whose timeline is stuck at the prior card. Both
		// approval-gated and auto action runs carry a card now — an auto run is
		// pre-approved by organization policy, not unrecorded — so both supersede
		// here; only the approval-gated lane fails closed on a missing card,
		// because an auto run created before the dispatch card existed has none
		// and must still finalize. A no-op (0 rows) means the row was already
		// finalized by another path (e.g. waitForDeviceActionRun timed out and
		// marked it 'timeout'). Without it a slow worker could overwrite a
		// gateway-side timeout decision with success — and the caller has already
		// returned timeout to its caller, so the action would double-finalize.
		const updatedRuns = await sql.begin(async (tx) => {
			const rows = await finalizeRun(tx, {
				runId: req.run_id,
				workerId: req.worker_id,
				status: req.status === "success" ? "completed" : "failed",
				extraSet: tx`,
					action_output = ${actionOutput ? tx.json(actionOutput) : null},
					error_message = ${req.error_message ?? null}${errorCode
						? tx`, run_metadata = COALESCE(run_metadata, '{}'::jsonb) || ${tx.json({ error_code: errorCode })}::jsonb`
						: tx``}`,
				returning: tx`id, status, connector_key, exit_reason, exit_code, exit_signal, organization_id, run_type, action_key, approval_status, parent_run_id`,
			});
			if (rows.length === 0) return rows;

			const organizationId = (rows[0] as any)?.organization_id;
			const approvalStatus = (rows[0] as any)?.approval_status;
			const cardBearingRun =
				approvalStatus === "approved" ||
				((rows[0] as any)?.run_type === "action" && approvalStatus === "auto");
			if (organizationId && cardBearingRun && !sourceRead) {
				const newStatus = req.status === "success" ? "completed" : "failed";
				const eventId = await supersedeActionEvent(
					req.run_id,
					organizationId,
					newStatus,
					(operation) => `${operation} — ${newStatus}`,
					(operation) =>
						req.status === "success"
							? `Action completed: ${operation}`
							: `Action failed: ${operation}${req.error_message ? ` — ${req.error_message}` : ""}`,
					req.status === "success"
						? { action_output: cardOutput }
						: { error_message: req.error_message },
					null,
					tx
				);
				if (eventId === undefined && approvalStatus === "approved") {
					throw new Error(
						`Cannot finalize approval run ${req.run_id} as '${newStatus}': its approval card is missing`
					);
				}
			}
			return rows;
		});
		if (updatedRuns.length === 0) {
			await deleteMaterializedArtifacts(publishedActionArtifactIds);
			// The run stays as it closed; only the owner's reminder still goes
			// out, keyed like any other so a retry never repeats it.
			const lateGrant = req.status === "failed" ? readDeviceGrant(actionOutput) : null;
			if (lateGrant) {
				const [claimed] = await sql<{ organization_id: string }>`
					SELECT organization_id FROM runs WHERE id = ${req.run_id} AND claimed_by = ${req.worker_id}
				`;
				if (claimed) await remindDeviceOwner(claimed.organization_id, req.run_id, lateGrant);
			}
			// Either the run was already finalized (timeout race) or the
			// worker isn't the claimant. authorizeRunForWorker already gated
			// ownership, so this is almost always the timeout race; return
			// a clear status so the worker's logs are informative.
			logger.info(
				{
					run_id: req.run_id,
					worker_id: req.worker_id,
					claimed_status: req.status,
				},
				"[completeActionRun] no-op: run already in terminal state (likely gateway timeout)"
			);
			return c.json({ success: false, reason: "already_finalized" });
		}

		// The run transaction committed; wake a waiting device-action waiter for
		// this run. Best-effort: the row stays authoritative and the waiter's
		// unchanged 500ms poll still observes it if the hint is lost.
		await notifyDeviceActionSettled(sql, req.run_id);

		const finalized = updatedRuns[0] as Parameters<typeof logRunFailure>[0] & {
			organization_id: string;
			action_key: string | null;
			parent_run_id: number | null;
		};
		logRunFailure(finalized);
		if (finalized.status === "failed" && finalized.connector_key && finalized.action_key) {
			recordOperationFailure({
				runId: finalized.id,
				organizationId: finalized.organization_id,
				connectorKey: finalized.connector_key,
				operationKey: finalized.action_key,
				errorMessage: operationFailureMessage(finalized.id, req.error_message),
				errorCode,
				parentRunId: finalized.parent_run_id,
			});
		}
		// The action waited for a grant only the device's owner can make.
		const deviceGrant = finalized.status === "failed" ? readDeviceGrant(actionOutput) : null;
		if (deviceGrant) await remindDeviceOwner(finalized.organization_id, finalized.id, deviceGrant);

		// The transaction committed; from here these artifacts are durable run output.
		publishedActionArtifactIds = [];
		const organizationId = (updatedRuns[0] as any)?.organization_id;

		// Content was invalidated by the card supersede, which named the card on
		// commit; an unnamed content key here would re-read every open event page.
		if (organizationId) {
			emit(organizationId, { keys: ["notifications"] });
		}

		if (req.status === "success") logger.info(
			{ run_id: req.run_id, status: req.status },
			"Action run completed"
		);
		return c.json({ success: true });
	} catch (err: unknown) {
		await deleteMaterializedArtifacts(publishedActionArtifactIds);
		throw routeFailure(c, c.json({ error: errorMessage(err) }, 500), err, "[completeActionRun] Error");
	}
}
