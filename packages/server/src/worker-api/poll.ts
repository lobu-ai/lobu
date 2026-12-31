/**
 * POST /api/workers/poll
 *
 * Worker polls for the next available run. Handles device registration/upsert,
 * platform binding, capability authorization, and multi-lane run claiming.
 */

import { validateRecoveryDispatch } from '../lib/browser-recovery';
import { browserProfileForPlatform } from '../connectors/browser-profiles';
import { sourceReadScrubAssignments } from '../lib/device-feed-read-protocol';
import { BROWSER_ACCOUNT_PROBE_METADATA_KEY, connectionBrowserGrant } from '../connectors/browser-resource';
import { authorizeCapabilities, isKnownPlatform, traceparentHeader } from '@lobu/core';
import { Value } from '@sinclair/typebox/value';
import {
  CONNECTOR_HTTP_AUTH_CAPABILITY,
  PollRequestSchema,
  defaultBackendCapacity,
  type PollRequest,
} from '@lobu/core/contracts/worker/protocol';
import type { Context } from 'hono';
import {
  automationTriggerSignals,
  isWorkspaceEventTriggerSignal,
} from '../automations/workspace-event-contract';
import {
  buildDispatchMessage,
  ensureAutomationAgentExists,
  parseAutomationRunPayload,
} from '../automations/automation';
import { advanceScheduleAfterTerminalFailure } from '../automations/schedule-cursor';
import { recordAutomationRunFailure } from '../automations/scheduled-failure-policy';
import { buildAutomationRunWorkerAccess } from '../gateway/services/run-worker-access';
import { readSnapshotJsonl } from '../gateway/services/transcript-snapshot';
import { resolvePublicOrigin } from '../utils/public-origin';
import { buildRequesterUrl } from '../utils/url-builder';
import { getDb, parsePgTextArray, pgTextArray } from '../db/client';
import { renewBusyDeviceClaimHorizons } from '../runs/device-claim-horizon';
import {
  announceFeedAutoPause,
  applyFeedSyncFailure,
  type RecordedFeedSyncFailure,
} from '../connectors/feed-sync-failure';
import { resolveOperationFiles } from '../operations/file-inputs';
import { withEmptyQuotaReceipt } from '../authz/operation-quota-admission';
import { applyRunConnectorPolicyAtClaim, evaluateRunPolicies } from '../authz/operation-run-policy';
import { isAdmissionRetry, PolicyEvaluationNeeded } from '../policies/custom';
import type { Outputs } from '../types/automations';
import { deriveAutomationExtractionSchema } from '../utils/automation-extraction-schema';
import { isTransientDbError, noteDbConnRetry, withDbRetry } from '../db/with-retry';
import { incrementCounter, setGauge } from '../gateway/metrics/prometheus';
import { notifyThreadResponse } from '../gateway/orchestration/turn-liveness';
import type { Env } from '../index';
import { supportsExactPageActivation } from '../runs/page-activation';
import { claimPendingAutomationRun } from '../runs/queue-service';
import { AUTOMATION_RUN_TYPE } from '../runs/run-types';
import { resolveRunSkills } from '../skills/run-skills';
import {
  type MaterializedDueFeedRun,
  materializeDueFeeds,
} from '../scheduled/check-due-feeds';
import { reconcileDeviceCapabilities } from './device-reconcile';
import { deviceSourceAttributionForRun } from './device-source-attribution';
import { sourceFeedContextForRun, receiveFeedNotifications } from '../runs/feed-notifications';
import { reconcileSourceFeedListeners } from '../runs/source-feed-listener';
import { findBundledConnectorFile } from '../utils/connector-catalog';
import { resolveConnectorCode } from '../utils/ensure-connector-installed';
import { resolveDeviceActivationOrgs, resolveDeviceClaimableOrgs } from '../utils/device-claimable-orgs';
import { DEVICE_MOVED_TOMBSTONE } from '../utils/device-pin-tombstones';
import { errorMessage } from '../utils/errors';
import { resolveAuthCredentials } from '../utils/auth-credential-secrets';
import { mergeExecutionConfig, resolveExecutionAuth } from '../utils/execution-context';
import { stripServerOnlyExecutionConfig } from '../tools/admin/automation-execution-config';
import { supersedeActionEvent } from '../tools/admin/approval-events';
import { ADMISSION_RETRY_METADATA_KEY } from '../scheduled/task-definitions';
import logger from '../utils/logger';
import { selectedConnectorVersionArtifactSql } from '../utils/connector-execution-placement';
import { recordLifecycleEvent } from '../utils/insert-event';
import { isCloudMode } from '../utils/cloud-mode';
import { normalizeAdvertisedCapabilities, normalizeAgentKinds } from './shared';
import {
  storedManifestMap,
  validateDeviceConnectorManifests,
  type ManifestClaimAuthorization,
} from './device-manifests';
import type { RunOutcome } from '../runs/run-outcome';
import {
  clientFloorMessage,
  meetsClientVersionFloor,
} from './client-version-floor';
import {
  type ConnectorClaimContext,
  connectorClaimLaneSql,
} from './connector-claim-lanes';
import {
  browserActionContextFromMetadata,
  runScopedBrowserActionContext,
  trustedChromeActionInput,
} from './browser-action-context';
import { recordOperationFailure } from '../runs/operation-failure';
import { GATEWAY_INLINE_OWNER_PREFIX, runClaimFence, runLeaseFence } from '../runs/run-lease';
import { isShuttingDown } from '../lifecycle-state';
import { notifyWorkerWork, waitForWorkerWork } from '../runs/worker-wakeup';
import { insertAgentTurnResponse, agentTurnClaimEligible, agentTurnLockKey, lockAgentTurnRun, nativeSessionBase, releaseNextAgentTurn } from '../runs/agent-turn-inputs';

// A failure at the DISPATCH stage means the agent never ran: the run is not
// evidence about the agent regardless of the message, so no message
// classification applies.
const DISPATCH_FAILURE_OUTCOME: RunOutcome = 'infra_error';

const DUE_FEEDS_LOCK_KEY = 71001;

// Fleet claim virtual time. Each run competes at `created_at` minus its head
// start plus its organization's load penalty, so newer interactive work goes
// ahead of older scheduled work and busy organizations drift back, each by a
// bounded amount: no run waits unboundedly behind work queued after it.
//
// A chat turn or a fleet operation has a caller blocked on the result, and a
// turn still unclaimed after the reaper's 120s start window fails the user's
// reply; 5 minutes covers that window with margin while a sync, which only
// delays a refresh, waits at most 5 minutes behind newer interactive work.
const INTERACTIVE_CLAIM_HEAD_START_SECONDS = 5 * 60;
// Embedding backfill is background catch-up: it yields to work queued up to
// 10 minutes after it, then takes its turn instead of starving behind syncs.
const BACKGROUND_CLAIM_SETBACK_SECONDS = 10 * 60;
// Each fleet slot an organization already holds moves its queued work a
// minute later: a turn from an organization with one run in flight keeps 240s
// of its head start, one with five loses all of it.
const FLEET_LOAD_PENALTY_SECONDS = 60;

/** A feed's health as its claim found it, before the claim stamped it pending. */
interface FeedHealth {
  last_sync_status: string | null;
  last_error: string | null;
  last_error_code: string | null;
}

/**
 * Put a claimed run back in the queue because its poll was dropped before the
 * job was sent, so no worker can be running it. Fenced on that exact claim.
 *
 * The usage-limit receipt and the conversation's record of the operation stay:
 * both are keyed to this run, so the next claim replays the receipt instead of
 * counting the call twice.
 */
async function releaseUndeliveredClaim(params: {
  runId: number;
  workerId: string;
  claimedAt: string;
  feedHealth: FeedHealth | null;
}): Promise<boolean> {
  const { runId, workerId, claimedAt, feedHealth } = params;
  return getDb().begin(async (tx) => {
    const [released] = await tx<{ feed_id: number | null }>`
      UPDATE runs
      SET status = 'pending',
          claimed_by = NULL,
          claimed_at = NULL,
          last_heartbeat_at = NULL,
          executed_by_device_worker_id = NULL
      WHERE id = ${runId}
        ${runClaimFence(tx, { claimedBy: workerId, claimedAt, status: 'running' })}
      RETURNING feed_id
    `;
    if (!released) return false;
    if (feedHealth) {
      await tx`
        UPDATE feeds
        SET last_sync_status = ${feedHealth.last_sync_status},
            last_error = ${feedHealth.last_error},
            last_error_code = ${feedHealth.last_error_code},
            updated_at = current_timestamp
        WHERE id = ${released.feed_id} AND last_sync_status = 'pending'
      `;
    }
    await notifyWorkerWork(tx);
    return true;
  });
}

/**
 * Fail a run that this worker already claimed. Approval-gated actions also
 * have a durable card, so the run failure and failed-card supersede share one
 * short transaction. When `chargeSyncFeed` is set, a sync run's feed charge
 * also joins that transaction (feed-sync-failure.ts), so the run cannot go
 * terminal beside the uncharged feed that its claim stamped 'pending'. An
 * Automation run likewise counts toward the scheduled-failure pause and moves
 * the cron cursor: with the cursor left due, the next tick would create the
 * same failing run again every minute. Other worker lanes retain the existing
 * single-row terminal transition.
 */
export async function failClaimedWorkerRun(params: {
  runId: number;
  workerId: string;
  errorMessage: string;
  chargeSyncFeed?: boolean;
}): Promise<boolean> {
  const sql = getDb();
  let delivered = false;
  let recordedFeedFailure: RecordedFeedSyncFailure | null = null;
  const operationFailures: Parameters<typeof recordOperationFailure>[0][] = [];
  const transitioned = await sql.begin(async (tx) => {
    const nativeRun = await lockAgentTurnRun(tx, params.runId, true);
    const rows = await tx<{
      organization_id: string;
      run_type: string;
      approval_status: string;
      action_key: string | null;
      feed_id: number | null;
      dry_run: boolean;
      automation_id: string | number | null;
      dispatch_source: string | null;
      executor_kind: string | null;
      connector_key: string | null;
      parent_run_id: number | null;
    }>`
      UPDATE runs
      SET status = ${nativeRun?.run_metadata?.cancel_requested_at ? 'cancelled' : 'failed'},
          outcome = ${nativeRun?.run_metadata?.cancel_requested_at ? null : DISPATCH_FAILURE_OUTCOME},
          completed_at = current_timestamp,
          error_message = ${params.errorMessage},
          ${sourceReadScrubAssignments(tx)}
      WHERE id = ${params.runId}
        ${runLeaseFence(tx, params.workerId)}
      RETURNING organization_id, run_type, approval_status, action_key, feed_id, dry_run,
                automation_id, approved_input->>'dispatch_source' AS dispatch_source,
                approved_input->'executor'->>'kind' AS executor_kind,
                connector_key, parent_run_id
    `;
    if (rows.length === 0) return false;

    if (nativeRun) {
      await releaseNextAgentTurn(tx, nativeRun);
      delivered = await insertAgentTurnResponse(tx, nativeRun, {
        error: nativeRun.run_metadata?.cancel_requested_at ? 'agent turn cancelled' : params.errorMessage,
      });
    }
    const row = rows[0];
    if (params.chargeSyncFeed && row.run_type === 'sync' && row.feed_id && !row.dry_run) {
      recordedFeedFailure = await applyFeedSyncFailure(tx, {
        feedId: Number(row.feed_id),
        errorMessage: params.errorMessage,
        errorCode: null,
        runId: params.runId,
      });
    }
    if (row.run_type === AUTOMATION_RUN_TYPE && row.automation_id != null) {
      const automationId = Number(row.automation_id);
      await recordAutomationRunFailure(tx, automationId, {
        dispatchSource: row.dispatch_source,
        executorKind: row.executor_kind,
      });
      await advanceScheduleAfterTerminalFailure(tx, automationId, row.dispatch_source);
    }
    // Both approval-gated and auto action runs carry an operation card, so a
    // pre-dispatch failure supersedes either. Only the approval-gated lane
    // fails closed on a missing card: an auto run created before the dispatch
    // card existed has none and must still reach a terminal state.
    if (
      row.run_type === 'action' &&
      (row.approval_status === 'approved' || row.approval_status === 'auto')
    ) {
      const eventId = await supersedeActionEvent(
        params.runId,
        row.organization_id,
        'failed',
        (operation) => `${operation} — failed`,
        (operation) => `Action failed before worker dispatch: ${operation} — ${params.errorMessage}`,
        { error_message: params.errorMessage },
        null,
        tx
      );
      if (eventId === undefined && row.approval_status === 'approved') {
        throw new Error(
          `Cannot fail approval run ${params.runId}: its approval card is missing`
        );
      }
    }
    if (row.run_type === 'action' && row.connector_key && row.action_key) {
      operationFailures.push({
        runId: params.runId,
        organizationId: row.organization_id,
        connectorKey: row.connector_key,
        operationKey: row.action_key,
        errorMessage: params.errorMessage,
        parentRunId: row.parent_run_id,
      });
    }
    return true;
  });
  if (delivered) await notifyThreadResponse();
  // The waiting caller is handed this failure's fingerprint to cite.
  for (const failure of operationFailures) recordOperationFailure(failure);
  await announceFeedAutoPause(recordedFeedFailure);
  return transitioned;
}

/** jsonb columns arrive as objects, text columns as JSON strings — normalize to an object or null. */
function parseClaimJson(raw: unknown): Record<string, unknown> | null {
  if (raw == null) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Device executors do not use the server-side worker filesystem, so compose the
 * same frozen snapshots into their per-run task at dispatch time. This does not
 * mutate or conflate the stored fields: `prompt` remains the author's task
 * statement and `skills` remain individually diffable on the version.
 */
function formatDeviceAutomationInstructions(
  prompt: string | null,
  rawSkills: unknown
): string | null {
  const skills = resolveRunSkills({ kind: 'automation_version', skills: rawSkills });
  if (skills.length === 0) return prompt;
  const skillSections = skills.map(
    (skill) => `### ${skill.name}\n\n${skill.content}`
  );
  return [
    ...(prompt?.trim() ? [prompt] : []),
    '## Pinned Automation skills',
    'These frozen skills are part of this Automation version. Follow every one when performing the task.',
    ...skillSections,
  ].join('\n\n');
}

/**
 * POST /api/workers/poll
 *
 * Worker polls for next available sync run.
 * Returns run details or empty response if no runs available.
 */
export async function pollWorkerJob(c: Context<{ Bindings: Env }>) {
  const pollStartedAt = performance.now();
  let worker_id: string;
  let capabilities: Record<string, boolean> = {};
  let platform: string | null = null;
  let app_version: string | null = null;
  let label: string | null = null;
  let capacityAvailable: number | null = null;
  let waitSeconds = 0;
  let backendCapacity: Record<string, number> = {};
  let backendCapacityProvided = false;
  let connectorManifestsProvided = false;
  let connectorManifestsRaw: unknown;
  let feedNotifications: NonNullable<PollRequest['feed_notifications']> = [];
  // Agent CLIs this device can spawn. `null` is NOT the same as `[]`: null means
  // the client never told us (today that is every client except the
  // connector-worker daemon — the Mac app, the Chrome bridge, older daemons)
  // and must stay as claimable as it is today, while `[]` means it told us and
  // can run nothing.
  let agentKinds: string[] | null = null;
  try {
    const rawBody = await c.req.json<unknown>();
    if (!Value.Check(PollRequestSchema, rawBody)) {
      const first = Value.Errors(PollRequestSchema, rawBody).First();
      return c.json(
        {
          error: first
            ? `${first.path || '(root)'} ${first.message}`.trim()
            : 'Invalid request body',
        },
        400
      );
    }
    const body = rawBody as PollRequest;
    worker_id = body.worker_id;
    capabilities = body.capabilities ?? {};
    platform = body.platform ?? null;
    app_version = body.app_version ?? null;
    label = body.label ?? null;
    capacityAvailable = body.capacity_available ?? null;
    waitSeconds = body.wait_seconds ?? 0;
    backendCapacity = body.backend_capacity ?? {};
    backendCapacityProvided = Object.hasOwn(body, 'backend_capacity');
    connectorManifestsProvided = Object.hasOwn(body, 'connector_manifests');
    connectorManifestsRaw = body.connector_manifests;
    feedNotifications = body.feed_notifications ?? [];
    agentKinds = normalizeAgentKinds(body.agent_kinds);
  } catch {
    return c.json({ error: 'Invalid or missing JSON body' }, 400);
  }

  // postgres.js renders a bound JS array as a bare comma list, which Postgres
  // rejects for text[]; the repo's array params go through pgTextArray. NULL
  // must stay NULL — that's the "never advertised" case the lane keys on.
  const agentKindsParam = agentKinds === null ? null : pgTextArray(agentKinds);
  const sql = getDb();
  // Capability set the worker advertised, used to filter on
  // connector_definitions.required_capability.
  const advertisedCapabilities = normalizeAdvertisedCapabilities(capabilities);
  // Trusted fleet workers (WORKER_API_TOKEN) run the no-capability cloud
  // connectors too, so '' (a NULL required_capability becomes '' via COALESCE
  // below) belongs in their match set. User-scoped workers — the Lobu Mac
  // Bridge, anything in `workerAuthMode === 'user'` — are *device* workers:
  // they may ONLY claim runs whose connector declares a `required_capability`
  // they advertise, never the embedded-server connectors. So '' is excluded for them,
  // which means a bridge with no granted capabilities claims *nothing* instead
  // of hijacking-and-failing arbitrary embedded-server connector runs (e.g. hackernews).
  // Local/personal-install fallback. When WORKER_API_TOKEN is unset, a device
  // worker whose token fails auth doesn't 401 — the /api/workers/* middleware
  // degrades it to `anonymous` (workerUserId = null), which previously skipped
  // the device_workers upsert + reconcileDeviceCapabilities below, so device
  // connectors (Screen Time, Photos, …) silently never wired up. In a non-cloud
  // install, re-anchor an anonymous poll to the user that already owns this
  // worker_id and treat it as a device worker END-TO-END (platform binding,
  // capability allowlist, org-scoped claims, registration) — not as a
  // trusted/anonymous fleet worker. Cloud (LOBU_CLOUD_MODE) stays strict: a poll
  // must carry a user-scoped token, so a known worker_id can't be spoofed across
  // tenants.
  let anonLocalUserId: string | null = null;
  let anonLocalOrgId: string | null = null;
  if (c.var.workerAuthMode === 'anonymous' && worker_id && !isCloudMode()) {
    const owner = (await sql`
      SELECT user_id, organization_id FROM device_workers
      WHERE worker_id = ${worker_id} LIMIT 1
    `) as unknown as Array<{ user_id: string; organization_id: string | null }>;
    if (owner.length > 0) {
      anonLocalUserId = owner[0].user_id;
      anonLocalOrgId = owner[0].organization_id;
      logger.info(
        { worker_id, user_id: anonLocalUserId },
        '[pollWorkerJob] local (non-cloud) anonymous device poll → treating as device worker for existing owner'
      );
    }
  }
  // A re-anchored local poll is a device (user-scoped) worker for every check
  // below, so platform binding / capability authorization / org-scoped claiming
  // all apply exactly as for a signed-in device.
  const isUserScopedWorker = c.var.workerAuthMode === 'user' || anonLocalUserId != null;
  // First-party client version floor (see client-version-floor.ts). Same
  // user-scoped predicate as every check below, so re-anchored anonymous
  // local polls are gated too; fleet workers are never gated. Below-floor
  // user devices fail LOUD here, before claiming anything, so an outdated
  // client can never silently misbehave in the claim lanes.
  if (isUserScopedWorker && !meetsClientVersionFloor(platform, app_version)) {
    return c.json(
      {
        error: 'upgrade_required',
        error_description: clientFloorMessage(platform),
      },
      409
    );
  }
  // Effective device identity: the token's user/org when user-scoped, else the
  // re-anchored local owner.
  const effectiveWorkerUserId = c.var.workerUserId ?? anonLocalUserId;
  const effectiveWorkerOrgIds = c.var.workerOrgIds ?? (anonLocalOrgId ? [anonLocalOrgId] : null);
  const effectiveTokenOrgId = c.var.organizationId ?? anonLocalOrgId;
  // User-scoped (device) callers must post a non-empty worker_id. An empty
  // or missing id would otherwise let a bound PAT (see below) sidestep the
  // binding check by claiming all worker rows under `(user_id, "")`.
  if (isUserScopedWorker && (!worker_id || worker_id.length === 0)) {
    return c.json({ error: 'worker_id is required' }, 400);
  }
  // Worker-id binding: when the caller's PAT was minted via
  // /api/me/devices/mint-child-token, its row in personal_access_tokens
  // carries a non-NULL `worker_id`. The poll body must use the same id —
  // otherwise the caller could escape platform binding by registering
  // arbitrary fresh worker_ids and picking their own platform on each.
  // Comparing unconditionally (not `&& worker_id`) catches the empty-string
  // case too.
  const boundWorkerId = c.var.mcpAuthInfo?.workerId ?? null;
  if (boundWorkerId && boundWorkerId !== worker_id) {
    return c.json(
      {
        error: 'worker_id_mismatch',
        error_description: `this token is bound to worker_id '${boundWorkerId}'`,
      },
      403
    );
  }
  // Platform binding: once a (user_id, worker_id) row has set its platform,
  // subsequent polls cannot change it. Without this lock a chrome-extension
  // PAT could post `platform: "macos"` and unlock the macOS allowlist —
  // the gateway's capability authorization would otherwise believe the
  // self-reported platform. We read the stored platform first, reject
  // mismatches, and use the stored value for authorization.
  let effectivePlatform: string | null = platform;
  if (isUserScopedWorker && effectiveWorkerUserId && worker_id) {
    const existing = (await sql`
      SELECT platform FROM device_workers
      WHERE user_id = ${effectiveWorkerUserId} AND worker_id = ${worker_id}
      LIMIT 1
    `) as unknown as Array<{ platform: string | null }>;
    if (existing.length > 0 && existing[0].platform) {
      if (platform && platform !== existing[0].platform) {
        return c.json(
          {
            error: 'platform_mismatch',
            error_description: `worker is bound to platform '${existing[0].platform}'`,
          },
          403
        );
      }
      effectivePlatform = existing[0].platform;
    }
  }
  // An omitted map means a client that predates the field; mirror what a daemon
  // would have advertised. Capacity now covers only server-shipped compiled
  // code, so it no longer varies by platform — a connector the endpoint
  // implements itself needs no advertised backend at all.
  if (!backendCapacityProvided) {
    backendCapacity = defaultBackendCapacity();
  }
  // For user-scoped (device) workers, authorize the advertised capability set
  // against the platform-specific allowlist in @lobu/core. Anything outside
  // the allowlist for the device's reported platform is silently dropped —
  // a chrome-extension can't claim `os.shell`, an iOS bridge can't claim
  // `browser.debugger`, etc. Trusted-fleet workers (no platform) skip this.
  let authorizedCapabilities = advertisedCapabilities;
  if (isUserScopedWorker) {
    const auth = authorizeCapabilities(effectivePlatform, advertisedCapabilities);
    authorizedCapabilities = auth.authorized;
    if (auth.dropped.length > 0) {
      logger.warn(
        { worker_id, platform: effectivePlatform, dropped: auth.dropped },
        '[pollWorkerJob] dropped capabilities not allowed for platform'
      );
    }
  }
  const capabilityMatchSet = isUserScopedWorker
    ? authorizedCapabilities
    : [''].concat(authorizedCapabilities);

  // Capability negotiation for DB-egress-hardened connectors (postgres, future
  // warehouses). A run for one of these connectors opens a raw tenant DB socket
  // and depends on the worker enforcing block-private egress. During a rolling
  // deploy a NEW gateway must NOT hand such a run to an OLD fleet worker that
  // predates the hardening (it would default to allow-private and reopen
  // private-IP/plaintext egress). Read the RAW advertised map — this is a fleet
  // worker, not a device-authorized one, so the platform-authorized set does not
  // apply. Gated in the shared fleet claim lane; only active in cloud mode.
  const workerHardensDbEgress = capabilities.db_egress_hardening === true;
  const workerSupportsHttpAuth =
    !isUserScopedWorker && capabilities[CONNECTOR_HTTP_AUTH_CAPABILITY] === true;

  // An agent turn runs Lobu's own agent-session guest bundle through
  // IsolateExecutor. `executeRun`'s default arm is a connector sync, so a
  // daemon that predates this lane would claim the row and then fail it as a
  // malformed connector run. Gate the claim on the worker SAYING it can run
  // one: the two sides agree by string equality, so an old worker simply never
  // matches. Fleet only — an agent turn carries the org's provider proxy and
  // has no business on a user's device.
  const workerRunsAgentTurns = capabilities.agent_turn === true;

  // Device-worker registry: upsert device_workers row for user-scoped workers
  // so /api/me/devices can enumerate them. Also ensure advertised capability
  // connectors are fully wired. Best-effort — never fail the poll.
  //
  // `deviceWorkerId` is this device's surrogate id; a pending run whose
  // connection is pinned to it (connections.device_worker_id) is claimable
  // regardless of the connector's required_capability — that's how an
  // otherwise-embedded connector (Reddit, …) ends up running on a chosen device.
  // Device home org: the workspace the device's token was issued for (or, for a
  // re-anchored local device, the org it already lives in). The upsert COALESCEs
  // to the owner's personal org when null, and sets the home only on first
  // registration; moving an existing device is the Devices-page action.
  const registrationUserId = effectiveWorkerUserId;
  const registrationOrgId = effectiveTokenOrgId;

  let deviceWorkerId: string | null = null;
  const profile = browserProfileForPlatform(effectivePlatform);
  if (profile && (c.var.workerAuthMode !== 'user' || !registrationUserId || !registrationOrgId)) {
    return c.json({ error: 'A workspace-bound device grant is required' }, 403);
  }
  let manifestClaimAuthorizations: ManifestClaimAuthorization[] = [];
  if (registrationUserId) {
    try {
      const incomingCaps = authorizedCapabilities;
      const manifestValidation = connectorManifestsProvided
        ? validateDeviceConnectorManifests({
            platform: effectivePlatform,
            capabilities: incomingCaps,
            manifests: connectorManifestsRaw,
          })
        : null;
      // An explicitly empty array is an authoritative "this device serves no
      // connectors". A payload the validator rejected is not: replacing the
      // last good inventory with {} would make reconcile archive working
      // definitions because a malformed poll looked like removal.
      const connectorManifestsAccepted = manifestValidation?.accepted === true;
      if (profile && (!manifestValidation?.accepted || !manifestValidation.manifests.length ||
          !incomingCaps.includes(profile.capability))) {
        return c.json({ error: 'Missing or unsupported browser profile manifest' }, 400);
      }
      const connectorManifestMap = connectorManifestsAccepted
        ? storedManifestMap(manifestValidation.manifests)
        : null;
      // Each entry is stamped with a fresh received_at, so the inventory is
      // compared by manifest hash alone.
      const advertisedManifestHashes = Object.fromEntries(
        Object.entries(connectorManifestMap ?? {}).map(([key, entry]) => [key, entry.manifest_hash])
      );

      // `xmax = 0` on the RETURNING row distinguishes a brand-new device
      // registration from a routine poll-update so we only emit the
      // `device:created` lifecycle event once per device.
      const upsertDevice = () => sql`
        INSERT INTO device_workers (user_id, worker_id, platform, app_version, capabilities, label, organization_id, connector_manifests, agent_kinds)
        VALUES (
          ${registrationUserId}, ${worker_id}, ${platform}, ${app_version},
          ${sql.json(incomingCaps)}, ${label},
          COALESCE(
            ${registrationOrgId}::text,
            (SELECT id FROM organization WHERE (metadata::jsonb)->>'personal_org_for_user_id' = ${registrationUserId} LIMIT 1)
          ),
          ${sql.json(connectorManifestMap ?? {})},
          ${agentKindsParam}::text[]
        )
        ON CONFLICT (user_id, worker_id) DO UPDATE SET
          -- platform is set-once: COALESCE preserves the original value,
          -- so a compromised PAT can't re-platform a Chrome worker into a
          -- macOS one to unlock OS capabilities. The mismatch check above
          -- already rejects deliberate attempts; this is defense-in-depth
          -- against a race between the SELECT and the UPSERT.
          platform = COALESCE(device_workers.platform, EXCLUDED.platform),
          app_version = EXCLUDED.app_version,
          capabilities = EXCLUDED.capabilities,
          -- label is deliberately absent: it is recorded on insert and owned by
          -- the user afterwards (PATCH /api/me/devices/:id). A heartbeat that
          -- wrote it back would clobber a Devices-page rename on the next poll,
          -- since a headless daemon self-reports its hostname every time.
          -- A legacy NULL home is the personal workspace, even when a re-pair
          -- presents a credential bound to a team workspace.
          organization_id = COALESCE(
            device_workers.organization_id,
            (SELECT id FROM organization WHERE (metadata::jsonb)->>'personal_org_for_user_id' = ${registrationUserId} LIMIT 1),
            EXCLUDED.organization_id
          ),
          -- Large inventories are stored out of line, so writing
          -- an unchanged copy back costs a fresh out-of-line copy per heartbeat.
          -- Keep the stored value unless an advertised manifest hash differs.
          connector_manifests = CASE
            WHEN ${connectorManifestsAccepted}
              AND ${sql.json(advertisedManifestHashes)}::jsonb IS DISTINCT FROM (
                SELECT COALESCE(jsonb_object_agg(stored.key, stored.value->'manifest_hash'), '{}'::jsonb)
                FROM jsonb_each(
                  CASE WHEN jsonb_typeof(device_workers.connector_manifests) = 'object'
                    THEN device_workers.connector_manifests
                    ELSE '{}'::jsonb
                  END
                ) AS stored
              )
              THEN EXCLUDED.connector_manifests
            ELSE device_workers.connector_manifests
          END,
          -- Only overwrite when the device actually advertised. A client that
          -- stops sending the field (a downgraded build) must not erase what a
          -- capable client already told us.
          agent_kinds = COALESCE(EXCLUDED.agent_kinds, device_workers.agent_kinds),
          last_seen_at = now()
        RETURNING id, organization_id, (xmax = 0) AS inserted
      `;
      const upserted = (await upsertDevice().catch((err) => {
        if (!isTransientDbError(err)) throw err;
        // Recreate the idempotent heartbeat write once on a fresh connection.
        // withDbRetry allows two retries; keep this path to a single retry.
        noteDbConnRetry('poll.device_upsert', 1, err as Error);
        return upsertDevice();
      })) as unknown as Array<{
        id: string;
        organization_id: string | null;
        inserted: boolean;
      }>;
      deviceWorkerId = upserted[0]?.id ?? null;
      // Known gap: a CONNECTION_CLOSED can mean the first write already
      // committed, in which case the retry updates an existing row and reports
      // inserted=false, so device:created is skipped for that one new device.
      // device_workers has no creation timestamp to tell the cases apart.
      if (upserted[0]?.inserted && upserted[0]?.organization_id) {
        recordLifecycleEvent({
          organizationId: upserted[0].organization_id,
          entityType: 'device',
          op: 'created',
          entityId: upserted[0].id,
          summary: `Device "${label ?? worker_id}" registered`,
          extra: { platform, worker_id, app_version },
          createdBy: registrationUserId,
        });
      }

      // Reconcile this user's device connectors against the capabilities their
      // whole fleet currently advertises: auto-wire / re-activate the ones that
      // are present (cheap fast path, also heals partially-wired state), pause
      // the ones that have gone away. The just-upserted row above is already
      // visible to this query, so the polling device's capabilities count.
      const reconciliationStartedAt = performance.now();
      try {
        manifestClaimAuthorizations = await reconcileDeviceCapabilities(
          registrationUserId,
          deviceWorkerId
        );
      } finally {
        setGauge(
          'lobu_device_manifest_reconciliation_duration_ms',
          performance.now() - reconciliationStartedAt
        );
      }
    } catch (err) {
      logger.error(
        { worker_id, err: errorMessage(err) },
        '[pollWorkerJob] device_workers upsert failed (non-fatal)'
      );
    }
    if (!deviceWorkerId) {
      try {
        const existing = (await sql`
          SELECT id FROM device_workers
          WHERE user_id = ${registrationUserId} AND worker_id = ${worker_id}
          LIMIT 1
        `) as unknown as Array<{ id: string }>;
        deviceWorkerId = existing[0]?.id ?? null;
      } catch (err) {
        logger.error(
          { worker_id, err: errorMessage(err) },
          '[pollWorkerJob] deviceWorkerId fallback lookup failed (non-fatal)'
        );
      }
    }
  }

  // User-scoped workers (e.g. Lobu for Mac) can only claim runs in the
  // org their token is bound to, plus the user's personal org — the set is
  // computed in the /api/workers/* auth
  // middleware. Trusted workers (matched WORKER_API_TOKEN) and anonymous
  // local-dev requests see all pending runs — preserving the existing
  // server-side worker fleet semantics.
  //
  // Cross-org device pins: also let the device claim runs in any org where it
  // has a pinned automation/connection AND its owner is still a member of that
  // org. The pin IS the owner's consent — `evaluateDeviceWorkerAccess` only
  // lets a device's owner attach it — so this keeps the device anchored to its
  // home + personal org while serving automations it was explicitly attached to in
  // other orgs the owner belongs to. The membership join revokes access
  // automatically if the owner later leaves the org. Within-org claiming still
  // follows the pinned/capability rules below, so the device only ever runs the
  // resource it was actually pinned to.
  let claimableOrgIds = effectiveWorkerOrgIds;
  if (isUserScopedWorker && deviceWorkerId && effectiveWorkerUserId) {
    try {
      claimableOrgIds = await resolveDeviceClaimableOrgs(sql, {
        deviceWorkerId,
        ownerUserId: effectiveWorkerUserId,
        baseOrgIds: effectiveWorkerOrgIds ?? [],
      });
    } catch (err) {
      // Non-fatal: fall back to the base [bound, personal] scope.
      logger.warn(
        { worker_id, err: errorMessage(err) },
        '[pollWorkerJob] cross-org pinned-scope lookup failed'
      );
    }
  }
  // Org scope applies to every device (user-scoped) worker — including a
  // re-anchored local device, whose org is claimableOrgIds. A signed-in
  // worker with no org in scope can claim nothing; a re-anchored device with no
  // org falls through to the empty-array gate (claims only by capability).
  const hasEmptyUserOrgScope =
    c.var.workerAuthMode === 'user' && (!claimableOrgIds || claimableOrgIds.length === 0);
  const orgScopeActive = isUserScopedWorker;
  // Always pass a non-empty array to ANY() to keep the SQL valid; the gate
  // below only activates when orgScopeActive is true.
  //
  // Two scopes: `orgScopeIds` (widened with cross-org pins) gates the
  // explicitly-PINNED claim branches — the pin is the owner's consent.
  // `baseOrgScopeIds` (token's bound + personal org only) gates the UNPINNED
  // capability-matched branch, so a single pin in org B does NOT also let the
  // device claim unrelated unpinned device-connector runs in org B. That
  // branch further admits personal workspaces only (connector-claim-lanes.ts):
  // team device connections are pinned per device.
  const orgScopeIds = orgScopeActive && claimableOrgIds ? claimableOrgIds : [''];
  const baseOrgScopeIds =
    orgScopeActive && effectiveWorkerOrgIds && effectiveWorkerOrgIds.length > 0
      ? effectiveWorkerOrgIds
      : [''];
  const connectorClaimContext: ConnectorClaimContext = {
    isUserScopedWorker,
    deviceWorkerId,
    workerPlatform: effectivePlatform,
    authorizedCapabilities,
    capabilityMatchSet,
    manifestClaimAuthorizations,
    allowLegacyManifestCapabilityClaims:
      isUserScopedWorker &&
      !connectorManifestsProvided &&
      effectivePlatform !== 'chrome-extension' &&
      effectivePlatform !== 'headless',
    orgScopeIds,
    baseOrgScopeIds,
    workerHardensDbEgress,
    workerSupportsHttpAuth,
    backendCapacity,
  };
  const workerKind = isUserScopedWorker ? 'device' : 'fleet';
  // `platform` is self-reported in the poll body and is only pinned to the
  // stored value once a device_workers row exists, so it must be collapsed to
  // the known set before it becomes a metric label — an unbounded label value
  // both blows up series cardinality and is emitted unescaped by
  // getMetricsText().
  const platformLabel = effectivePlatform
    ? isKnownPlatform(effectivePlatform)
      ? effectivePlatform
      : 'unknown'
    : 'none';
  incrementCounter('lobu_worker_polls_total', {
    worker_kind: workerKind,
    platform: platformLabel,
  });
  // Receiving source activity is independent of the device's run capacity.
  // This also renews/revokes idle source bindings without opening a new API.
  let feedReceiptMetadata: { feed_notification_receipts?: Awaited<ReturnType<typeof receiveFeedNotifications>> } = {};
  try {
    if (feedNotifications.length > 0) {
      feedReceiptMetadata = { feed_notification_receipts: isUserScopedWorker && deviceWorkerId
        ? await receiveFeedNotifications(sql, feedNotifications, deviceWorkerId, orgScopeIds)
        : feedNotifications.map((notice) => ({ feed_id: notice.feed_id, connection_id: notice.connection_id, feed_key: notice.feed_key, notification_id: notice.notification_id, active: false })) };
    }
    if (isUserScopedWorker && deviceWorkerId && effectivePlatform === 'chrome-extension') {
      await reconcileSourceFeedListeners(sql, deviceWorkerId, orgScopeIds, feedNotifications.map(notice => notice.feed_id));
    }
  } catch (error) {
    // The source retains unacknowledged records for retry. Optional source work
    // must not prevent this device from claiming its other operations.
    logger.warn({ deviceWorkerId, err: errorMessage(error) }, 'Source feed activity reconciliation failed');
  }
  if (capacityAvailable === 0) {
    // Keep authorized work pinned to a full device claimable while it polls.
    // On failure they lapse on schedule, exactly as before this renewal.
    if (isUserScopedWorker && deviceWorkerId) {
      try {
        await renewBusyDeviceClaimHorizons(sql, deviceWorkerId, orgScopeIds);
      } catch (err) {
        logger.warn(
          { deviceWorkerId, err: errorMessage(err) },
          '[pollWorkerJob] busy-device claim horizon renewal failed'
        );
      }
    }
    return c.json({
      next_poll_seconds: 10,
      ...feedReceiptMetadata,
      ...(effectivePlatform === 'chrome-extension' ? { page_activations: [] } : {}),
    });
  }
  if (hasEmptyUserOrgScope) {
    // No org in scope — nothing this worker can ever claim. The rejection is
    // deferred to here (rather than returning at the check above) so the poll
    // is still counted: "this worker is alive but claims nothing" and "this
    // worker stopped polling" must not look identical on the metric.
    return c.json({
      next_poll_seconds: 30,
      ...feedReceiptMetadata,
      ...(effectivePlatform === 'chrome-extension' ? { page_activations: [] } : {}),
    });
  }

  // Rebuildable: a held poll answers up to WORKER_POLL_MAX_WAIT_SECONDS after
  // this first ran, and page activations created during that hold must not be
  // missing from the response that ends it — the extension REPLACES its cached
  // hint list from this field, so a stale list silently drops them.
  const buildPollMetadata = async () => {
    const pageActivations =
      isUserScopedWorker && effectivePlatform === 'chrome-extension' && supportsExactPageActivation(app_version)
        ? (
            await sql<{ run_id: number; urls: string | string[] }>`
            SELECT id AS run_id, activation_target_urls AS urls
            FROM runs
            WHERE organization_id = ANY(${pgTextArray(
              deviceWorkerId && effectiveWorkerUserId
                ? await resolveDeviceActivationOrgs(sql, {
                    deviceWorkerId,
                    ownerUserId: effectiveWorkerUserId,
                  })
                : orgScopeIds
            )}::text[])
              AND NOT EXISTS (
                SELECT 1 FROM connections moved
                WHERE moved.id = runs.connection_id
                  AND moved.error_message = ${DEVICE_MOVED_TOMBSTONE}
              )
              AND created_by_user_id = ${effectiveWorkerUserId}
              AND run_type = 'action'
              AND status = 'pending'
              AND approval_status IN ('auto', 'approved')
              AND activation_kind = 'page_visit'
              AND (target_device_worker_id IS NULL OR target_device_worker_id = ${deviceWorkerId}::uuid)
              AND run_metadata->>'page_activation_identity' = 'exact'
              AND activated_at IS NULL
              AND expires_at > current_timestamp
            ORDER BY expires_at, id
            LIMIT 100
          `
          ).map((row) => ({
            run_id: Number(row.run_id),
            urls: parsePgTextArray(row.urls),
          }))
        : // An extension that cannot verify the exact target itself gets an
          // empty list rather than no field: that is what makes it drop the
          // hints it already cached from a lossily-normalized target.
          effectivePlatform === 'chrome-extension'
          ? []
          : undefined;
    return {
      ...feedReceiptMetadata,
      ...(pageActivations === undefined ? {} : { page_activations: pageActivations }),
    };
  };
  let pollMetadata = await buildPollMetadata();

  const lostClaim = new Error('Worker claim is no longer eligible');
  const claimNextPendingRun = async () =>
    sql.begin(async (tx) => {
      // Fleet slots are shared by every organization. Among already-eligible
      // rows the fleet takes auth first (it unblocks a connection), then the
      // earliest virtual time: enqueue time shifted by run type and by the
      // organization's fleet load (see the constants above). One bounded key
      // instead of load-then-age tiers, so a busy organization's chat turn
      // still beats other organizations' recent syncs. A device serves only
      // its own scope and keeps the plain age order.
      //
      // The load counts in-flight rows in the fleet lanes (whether or not this
      // worker advertises each one) that actually hold a fleet slot: not ones
      // a device executes, and not ones the gateway runs inline. It keys on
      // the executor, not the target: a browser-affinity sync targets a device
      // but runs on the fleet. Only claimed/running rows are read (through the
      // status index), never history.
      const fleetOrgLoad = isUserScopedWorker ? tx`` : tx`
        LEFT JOIN (
          SELECT active.organization_id, count(*) AS active_runs
          FROM runs active
          WHERE active.status IN ('claimed', 'running')
            AND active.run_type IN ('auth', 'action', 'sync', 'agent_turn', 'embed_backfill')
            AND active.executed_by_device_worker_id IS NULL
            AND NOT starts_with(COALESCE(active.claimed_by, ''), ${GATEWAY_INLINE_OWNER_PREFIX})
          GROUP BY active.organization_id
        ) org_load ON org_load.organization_id = r.organization_id`;
      const claimOrder = isUserScopedWorker
        ? tx`CASE WHEN r.run_type = 'auth' THEN 0 ELSE 1 END, r.created_at ASC`
        : tx`
          CASE WHEN r.run_type = 'auth' THEN 0 ELSE 1 END,
          r.created_at - CASE
            WHEN r.run_type IN ('agent_turn', 'action')
              THEN ${INTERACTIVE_CLAIM_HEAD_START_SECONDS}::int * interval '1 second'
            WHEN r.run_type = 'embed_backfill'
              THEN ${-BACKGROUND_CLAIM_SETBACK_SECONDS}::int * interval '1 second'
            ELSE interval '0'
          END
            + COALESCE(org_load.active_runs, 0) * ${FLEET_LOAD_PENALTY_SECONDS}::int * interval '1 second',
          r.id ASC`;
      const candidates = await tx`
      WITH next_run AS (
        SELECT r.id, r.run_type, r.automation_id, r.organization_id,
          r.action_input->'turn'->>'agent_id' AS turn_agent_id,
          r.action_input->'turn'->>'conversation_id' AS turn_conversation_id
        FROM runs r
        ${fleetOrgLoad}
        LEFT JOIN connections con ON con.id = r.connection_id
        LEFT JOIN auth_profiles http_ap
          ON http_ap.id = con.auth_profile_id AND http_ap.organization_id = r.organization_id
        -- Pin target platform: chrome-extension pins on non-chrome connectors mean
        -- browser affinity (scrape via that extension), not "run parent sync on
        -- the extension".
        -- A sign-in names its device only on the run: it has no connection.
        LEFT JOIN device_workers pin_dw ON pin_dw.id = COALESCE(r.target_device_worker_id, con.device_worker_id)
        LEFT JOIN LATERAL (
          SELECT
            CASE
              WHEN r.connector_version IS NULL OR cd.version = r.connector_version
                THEN cd.required_capability
              ELSE NULL
            END AS run_required_capability,
            CASE
              WHEN r.connector_version IS NULL OR cd.version = r.connector_version
                THEN cd.runtime
              ELSE NULL
            END AS run_runtime
          FROM connector_definitions cd
          WHERE cd.key = r.connector_key
            AND cd.organization_id = r.organization_id
            AND cd.status = 'active'
            AND (r.connector_version IS NULL OR cd.version = r.connector_version)
          ORDER BY cd.updated_at DESC, cd.id DESC
          LIMIT 1
        ) cd ON true
        LEFT JOIN LATERAL (
          ${selectedConnectorVersionArtifactSql(tx, {
            connectorKey: tx`r.connector_key`,
            version: tx`r.connector_version`,
            organizationId: tx`r.organization_id`,
          })}
        ) run_cv ON true
        WHERE r.status = 'pending'
          ${profile ? tx`
            AND r.run_type = 'action' AND r.connector_key = ${profile.key}
            AND r.action_key = ${profile.action} AND r.activation_kind IS NULL
            AND r.organization_id = ${registrationOrgId}
            AND r.connector_artifact_hash = ${profile.hash}
            AND r.target_device_worker_id = ${deviceWorkerId}::uuid
            AND con.deleted_at IS NULL AND con.connector_key = r.connector_key AND con.organization_id = r.organization_id
            AND con.status = 'active' AND con.visibility = 'private'
            AND con.device_worker_id = ${deviceWorkerId}::uuid
            AND con.created_by = ${effectiveWorkerUserId}
            AND pin_dw.platform = ${profile.platform} AND pin_dw.organization_id = r.organization_id
            AND pin_dw.user_id = con.created_by
          ` : tx``}
          AND (r.activation_kind IS NULL OR (
            r.activated_at IS NOT NULL AND r.run_metadata->>'page_activation_identity' = 'exact'
          ))
          -- A child of a page-activated parent runs on the tab the human opened,
          -- so it is claimable only while that exact-identity parent is running,
          -- and never by an extension too old to verify the target URL itself.
          AND NOT EXISTS (
            SELECT 1 FROM runs activation_parent
            WHERE activation_parent.id = r.parent_run_id
              AND activation_parent.organization_id = r.organization_id
              AND activation_parent.activation_kind = 'page_visit'
              AND (
                activation_parent.run_metadata->>'page_activation_identity' IS DISTINCT FROM 'exact'
                OR activation_parent.status <> 'running'
                OR ${effectivePlatform === 'chrome-extension' && !supportsExactPageActivation(app_version)}
              )
          )
          AND (
            r.run_type <> 'action'
            OR r.expires_at IS NULL
            OR r.expires_at > now()
          )
          AND (r.approval_status = 'auto' OR r.approval_status = 'approved')
          -- An approved gateway run parked for re-admission belongs to its
          -- retry task, never to a worker.
          AND NOT COALESCE(r.run_metadata ? ${ADMISSION_RETRY_METADATA_KEY}::text, false)
          AND (
            -- (1) Connector-worker lanes: sync / action / auth.
            (
              r.run_type IN ('sync', 'action', 'auth')
              -- A sign-in asks the person who started it for a secret, so of
              -- all devices only a registered one of theirs may take it.
              AND (
                ${!isUserScopedWorker}
                OR r.run_type <> 'auth'
                OR (
                  r.created_by_user_id = ${effectiveWorkerUserId}
                  AND ${deviceWorkerId}::uuid IS NOT NULL
                )
              )
              -- Work bound to a tombstoned connection never runs, whichever
              -- deletion path left the row pending; the reaper terminalizes it.
              AND con.deleted_at IS NULL
              -- A run admitted before the hash was recorded cannot prove which
              -- hashed manifest it was admitted against; there is no backfill.
              AND (
                r.connector_artifact_hash IS NOT NULL
                OR NOT COALESCE(run_cv.manifest_backed, false)
                OR run_cv.artifact_hash IS NULL
              )
              AND ${connectorClaimLaneSql(tx, connectorClaimContext, {
                connectorKey: tx`r.connector_key`,
                connectorVersion: tx`r.connector_version`,
                organizationId: tx`r.organization_id`,
                activationKind: tx`r.activation_kind`,
                activatedAt: tx`r.activated_at`,
                connectionDeviceWorkerId: tx`con.device_worker_id`,
                runTargetDeviceWorkerId: tx`r.target_device_worker_id`,
                pinPlatform: tx`pin_dw.platform`,
                runRequiredCapability: tx`cd.run_required_capability`,
                runManifestBacked: tx`(r.connector_artifact_hash IS NOT NULL OR COALESCE(run_cv.manifest_backed, false))`,
                runManifestHash: tx`r.connector_artifact_hash`,
                runRuntime: tx`cd.run_runtime`,
                runRequiresHttpAuth: tx`http_ap.metadata ? 'http'`,
              })}
            )
            -- (1a) Agent turns: one conversation turn as one isolate job.
            --      Fleet-only, and only for a worker that advertises the lane.
            OR (
              ${!isUserScopedWorker && workerRunsAgentTurns}
              AND r.run_type = 'agent_turn'
              AND ${agentTurnClaimEligible(tx)}
            )
            -- (1b) Embedding backfills have no connector identity. They are
            -- server-side work and may only be claimed by the trusted fleet.
            OR (
              ${!isUserScopedWorker}
              AND r.run_type = 'embed_backfill'
            )
            -- (2) Automation lane: an automation run with approved_input.device_worker_id
            --     matching this device. Automations don't carry a connection_id and
            --     don't gate on the connector capability set — the matching device's
            --     local CLI executor handles the work, routing by
            --     approved_input.agent_kind. The server-side dispatcher (#802)
            --     already refuses to claim rows with this pin set, so this branch
            --     is the only legal claim path for them.
            --
            --     It DOES gate on the agent kinds the device advertised on this
            --     poll, which the daemon derives from the CLIs it can actually
            --     resolve on the machine. Without that, a run pinned to a device
            --     with no claude binary on PATH is still claimed and then fails with
            --     "binary not found on PATH" — which reads as a broken Automation
            --     rather than a machine missing a CLI. Leaving it unclaimed keeps
            --     it queued until a device that can run it polls.
            --     A device that advertised nothing (agentKinds IS NULL: the Mac
            --     app and Chrome bridge today, or an older daemon) is deliberately
            --     unrestricted. A run that names no agent_kind is claimable too —
            --     the device resolves it against its own default — but only by a
            --     device that advertised at least one kind: a device that told us
            --     it can run nothing has no default to resolve against either.
            OR (
              ${isUserScopedWorker}
              AND r.run_type = 'automation'
              AND r.approved_input->'executor'->>'kind' IS DISTINCT FROM 'external'
              AND (r.approved_input->'automation_script'->>'has_prepare' IS DISTINCT FROM 'true'
                   OR r.run_metadata ? 'preparation_sources')
              AND ${deviceWorkerId}::uuid IS NOT NULL
              AND (
                r.target_device_worker_id = ${deviceWorkerId}::uuid
                OR (
                  r.target_device_worker_id IS NULL
                  AND r.approved_input ? 'device_worker_id'
                  AND r.approved_input->>'device_worker_id' = ${deviceWorkerId}::text
                )
              )
              AND (
                'automations.execute' = ANY(${pgTextArray(authorizedCapabilities)}::text[])
                OR ${effectivePlatform}::text = 'macos'
              )
              AND r.organization_id = ANY(${pgTextArray(orgScopeIds)}::text[])
              AND (
                ${agentKindsParam}::text[] IS NULL
                OR CASE
                  WHEN NULLIF(r.approved_input->>'agent_kind', '') IS NULL
                    THEN cardinality(${agentKindsParam}::text[]) > 0
                  ELSE r.approved_input->>'agent_kind' = ANY(${agentKindsParam}::text[])
                END
              )
              AND NOT EXISTS (
                SELECT 1
                FROM runs active
                WHERE active.automation_id = r.automation_id
                  AND active.run_type = 'automation'
                  AND active.status IN ('claimed', 'running')
              )
            )
          )
        ORDER BY ${claimOrder}
        FOR UPDATE OF r SKIP LOCKED
        LIMIT 1
      )
      SELECT id, run_type, automation_id, organization_id, turn_agent_id, turn_conversation_id
      FROM next_run
    `;

      if (candidates.length === 0) {
        return null;
      }

      const candidate = candidates[0] as {
        id: unknown;
        run_type: unknown;
        automation_id: unknown;
        organization_id: string | null;
        turn_agent_id: string | null;
        turn_conversation_id: string | null;
      };
      const runId = Number(candidate.id);
      let recordEmptyQuotaReceipt = false;
      if (candidate.run_type === 'action' && (!candidate.organization_id ||
        !await applyRunConnectorPolicyAtClaim({ organizationId: candidate.organization_id, runId, sql: tx, deferEmptyQuotaReceipt: () => { recordEmptyQuotaReceipt = true; } }))) {
        return null;
      }
      if (candidate.run_type === 'agent_turn') {
        // Hold the conversation through commit: a lower-id insert can become
        // visible after the recheck and otherwise claim a different locked row.
        // This namespace is separate from the old worker's session lock.
        const [lock] = await tx<{ acquired: boolean }>`
          SELECT pg_try_advisory_xact_lock(${agentTurnLockKey(tx, candidate.organization_id,
            candidate.turn_agent_id, candidate.turn_conversation_id)}) AS acquired
        `;
        if (!lock?.acquired) return null;
        // A lower-id insert can commit after candidate selection. Re-read in
        // a fresh statement so a row the first snapshot could not see fences
        // this claim. One committing after the recheck still waits: the
        // claimed row fences it until this turn is terminal.
        const eligible = await tx`
          SELECT r.id FROM runs r
          WHERE r.id = ${runId} AND r.status = 'pending'
            AND ${agentTurnClaimEligible(tx)}
        `;
        if (eligible.length === 0) return null;
      }
      let feedHealth: FeedHealth | null = null;
      if (candidate.run_type === 'automation') {
        const claimed = await claimPendingAutomationRun(tx, {
          runId,
          automationId: Number(candidate.automation_id),
          claimedBy: worker_id,
          status: 'running',
          executedByDeviceWorkerId: deviceWorkerId,
        });
        if (!claimed) return null;
      } else {
        const claimed = await tx<FeedHealth & { feed_id: number | null }>`
          WITH claimed_run AS (
            UPDATE runs
            SET status = 'running',
                claimed_at = current_timestamp,
                last_heartbeat_at = current_timestamp,
                claimed_by = ${worker_id},
                ${recordEmptyQuotaReceipt ? tx`run_metadata = ${withEmptyQuotaReceipt(tx)},` : tx``}
                executed_by_device_worker_id = COALESCE(${deviceWorkerId ?? null}::uuid, executed_by_device_worker_id)
            WHERE id = ${runId}
              AND status = 'pending'
              AND (
                run_type <> 'action'
                OR expires_at IS NULL
                OR expires_at > clock_timestamp()
              )
            RETURNING id, run_type, feed_id, dry_run
          ), prior_feed AS MATERIALIZED (
            -- Kept so a claim whose poll was dropped can put it back.
            SELECT f.id, f.last_sync_status, f.last_error, f.last_error_code
            FROM feeds f
            JOIN claimed_run claimed ON claimed.feed_id = f.id
            WHERE claimed.run_type = 'sync'
              AND NOT claimed.dry_run
            FOR UPDATE OF f
          ), marked_feed AS (
            -- Feed health describes connector/source execution, not queue
            -- admission. Only a successful worker claim starts a real sync.
            -- Nothing SELECTs from this CTE: a data-modifying WITH sub-statement
            -- runs exactly once and to completion whether or not the primary
            -- query reads it, so the stamp lands atomically with the claim.
            UPDATE feeds f
            SET last_sync_status = 'pending',
                last_error = NULL,
                last_error_code = NULL,
                updated_at = current_timestamp
            FROM prior_feed prior
            WHERE prior.id = f.id
            RETURNING f.id
          )
          SELECT prior.id AS feed_id, prior.last_sync_status, prior.last_error, prior.last_error_code
          FROM claimed_run LEFT JOIN prior_feed prior ON true
        `;
        if (!claimed[0]) throw lostClaim;
        const { feed_id: stampedFeed, ...prior } = claimed[0];
        if (stampedFeed !== null) feedHealth = prior;
      }

      const rows = await tx`
      SELECT
        r.id AS run_id,
        r.run_type,
        r.feed_id,
        r.dry_run,
        r.connection_id,
        r.connector_key,
        r.connector_version,
        r.action_key,
        r.action_input,
        r.approved_input,
        r.parent_run_id,
        r.run_metadata,
        r.automation_id,
        r.organization_id,
        org.slug AS organization_slug,
        r.created_at AS run_created_at,
        r.claimed_at::text AS claimed_at,
        r.auth_profile_id AS run_auth_profile_id,
        f.feed_key,
        f.config AS feed_config,
        f.checkpoint,
        f.entity_ids AS feed_entity_ids,
        conn.auth_profile_id,
        conn.app_auth_profile_id,
        conn.config AS connection_config,
        conn.device_worker_id AS connection_device_worker_id,
        cv.artifact_row_id AS connector_version_row_id,
        cv.artifact_organization_id,
        cv.artifact_row_count,
        cv.artifact_compiled_code AS compiled_code,
        cv.artifact_compile_config_hash AS compile_config_hash,
        r.connector_artifact_hash AS connector_manifest_hash,
        (r.connector_artifact_hash IS NOT NULL OR COALESCE(cv.manifest_backed, false)) AS connector_manifest_backed,
        CASE WHEN cd.version = r.connector_version THEN cd.required_capability ELSE NULL END
          AS connector_required_capability,
        ap.auth_data AS auth_profile_auth_data,
        w.name AS automation_name,
        w.managed_agent_id AS automation_agent_id,
        w.slug AS automation_slug,
        w.agent_kind AS automation_agent_kind,
        w.execution_config AS automation_execution_config,
        wv.prompt AS automation_prompt,
        wv.skills AS automation_skills,
        wv.outputs AS automation_outputs,
        parent.activation_tab_id AS parent_activation_tab_id,
        parent.run_metadata->>'page_activation_url' AS parent_activation_url
      FROM runs r
      LEFT JOIN organization org ON org.id = r.organization_id
      LEFT JOIN feeds f ON f.id = r.feed_id
      LEFT JOIN connections conn ON conn.id = r.connection_id
      LEFT JOIN LATERAL (
        ${selectedConnectorVersionArtifactSql(tx, {
          connectorKey: tx`r.connector_key`,
          version: tx`r.connector_version`,
          organizationId: tx`r.organization_id`,
        })}
      ) cv ON TRUE
      LEFT JOIN LATERAL (
        SELECT cd.*
        FROM connector_definitions cd
        WHERE cd.key = r.connector_key
          AND cd.organization_id = r.organization_id
          AND cd.status = 'active'
          AND (r.connector_version IS NULL OR cd.version = r.connector_version)
        ORDER BY cd.updated_at DESC, cd.id DESC
        LIMIT 1
      ) cd ON TRUE
      LEFT JOIN auth_profiles ap ON ap.id = r.auth_profile_id
      LEFT JOIN automations w ON w.id = r.automation_id
      LEFT JOIN automation_versions wv
        ON wv.id = COALESCE((r.approved_input->>'version_id')::bigint, w.current_version_id)
        AND wv.automation_id = w.automation_group_id
      -- A page-activated parent already resolved WHICH user tab the human
      -- opened. The extension's ownership guard cannot see that decision, so
      -- carry it down to the child action; scoped to the same organization for
      -- the same reason dispatch-chrome-action.ts scopes its own read.
      LEFT JOIN runs parent
        ON parent.id = r.parent_run_id
        AND parent.organization_id = r.organization_id
      WHERE r.id = ${runId}
      LIMIT 1
    `;

      const row = rows[0];
      if (row?.run_type === 'agent_turn') {
        const input = row.action_input as {
          turn?: Record<string, unknown>;
          reply?: { user_id?: string; platform_metadata?: { sessionReset?: unknown } };
        } | null;
        const turn = input?.turn;
        // `/new` asks for a fresh conversation. The chat bridge turns it into
        // an ordinary turn carrying this flag, so hydrating the snapshot would
        // hand the model the very history the user asked to leave behind —
        // making the reset an ordinary prompt with the old context loaded.
        // Skipping the read starts the native session empty; the reply then
        // persists a snapshot containing only this exchange, so the reset is
        // durable without deleting anything (`events` stays append-only).
        const sessionReset = input?.reply?.platform_metadata?.sessionReset === true;
        if (typeof turn?.agent_id === 'string' && turn.agent_id.trim()
          && typeof turn.conversation_id === 'string' && turn.conversation_id.trim()) {
          // Read only after admission, while the conversation claim is held.
          // A read failure rolls back the claim so the next poll can retry.
          // The whole conversation replays: this turn IS the conversation's
          // answer, so there is no source message to bound history at.
          const sessionJsonl = sessionReset ? '' : await readSnapshotJsonl({
            organizationId: candidate.organization_id ?? undefined,
            agentId: turn.agent_id,
            conversationId: turn.conversation_id,
            client: tx,
          });
          // A fresh attempt has started no tool yet. The reaper re-runs a dead
          // attempt only on this explicit `false`, never on its absence, and
          // only once its worker proves on a heartbeat that it sends
          // `turn_credential`.
          await tx`UPDATE runs SET run_metadata = COALESCE(run_metadata, '{}'::jsonb)
            || ${tx.json({ ...nativeSessionBase(sessionJsonl ?? ''), turn_tool_started: false, turn_credential_proven: false })}::jsonb WHERE id = ${runId}`;
          row.action_input = { ...input, turn: { ...turn, session_jsonl: sessionJsonl ?? '' } };
        }
      }
      return row ? { ...row, feed_health: feedHealth } : null;
    });

  const claimWithDiagnostics = async () => {
    try {
      try {
        return await withDbRetry('worker_poll_claim', claimNextPendingRun);
      } catch (err) {
        // A custom usage limit is evaluated outside the claim, then claimed once more.
        if (!(err instanceof PolicyEvaluationNeeded)) throw err;
        await evaluateRunPolicies(err.organizationId, err.runId);
        return await withDbRetry('worker_poll_claim', claimNextPendingRun);
      }
    } catch (err) {
      if (err === lostClaim || isAdmissionRetry(err)) return null;
      incrementCounter('lobu_worker_claim_query_errors_total', {
        worker_kind: workerKind,
        platform: platformLabel,
      });
      logger.error(
        {
          classification: 'dispatch_unavailable',
          stage: 'worker_claim_query',
          worker_id,
          device_worker_id: deviceWorkerId,
          worker_kind: workerKind,
          platform: effectivePlatform,
          error: errorMessage(err),
        },
        '[pollWorkerJob] Worker claim query failed after retries'
      );
      throw err;
    }
  };

  const findPending = async () => {
    let pending = await claimWithDiagnostics();

    if (!pending) {
      // Keep the explicit return type: TypeScript cannot infer the assignment
      // made inside onRunCreated when it narrows the transaction result.
      const materializedRun = await sql.begin(
        async (tx): Promise<MaterializedDueFeedRun | null> => {
          const lockRows = await tx<{ acquired: boolean }>`
            SELECT pg_try_advisory_xact_lock(${DUE_FEEDS_LOCK_KEY}) AS acquired
          `;

          if (!lockRows[0]?.acquired) {
            return null;
          }

          let createdRun: MaterializedDueFeedRun | null = null;
          await materializeDueFeeds(c.env, tx, {
            claimContext: connectorClaimContext,
            // The caller has exactly one free claim slot. Scan past broken or
            // raced head rows, but stop after filling that one slot.
            maxRunsCreated: 1,
            onRunCreated: (run) => {
              createdRun = run;
            },
          });
          return createdRun;
        }
      );

      // Production Pino defaults to info. Emit one correlatable event only
      // when this exact poller actually materialized a scoped sync, after the
      // transaction committed. Ordinary empty polls stay metric-only, avoiding
      // per-worker log volume and high-cardinality metric labels.
      if (materializedRun) {
        logger.info(
          {
            dispatch_event: 'worker_scoped_sync_materialized',
            run_id: materializedRun.runId,
            feed_id: materializedRun.feedId,
            worker_id,
            device_worker_id: deviceWorkerId,
            eligibility_lane: materializedRun.eligibilityLane,
          },
          '[pollWorkerJob] Materialized due sync for current poller'
        );
      }

      pending = await claimWithDiagnostics();
    }

    return pending;
  };
  const claimStartedAt = Date.now();
  const pending = await waitForWorkerWork({
    claim: findPending, waitMs: waitSeconds * 1000, signal: c.req.raw.signal,
    stopped: isShuttingDown,
  });
  // Only a hold can have outrun the snapshot above; a zero-wait poll answers
  // from the read it already did.
  if (waitSeconds > 0) {
    pollMetadata = await buildPollMetadata();
  }
  if (!pending) {
    // Spend the hint on the budget this request did NOT consume, rather than on
    // the budget the caller asked for. A caller that held its full window should
    // reopen at once; one this handler returned early — an aborted request, a
    // shortened wait — must still wait out the remainder, or "reopen at once"
    // turns every waiting worker into a hot loop against this endpoint.
    //
    // A caller that asked for no wait, and one answered early because this pod
    // is draining, both get the idle cadence this endpoint has always returned:
    // the remainder is not this pod's to serve, and 0 would hammer it for the
    // readiness-drain window before the LB drops its endpoint.
    const unspentWaitMs = waitSeconds * 1000 - (Date.now() - claimStartedAt);
    return c.json({
      next_poll_seconds:
        waitSeconds === 0 || isShuttingDown()
          ? 10
          : Math.max(0, Math.ceil(unspentWaitMs / 1000)),
      ...pollMetadata,
    });
  }

  const row = pending as unknown as {
    run_id: number;
    run_type: string;
    feed_id: number | null;
    dry_run: boolean | null;
    connection_id: number | null;
    connector_key: string | null;
    connector_version: string | null;
    action_key: string | null;
    action_input: Record<string, unknown> | null;
    approved_input: Record<string, unknown> | null;
    parent_run_id: number | null;
    run_metadata: Record<string, unknown> | null;
    feed_key: string | null;
    feed_config: Record<string, unknown> | null;
    checkpoint: Record<string, unknown> | null;
    feed_entity_ids: number[] | null;
    auth_profile_id: number | null;
    app_auth_profile_id: number | null;
    connection_config: Record<string, unknown> | null;
    connection_device_worker_id: string | null;
    parent_activation_tab_id: number | string | null;
    parent_activation_url: string | null;
    connector_version_row_id: number | null;
    artifact_organization_id: string | null;
    artifact_row_count: number;
    compiled_code: string | null;
    compile_config_hash: string | null;
    connector_manifest_hash: string | null;
    connector_manifest_backed: boolean;
    connector_required_capability: string | null;
    run_created_at: string | Date | null;
    claimed_at: string;
    feed_health: FeedHealth | null;
    // Automation run fields (populated via LEFT JOINs)
    automation_id: number | null;
    organization_id: string;
    organization_slug: string | null;
    automation_name: string | null;
    automation_agent_id: string | null;
    automation_slug: string | null;
    automation_agent_kind: string | null;
    automation_execution_config: Record<string, unknown> | null;
    automation_prompt: string | null;
    automation_skills: unknown;
    automation_outputs: Record<string, unknown> | string | null;
    // Auth run fields
    run_auth_profile_id: number | null;
    auth_profile_auth_data: Record<string, unknown> | null;
  };

  // The caller can hang up while its run is being claimed or its job is being
  // built. Until the job is sent the run is still the server's to hand back;
  // a response lost after that is not visible here.
  const pollDropped = () => c.req.raw.signal.aborted;
  const releaseDroppedClaim = async () => {
    const released = await releaseUndeliveredClaim({
      runId: row.run_id,
      workerId: worker_id,
      claimedAt: row.claimed_at,
      feedHealth: row.feed_health,
    });
    if (released) incrementCounter('lobu_worker_claims_released_total', { worker_kind: workerKind, run_type: row.run_type });
    logger.info(
      { run_id: row.run_id, run_type: row.run_type, worker_id, device_worker_id: deviceWorkerId, released },
      '[pollWorkerJob] Poll dropped before its claimed run was sent'
    );
    return c.json({ next_poll_seconds: 1, ...pollMetadata });
  };
  if (pollDropped()) return releaseDroppedClaim();

  // Legacy sunset signal (metrics only): a manifest-backed run claimed
  // with no exact manifest-hash authorization could only have matched the
  // legacy hashless arm in connectorClaimLaneSql.
  //
  // Not client debt, and quiet is not a deletion gate: the arm's predicate is
  // `r.connector_artifact_hash IS NULL`, so its population is runs admitted
  // against hashless artifact rows, not old clients. `attestDeviceManifestArtifacts`
  // drains a row once a device advertises a matching manifest, but the match is
  // key + version exact, so rows strand when every device has moved to a newer
  // version. Those strays are what still reaches here, and they carry live traffic.
  if (
    row.connector_manifest_backed &&
    connectorClaimContext.allowLegacyManifestCapabilityClaims &&
    !connectorClaimContext.manifestClaimAuthorizations.some(
      (auth) =>
        auth.connectorKey === row.connector_key &&
        auth.connectorVersion === row.connector_version &&
        auth.manifestHash === row.connector_manifest_hash
    )
  ) {
    incrementCounter('lobu_legacy_compat_hits_total', {
      path: 'hashless_manifest_claim',
    });
  }

  // The device implements a manifest-backed connector itself: the artifact
  // carries no code and its identity is the contract hash the device
  // advertised. HOW it runs there — a native bridge, an in-process built-in —
  // is the endpoint's own routing decision, made from its local registry, so
  // the gateway neither classifies it nor names a backend. Encoding the
  // implementation here is what previously forced it into the manifest, and
  // therefore into the hash, so one contract could not be served by two
  // endpoints.
  const isDeviceOwnedRun = isUserScopedWorker && row.connector_manifest_backed;

  // An agent turn ships its whole envelope in `action_input`: the producer
  // resolved the model, prompt and proxy; the claim refreshed the native
  // session snapshot after all earlier turns finished. The provider
  // credential is lifted OUT of the payload and onto the response's
  // `credentials`, so the worker host conceals it behind a per-run placeholder
  // the way it does a connector's OAuth token — the guest never sees either.
  if (row.run_type === 'agent_turn') {
    const envelope = (row.action_input ?? {}) as {
      turn?: Record<string, unknown>;
      credential?: unknown;
      reply?: { platform_metadata?: { traceparent?: unknown } };
    };
    const turn = envelope.turn;
    const credential = envelope.credential;
    if (!turn || typeof credential !== 'string' || credential.length === 0
      || typeof turn.agent_id !== 'string' || !turn.agent_id.trim()
      || typeof turn.conversation_id !== 'string' || !turn.conversation_id.trim()) {
      const failure = 'agent turn run has an incomplete execution envelope';
      await failClaimedWorkerRun({
        runId: row.run_id,
        workerId: worker_id,
        errorMessage: failure,
      });
      logger.error({ run_id: row.run_id }, failure);
      return c.json({
        next_poll_seconds: 1,
        skipped_run_id: row.run_id,
        error: failure,
        ...pollMetadata,
      });
    }
    // The JSON envelope stays the turn and the credential. The trace parent
    // rides the standard header so the worker continues the server span
    // without a new poll field.
    const traceparent = traceparentHeader(
      envelope.reply?.platform_metadata?.traceparent
    );
    if (traceparent) c.header('traceparent', traceparent);
    return c.json({
      ...pollMetadata,
      run_id: row.run_id,
      run_type: 'agent_turn',
      organization_id: row.organization_id,
      payload: { turn },
      credentials: {
        provider: String((turn.provider as { provider?: unknown } | undefined)?.provider ?? 'unknown'),
        accessToken: credential,
      },
    });
  }

  // Automation run: device worker is going to spawn a local CLI executor and
  // return the result via /api/workers/me/runs/:runId/complete-automation. No
  // connector code, no connection credentials, no compiled_code lookup —
  // just the payload envelope the dispatcher needs to build a prompt. The
  // server-side claim filter (#802 + this PR) already guarantees only the
  // matching device can land on this row.
  if (row.run_type === 'automation') {
    const approved = (row.approved_input ?? {}) as Record<string, unknown>;
    const triggerSignals = automationTriggerSignals({
      trigger_signal: approved.trigger_signal,
      trigger_signals: approved.trigger_signals,
    });
    const workspaceEventIds = triggerSignals
      .filter(isWorkspaceEventTriggerSignal)
      .map((signal) => signal.event_id);
    const firedAtRaw = row.run_created_at;
    const firedAt =
      firedAtRaw instanceof Date
        ? firedAtRaw.toISOString()
        : typeof firedAtRaw === 'string' && firedAtRaw.trim()
          ? firedAtRaw
          : new Date().toISOString();
    const automationIdStr = row.automation_id != null ? String(row.automation_id) : '';
    const agentKindFromPayload =
      typeof approved['agent_kind'] === 'string' && (approved['agent_kind'] as string).trim()
        ? (approved['agent_kind'] as string).trim()
        : null;
    // Output contract for the device: composed from declared entity/event
    // outputs and the optional reaction input contract. The same helper is used
    // by complete_window, so extraction and validation cannot drift.
    const automationExtractionSchema = await deriveAutomationExtractionSchema(
      getDb(),
      row.organization_id,
      parseClaimJson(row.automation_outputs) as Outputs | null,
      row.automation_id,
      { scriptSnapshot: approved.automation_script as import('../automations/preparation').AutomationScriptSnapshot | undefined }
    );
    let automationInstructions: string | null;
    try {
      automationInstructions = formatDeviceAutomationInstructions(
        row.automation_prompt,
        row.automation_skills
      );
    } catch (err) {
      const message = errorMessage(err);
      await failClaimedWorkerRun({
        runId: row.run_id,
        workerId: worker_id,
        errorMessage: message,
      });
      logger.error(
        { run_id: row.run_id, err },
        'Failed to resolve pinned Automation skills for device dispatch'
      );
      return c.json({
        next_poll_seconds: 1,
        skipped_run_id: row.run_id,
        error: message,
        ...pollMetadata,
      });
    }
    let devicePrompt = automationInstructions;
    let agentSession: {
      conversation_id: string;
      mcp_url: string;
      token: string;
      expires_at: number;
      resume_session_id?: string;
    } | undefined;
    const requiresRunScopedAgentSession =
      effectivePlatform === 'macos' && authorizedCapabilities.includes('automations.execute');
    if (
      row.automation_id != null &&
      (effectivePlatform !== 'macos' || requiresRunScopedAgentSession)
    ) {
      const runPayload = parseAutomationRunPayload(approved);
      const agentId =
        typeof approved['agent_id'] === 'string' && approved['agent_id'].trim()
          ? approved['agent_id'].trim()
          : Object.hasOwn(approved, 'agent_id') ? null : row.automation_agent_id?.trim() || null;
      if (
        runPayload &&
        agentId &&
        (await ensureAutomationAgentExists(sql, row.organization_id, agentId))
      ) {
        devicePrompt = buildDispatchMessage({
          automationId: row.automation_id,
          runId: row.run_id,
          agentId,
          payload: runPayload,
          automationInstructions: automationInstructions ?? undefined,
          executor: 'device',
        });
        // Per-run Automation agent session (same WorkerToken identity as the
        // server-side dispatcher's agent session) — never the device's PAT,
        // which is bound to the user's personal org and can't authenticate to
        // a team-org Automation. The daemon injects the token into the spawned
        // CLI (env + MCP wiring).
        //
        // Use the org-scoped direct endpoint: the gateway MCP proxy owns its
        // upstream session lifecycle and cannot serve a raw client's initialize.
        //
        // Minting encrypts, so it can throw (missing/short ENCRYPTION_KEY). The
        // run is ALREADY claimed by this point, so letting that escape would 500
        // the poll and strand it `running` — the exact wedge the claim gate
        // exists to prevent. Legacy workers retain the pre-session dispatch;
        // the new standalone Mac capability fails closed instead.
        try {
          if (!row.organization_slug) {
            throw new Error(
              `organization ${row.organization_id} has no slug to scope the MCP session URL`
            );
          }
          const access = buildAutomationRunWorkerAccess({
            agentId,
            automationId: row.automation_id,
            runId: row.run_id,
            organizationId: row.organization_id,
          });
          // Hand back the run's own ACP checkpoint only to the device that
          // wrote it, and only while the run still resolves to the same agent
          // kind. Sessions are agent-local state, so a different device or a
          // re-pinned agent kind cannot resume them.
          const selectedAgentKind = Object.hasOwn(approved, 'agent_kind')
            ? agentKindFromPayload : row.automation_agent_kind ?? null;
          const checkpoint = row.run_metadata?.['device_agent_session'];
          const stored =
            checkpoint != null && typeof checkpoint === 'object' && !Array.isArray(checkpoint)
              ? (checkpoint as Record<string, unknown>)
              : null;
          const resumeSessionId =
            stored?.['protocol'] === 'acp' &&
            stored['worker_id'] === worker_id &&
            stored['agent_kind'] === selectedAgentKind &&
            typeof stored['session_id'] === 'string'
              ? (stored['session_id'] as string)
              : undefined;
          agentSession = {
            conversation_id: access.conversationId,
            mcp_url: `${resolvePublicOrigin(c.req.url)}/mcp/${encodeURIComponent(row.organization_slug)}`,
            token: access.token,
            expires_at: access.expiresAt,
            ...(resumeSessionId ? { resume_session_id: resumeSessionId } : {}),
          };
        } catch (err) {
          if (requiresRunScopedAgentSession) {
            const message = 'failed to mint the required Automation run session';
            await failClaimedWorkerRun({
              runId: row.run_id,
              workerId: worker_id,
              errorMessage: message,
            });
            logger.error(
              { run_id: row.run_id, automation_id: row.automation_id, agent_id: agentId, err },
              '[poll] failed to mint the required macOS Automation run session'
            );
            return c.json({
              next_poll_seconds: 1,
              skipped_run_id: row.run_id,
              error: message,
              ...pollMetadata,
            });
          }
          devicePrompt = automationInstructions;
          logger.error(
            { run_id: row.run_id, automation_id: row.automation_id, agent_id: agentId, err },
            '[poll] failed to mint the Automation run session; dispatching instructions-only'
          );
        }
      } else {
        if (requiresRunScopedAgentSession) {
          const message = 'macOS Automation run has no assigned agent for its required run session';
          await failClaimedWorkerRun({
            runId: row.run_id,
            workerId: worker_id,
            errorMessage: message,
          });
          return c.json({
            next_poll_seconds: 1,
            skipped_run_id: row.run_id,
            error: message,
            ...pollMetadata,
          });
        }
        // No assigned agent (or no parseable run payload): dispatch the
        // pre-session shape — instructions prompt + exit-report completion on
        // the daemon's own wiring — rather than failing a run that used to
        // execute. Only runs with a real agent identity get a minted session.
        logger.warn(
          { run_id: row.run_id, automation_id: row.automation_id, agent_id: agentId },
          '[poll] headless automation has no usable assigned agent; dispatching instructions-only (no run-scoped MCP session)'
        );
      }
    }

    if (pollDropped()) return releaseDroppedClaim();
    return c.json({
      ...pollMetadata,
      run_id: row.run_id,
      run_type: row.run_type,
      organization_id: row.organization_id,
      payload: {
        automation: {
          id: automationIdStr,
          name: row.automation_name ?? null,
          slug: row.automation_slug ?? null,
          agent_kind: Object.hasOwn(approved, 'agent_kind')
            ? agentKindFromPayload : row.automation_agent_kind ?? null,
          // Strip server-only keys (e.g. finalize_nudges) so the device-worker's
          // strict payload decode never sees a field it doesn't know.
          execution_config: stripServerOnlyExecutionConfig(Object.hasOwn(approved, 'execution_config')
            ? approved.execution_config as Record<string, unknown> | null : row.automation_execution_config),
          // The instructions of the version this run was pinned to at creation:
          // the author's prompt plus its frozen skill snapshots. Device-local
          // executors do not receive the server-side worker's `.skills/` tree,
          // so dispatch composes the two at this boundary without changing the
          // separately stored/diffable version fields.
          //
          // (run's snapshotted approved_input.version_id, else the automation's
          // current_version_id) — same source complete_window validates
          // against, so an automation edited after the run was queued doesn't swap
          // the prompt mid-flight. Device-local executors had no other channel
          // for the automation's instructions (the payload shipped only
          // id/name/slug), so a scheduled automation's local CLI got a bare
          // "process this" and improvised; shipping it lets the device run the
          // real prompt. Null only if the automation has no version row.
          prompt: devicePrompt,
          // The derived extraction contract (entity-typed → derived from that
          // entity type's metadata_schema; untyped → null). The dispatcher embeds
          // it in the prompt as the output contract: the CLI must finish with a
          // JSON object matching it, which /complete-automation feeds through the
          // shared complete_window pipeline (schema validation included). Null
          // when the automation is untyped — the dispatcher then asks for a
          // free-form `{"summary": ...}` object.
          extraction_schema: automationExtractionSchema,
        },
        event: {
          trigger_event_id:
            workspaceEventIds.length === 1
              ? String(workspaceEventIds[0])
              : null,
          fired_at: firedAt,
          payload: approved,
        },
        context: {
          device: {
            worker_id: deviceWorkerId,
          },
          user: {
            user_id: effectiveWorkerUserId ?? null,
          },
          ...(agentSession ? { agent_session: agentSession } : {}),
        },
      },
    });
  }

  // Connector code delivery:
  //   - Fleet workers (server pods, embedded mode) ship the same bundled
  //     connector .ts sources in their image. The gateway omits
  //     `compiled_code` from the response — the worker resolves
  //     `connector_key` against its own filesystem and compiles locally,
  //     keeping its own LRU-capped cache. Cuts gateway poll responses
  //     from ~13 MB to ~kB and stops the gateway-side cache from being
  //     the dominant heap occupant (lobu#771 postmortem trail; 29 cached
  //     bundles totalled ~384 MB).
  //   - Device workers and DB-only user-uploaded connectors don't have the
  //     source on disk. When their version has stored TypeScript code, the
  //     gateway ships `compiled_code` inline. A metadata-only device manifest
  //     needs no bundle only when it is an attested native-bridge run, or when
  //     the gateway has no connector source it could deliver. We check the
  //     gateway-local
  //     `findBundledConnectorFile` (different filesystem layout from the
  //     worker image — see worker-side resolver in
  //     connector-worker/src/compile-connector.ts) to decide whether the
  //     fleet path applies.
  let compiledCode: string | undefined;
  const gatewayHasLocalSource = row.connector_key
    ? findBundledConnectorFile(row.connector_key) !== null
    : false;
  // Org-installed overrides (install_connector / source_url) persist
  // compiled_code on the version row. Fleet workers normally compile bundled
  // sources locally, but an explicit override must still ship inline so prod
  // picks up connector code before the next image deploy. In Cloud the image
  // is the trust root, so stored bytes are ignored whenever the image carries
  // the source — the worker compiles from its own image.
  //
  // Deliberately NOT restricted to shared rows. Scoping the suppression to
  // `artifact_organization_id === null` left the shadow shape — an org-scoped
  // copy of an image-shipped key — routing into `resolveConnectorCode` with a
  // row it then refused, failing an already-claimed run. Suppressing on the
  // image alone is also the stricter half of the pair: org bytes now never
  // reach a worker for a key the image ships.
  const hasStoredCompiledCode = Boolean(row.compiled_code) &&
    !(isCloudMode() && gatewayHasLocalSource);
  const workerWillResolveLocally =
    !isUserScopedWorker && gatewayHasLocalSource && !hasStoredCompiledCode;
  // Whether the claiming device implements this connector itself, so the
  // gateway may omit `compiled_code`. A device-owned (manifest-backed) run
  // always qualifies. A legacy device manifest or a capability-only client also
  // stays device-executed when the gateway has no code it could deliver; once
  // bundled or stored code exists, manifest backing and capability
  // advertisement are authorization signals only and do not establish that the
  // device implements the connector.
  const deviceWillExecuteNativeConnector =
    isUserScopedWorker &&
    !hasStoredCompiledCode &&
    (isDeviceOwnedRun ||
      (!gatewayHasLocalSource &&
        (row.connector_manifest_backed ||
          (row.connector_required_capability != null &&
            authorizedCapabilities.includes(row.connector_required_capability)))));
  if (row.connector_key && !workerWillResolveLocally && !deviceWillExecuteNativeConnector) {
    try {
      compiledCode = await resolveConnectorCode(row.connector_key, {
        id: row.connector_version_row_id,
        organization_id: row.artifact_organization_id,
        version: row.connector_version,
        compiled_code: row.compiled_code,
        compile_config_hash: row.compile_config_hash,
      });
    } catch (err) {
      const message = errorMessage(err);
      // The claim CTE above already stamped this feed `last_sync_status =
      // 'pending'`. Failing only the run leaves it there forever: a connector
      // whose bundle can never be produced re-fires on its plain cadence with
      // `consecutive_failures` pinned at 0, so it never backs off, never
      // auto-pauses, and reports healthy while every run fails. The charge
      // rides the run's lease-fenced transition, so a lost lease cannot charge
      // the feed twice.
      await failClaimedWorkerRun({
        runId: row.run_id,
        workerId: worker_id,
        errorMessage: message,
        chargeSyncFeed: true,
      });
      logger.error(
        { run_id: row.run_id, connector_key: row.connector_key, err },
        'Failed to resolve connector code for claimed worker run'
      );
      return c.json({
        next_poll_seconds: 1,
        skipped_run_id: row.run_id,
        error: message,
        ...pollMetadata,
      });
    }
  }

  // Credential delivery:
  //  - fleet workers receive only gateway-proxied auth or per-run access tokens;
  //  - a user-scoped device worker only gets real credentials when the run's
  //    connection is *explicitly pinned to a device* (connections.device_worker_id),
  //    which was authorized at bind time. A device connector reached via the
  //    capability match (no pin) is no-auth by construction, so it gets nothing —
  //    a connector misconfigured with both a `required_capability` and an auth
  //    profile still can't leak secrets to an arbitrary capability-matched device.
  // `credentials` carries the access token for this run and never the refresh
  // token, and it stops at the worker HOST: the isolate lane replaces it with a
  // per-run placeholder before connector code sees it and swaps the value back
  // into the request header at `fetch`. The other secret-bearing fields below
  // (`connection_credentials`, `session_state`, `previous_credentials`) reach
  // connector code as-is, so they are restricted to explicitly pinned devices.
  const connectionIsDevicePinned = row.connection_device_worker_id != null;
  const deliverConnectionAuth =
    !isDeviceOwnedRun && !!row.connection_id && (!isUserScopedWorker || connectionIsDevicePinned);
  const { credentials, connectionCredentials, sessionState, sessionStateIsPublic, httpAuth } = deliverConnectionAuth
    ? await resolveExecutionAuth({
        organizationId: row.organization_id,
        connectionId: row.connection_id!,
        authProfileId: row.auth_profile_id,
        appAuthProfileId: row.app_auth_profile_id,
        credentialDb: sql,
        logContext: { run_id: row.run_id },
        logMessage: 'Failed to resolve connection credentials for worker poll',
      })
    : {
        credentials: null,
        connectionCredentials: {},
        sessionState: null,
        sessionStateIsPublic: undefined,
        httpAuth: undefined,
      };

  // A binding may have been attached after claim selection. Never serialize
  // its execution envelope to a worker that cannot use the gateway bridge.
  if (httpAuth && (!workerSupportsHttpAuth || !['sync', 'action'].includes(row.run_type))) {
    const message = 'Worker cannot execute gateway HTTP authentication for this run';
    await failClaimedWorkerRun({
      runId: row.run_id, workerId: worker_id, errorMessage: message, chargeSyncFeed: true,
    });
    return c.json({ ...pollMetadata, next_poll_seconds: 1, skipped_run_id: row.run_id, error: message });
  }

  // `auth_data` holds `secret://` refs, not values. An `authenticate` run
  // consumes these as REAL credentials (e.g. to refresh an expiring token),
  // so resolve them rather than shipping the refs verbatim.
  // resolveAuthCredentials returns `{}` (not undefined) when there are no
  // refs to resolve, e.g. a null auth_profile_auth_data. Collapse the empty
  // object to undefined so `previous_credentials` is omitted rather than
  // serialized as `{}` — matching the connection_credentials idiom below and
  // keeping the payload contract unchanged for workers that test presence.
  const resolvedPreviousCredentials =
    deliverConnectionAuth && row.run_auth_profile_id != null
      ? await resolveAuthCredentials({
          organizationId: row.organization_id,
          authProfileId: Number(row.run_auth_profile_id),
          authData: row.auth_profile_auth_data,
        })
      : undefined;
  const previousCredentials =
    resolvedPreviousCredentials &&
    Object.keys(resolvedPreviousCredentials).length > 0
      ? resolvedPreviousCredentials
      : undefined;

  // Resolving auth can observe a newer profile than the claim query. Enforce
  // this on the actual envelope, before any secret-bearing field is serialized.
  // Public config, allowlisted live-browser identity and the host-concealed access token remain
  // usable by fleet workers; durable credentials require a gateway proxy or
  // the already-authorized owner-device lane.
  if (!isUserScopedWorker && (
    Object.keys(connectionCredentials).length > 0 ||
    (sessionState != null && Object.keys(sessionState).length > 0 && !sessionStateIsPublic) ||
    previousCredentials != null
  )) {
    const message = 'Run requires gateway-proxied authentication or an explicitly pinned owner device';
    await failClaimedWorkerRun({
      runId: row.run_id, workerId: worker_id, errorMessage: message, chargeSyncFeed: true,
    });
    return c.json({ ...pollMetadata, next_poll_seconds: 1, skipped_run_id: row.run_id, error: message });
  }

  let selectedActionInput = row.approved_input ?? row.action_input ?? undefined;
  if (row.run_type === 'action' && selectedActionInput) {
    try {
      if (row.run_metadata?.browser_recovery_control) await validateRecoveryDispatch(row.organization_id, row.run_metadata.browser_recovery_control as Record<string, unknown>);
      selectedActionInput = await resolveOperationFiles(selectedActionInput, row.run_metadata);
    } catch (error) {
      const message = errorMessage(error);
      await failClaimedWorkerRun({ runId: row.run_id, workerId: worker_id, errorMessage: message });
      return c.json({ ...pollMetadata, next_poll_seconds: 1, skipped_run_id: row.run_id, error: message });
    }
  }
  // Recheck the actual approved input, which can differ from the request.
  const invalidProfileInput = profile?.inputError(selectedActionInput ?? {});
  if (invalidProfileInput) {
    await failClaimedWorkerRun({ runId: row.run_id, workerId: worker_id, errorMessage: invalidProfileInput });
    return c.json({ ...pollMetadata, next_poll_seconds: 1, skipped_run_id: row.run_id, error: invalidProfileInput });
  }
  const isChromeAction =
    row.run_type === 'action' &&
    (row.connector_key === 'chrome' || row.connector_key?.startsWith('chrome.'));
  // Identity checks retain their parent's policy and browser binding, but use
  // scratch tabs. Only dispatch may stamp this metadata, never action_input.
  const isAccountProbe = row.run_metadata?.[BROWSER_ACCOUNT_PROBE_METADATA_KEY] === true;
  const actionInput = isChromeAction
    ? trustedChromeActionInput(
        selectedActionInput ?? {},
        // Stored context first (a conversation/Automation/MCP actor decided at
        // dispatch), then the parent run for a connector child, else the run.
        browserActionContextFromMetadata(row.run_metadata) ??
          runScopedBrowserActionContext(row.parent_run_id ?? row.run_id),
        // The extension's ownership guard has no way to know the human opened
        // this exact tab, nor which pages it was opened for, so the server
        // hands down the tab and the exact URL that won activation. The
        // original list can allow several pages; that is not permission to
        // follow a later navigation to another one. The extension re-checks the
        // live URL against them. Set here, never from action_input.
        isAccountProbe || row.parent_activation_tab_id == null
          ? null
          : Number(row.parent_activation_tab_id),
        !isAccountProbe && row.parent_activation_url ? [row.parent_activation_url] : [],
        row.run_metadata?.browser_recovery_control as Record<string, unknown> | undefined
      )
    : selectedActionInput;

  const sourceFeedContext = row.run_type === 'action' && row.parent_run_id != null
    ? await sourceFeedContextForRun(sql, row.parent_run_id, deviceWorkerId, row.organization_id)
    : undefined;

  const sourceAttribution = deviceWorkerId
    ? await deviceSourceAttributionForRun(sql, row.run_id, row.organization_id, deviceWorkerId).catch((err) => {
        // Display-only provenance must not strand an already claimed run.
        logger.warn({ runId: row.run_id, err: errorMessage(err) }, 'Device source attribution unavailable');
        return undefined;
      })
    : undefined;

  const browserGrant = await connectionBrowserGrant(row.organization_id, row.connection_id, row.connector_version);
  if (isChromeAction && actionInput?.browser_recovery_control) {
    const control = actionInput.browser_recovery_control as Record<string, unknown>;
    const clockStartedAt = performance.now();
    const [clock] = await sql`SELECT clock_timestamp() AS observed_at`;
    const clockElapsedMs = performance.now() - clockStartedAt;
    // Private dispatch timing, stamped after all other awaits. The extension
    // subtracts transport time and uses local elapsed clocks, never compares
    // the gateway's absolute deadline with the Mac's wall clock.
    actionInput.browser_recovery_control = { ...control,
      remaining_ms: Math.max(0, Date.parse(String(control.expires_at)) - clock.observed_at.getTime() - clockElapsedMs),
      poll_elapsed_ms: performance.now() - pollStartedAt,
    };
  }
  if (pollDropped()) return releaseDroppedClaim();
  return c.json({
    ...pollMetadata,
    run_id: row.run_id,
    run_type: row.run_type,
    connector_key: row.connector_key ?? undefined,
    connector_version: row.connector_version ?? undefined,
    // The contract identity the device must recognise. The native bridge
    // forwards it so the app can refuse a manifest it does not implement at the
    // exact hash. No routing marker rides along: which local backend serves the
    // run is the endpoint's decision, not the gateway's.
    ...(isDeviceOwnedRun && row.connector_manifest_hash
      ? { connector_manifest_hash: row.connector_manifest_hash }
      : {}),
    feed_key: row.feed_key ?? undefined,
    feed_id: row.feed_id ?? undefined,
    connection_id: row.connection_id ?? undefined,
    config: mergeExecutionConfig(row.connection_config, row.feed_config),
    // The DB egress boundary (private-IP block + IP pin + forced TLS) is decided
    // by the GATEWAY, which authoritatively knows cloud mode. The out-of-process
    // connector-worker must NOT re-derive it from its own `LOBU_CLOUD_MODE` — a
    // fleet worker missing that flag would run `allow-private` and reach private/
    // metadata IPs (SSRF). Shipped as a dedicated top-level field (not in tenant
    // `config`) so the worker installs it as authoritative `job.env` and takes the
    // STRICTER of gateway-vs-worker; block-private can never be downgraded.
    db_egress_policy: isCloudMode() ? 'block-private' : 'allow-private',
    // Operator allow-host list rides the SAME authoritative channel as the
    // policy: exact hosts that stay reachable under block-private. Never from
    // tenant config, and it never exempts metadata/link-local.
    db_egress_allow_hosts: process.env.LOBU_DB_EGRESS_ALLOW_HOSTS || undefined,
    checkpoint: row.checkpoint ?? undefined,
    entity_ids: row.feed_entity_ids ?? undefined,
    credentials,
    http_auth: httpAuth || undefined,
    connection_credentials:
      Object.keys(connectionCredentials).length > 0 ? connectionCredentials : undefined,
    compiled_code: compiledCode,
    session_state: sessionState ?? undefined,
    browser_grant: browserGrant,
    action_key: row.action_key ?? undefined,
    // Mac/iOS bridge decodes `operation_key`; chrome uses `action_key` directly.
    operation_key: row.action_key ?? undefined,
    action_input: actionInput,
    feed_context: sourceFeedContext,
    source_attribution: sourceAttribution,
    source_url: sourceAttribution
      ? buildRequesterUrl(row.organization_slug, sourceAttribution, row.run_id, resolvePublicOrigin(c.req.url))
      : undefined,
    auth_profile_id: deliverConnectionAuth ? (row.run_auth_profile_id ?? undefined) : undefined,
    previous_credentials: previousCredentials,
  });
}
