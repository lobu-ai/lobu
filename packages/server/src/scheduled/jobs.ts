/**
 * TaskScheduler boot + periodic platform-internal jobs.
 *
 * Each job is a standalone task with its own cron schedule, durable as a row
 * in `public.runs` (run_type='task'). Cross-pod coordination is the
 * runs-queue claim path — no per-job advisory locks.
 */

import type { Env } from '@lobu/connector-sdk';
import {
  runEntityApprovalTask,
  type EntityApprovalTaskPayload,
} from '../authz/deferred-approval-task';
import { runAclSyncTick } from '../authz/acl-sync';
import {
  activateWorkspaceEventTask,
} from '../automations/workspace-event';
import type { WorkspaceEventActivationTaskPayload } from '../automations/workspace-event-contract';
import {
  CHAT_TURN_EVIDENCE_KEYS,
  FOLLOWUP_SOURCE,
  isChatSenderTurn,
} from '../gateway/orchestration/chat-turn-actor';
import type { CoreServices } from '../gateway/services/core-services';
import { getChatInstanceManager } from '../lobu/gateway';
import { cleanupExpiredMcpSessions } from '../mcp-handler';
import { cleanupExpiredMcpAppResultSnapshots } from '../mcp-app-result-snapshots';
import logger from '../utils/logger';
import { runAutomationTick } from '../automations/automation';
import { runAutomationAutoPauseNotificationSweep } from '../automations/auto-pause-notifications';
import { runAutomationScheduleOverdueNotificationSweep } from '../automations/schedule-overdue-notifications';
import type { AutomationReactionTaskPayload } from '../automations/reaction-enqueue';
import { runAutomationReactionTask } from '../automations/reaction-task';
import type { AutomationDigestTaskPayload } from '../automations/digest-enqueue';
import { runAutomationDigestTask } from '../automations/digest-task';
import type { AutomationScriptTaskPayload } from '../automations/script-enqueue';
import { runAutomationPreparationTask } from '../automations/preparation-task';
import { runAutomationScriptTask } from '../automations/script-task';
import { runSourceFeedListener, type SourceFeedListenerTask } from '../runs/source-feed-listener';
import { checkStalledExecutions } from './check-stalled-executions';
import { sweepRunFiles } from './sweep-run-files';
import { runConnectorHealthCheck } from '../connectors/connector-health';
import { retryPendingFeedAutoPausedSignals } from '../automations/platform-events';
import { refreshConnectorDefinitions } from './refresh-connector-definitions';
import {
  isDeliverableChatPlatform,
  registerScheduledJobsTicker,
  type ScheduledDeliveryContext,
  validateDeliveryAuthorization,
} from './scheduled-jobs-service';
import { TaskScheduler } from './task-scheduler';
import {
  ENTITY_APPROVAL_TASK,
  INSTALL_PING_TASK,
  SWEEP_ENDED_OAUTH_TOKENS_TASK,
  AUTOMATION_REACTION_TASK,
  AUTOMATION_DIGEST_TASK,
  AUTOMATION_SCRIPT_TASK,
  AUTOMATION_PREPARATION_TASK,
  SOURCE_FEED_LISTENER_TASK,
  NOTIFICATION_DELIVERY_TASK,
  PUSH_NOTIFICATION_TASK,
  ANNOUNCE_DRAFTS_TASK,
  INTERACTIVE_EVENT_CARD_REFRESH_TASK,
  WORKSPACE_EVENT_ACTIVATION_TASK,
  WORKSPACE_PURGE_TASK,
  WAKE_AGENT_TASK,
  OPERATION_ADMISSION_RETRY_TASK,
  type AdmissionRetryTaskPayload,
} from './task-definitions';
import { runOperationAdmissionRetryTask } from '../tools/admin/manage_operations/handlers/approvals';
import { embedBackfillCron, triggerEmbedBackfill } from './trigger-embed-backfill';
import { logInstallTelemetryNotice, sendInstallPing } from '../telemetry/install-ping';
import { runMemberClaimRepair } from './member-claim-drift';
import { runReapStaleDeviceWorkers } from './reap-stale-device-workers';
import { runReapExpiredPendingInstalls } from './reap-expired-pending-installs';
import { sweepEndedOAuthTokens } from './sweep-ended-oauth-tokens';
import {
  runExpireApprovalDeadlines,
  runExpirePendingApprovals,
} from './expire-pending-approvals';
import { getDb, pgTextArray } from '../db/client';
import {
  createNotificationForUsers,
  deliverNotificationTask,
  type NotificationDeliveryTaskPayload,
  refreshInteractiveEventCardTask,
  type InteractiveEventCardRefreshTaskPayload,
} from '../notifications/service';
import { announceDrafts, pushNotificationTask } from '../notifications/push';
import type { PushTaskPayload } from '../notifications/push-queue';
import {
  createThreadForAgent,
  enqueueAgentMessage,
} from '../gateway/services/agent-threads';
import { buildMessagePayload, resolveAgentOptions } from '../gateway/services/platform-helpers';
import { QueueReportedError } from '../gateway/infrastructure/queue/types';
import { emit } from '../events/emitter';
import { buildAgentSettingsUrl, renderAgentError } from '../utils/url-builder';
import { migrateLegacyPlaintextAuthData } from '../utils/auth-credential-secrets';
import { runWorkspacePurgeTask, type WorkspacePurgeTaskPayload } from '../workspace/purge';

function asDeliveryContext(value: unknown): ScheduledDeliveryContext | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Partial<ScheduledDeliveryContext>;
  if (
    typeof candidate.platform !== 'string' ||
    typeof candidate.conversationId !== 'string' ||
    typeof candidate.channelId !== 'string' ||
    typeof candidate.connectionId !== 'string'
  ) {
    return null;
  }
  return {
    platform: candidate.platform,
    conversationId: candidate.conversationId,
    channelId: candidate.channelId,
    teamId: typeof candidate.teamId === 'string' ? candidate.teamId : null,
    connectionId: candidate.connectionId,
    userId: typeof candidate.userId === 'string' ? candidate.userId : null,
    ...(typeof candidate.originSource === 'string' ? { originSource: candidate.originSource } : {}),
    ...(candidate.senderEvidence && typeof candidate.senderEvidence === 'object'
      ? {
          senderEvidence: {
            isDirectMessage: candidate.senderEvidence.isDirectMessage === true,
            senderVouched: candidate.senderEvidence.senderVouched === true,
          },
        }
      : {}),
  };
}

// Best-effort repair for deployments that overlap server versions. Elapsed
// time is not a rollout barrier; the hourly tick remains the backstop.
const STARTUP_REFRESH_FOLLOWUP_MS = 10 * 60_000;

/**
 * Construct the TaskScheduler, register every periodic task, start dispatch,
 * and wire the lazy at-use-time refresh hooks into AuthProfilesManager.
 * Single call site for both `server.ts` (prod) and `embedded-runtime.ts` (embedded Postgres).
 */
export async function bootTaskScheduler(
  coreServices: CoreServices,
  env: Env,
): Promise<TaskScheduler> {
  const scheduler = new TaskScheduler(coreServices.getQueue());

  registerMaintenanceTasks(scheduler, env, coreServices);
  await scheduler.start();

  // Refresh from this process's bundled source: a shared startup task can be
  // claimed by an outgoing pod during a rolling deploy. Do not await the scan
  // on the readiness path. Retry locally after a delay to repair overwrites
  // from an overlapping older process without waiting for the hourly tick.
  const refreshFromBundledSource = (phase: 'boot' | 'follow-up') =>
    refreshConnectorDefinitions().then(
      (result) => {
        logger.info({ ...result, phase }, '[task-scheduler] Startup connector-definition refresh completed');
      },
      (err) => {
        logger.warn(
          { err, phase },
          '[task-scheduler] Startup connector-definition refresh failed; hourly tick will cover it',
        );
      },
    );
  void refreshFromBundledSource('boot');
  scheduler.runOnceAfter(STARTUP_REFRESH_FOLLOWUP_MS, () => refreshFromBundledSource('follow-up'));

  // AuthProfilesManager.ensureFreshCredential is a no-op until these hooks
  // are wired; during the brief startup window before scheduler.start()
  // returns, the periodic safety-net is the only refresh path.
  const authProfilesManager = coreServices.getAuthProfilesManager();
  if (authProfilesManager) {
    authProfilesManager.setLazyRefreshHooks({
      triggerAsync: async (userId, agentId) => {
        await scheduler.spawn(
          'refresh-token-for-user-agent',
          { userId, agentId },
          { idempotencyKey: `refresh-token:${userId}:${agentId}` },
        );
      },
      refreshNow: (userId, agentId) =>
        coreServices.getTokenRefreshJob().refreshForUserAgent(userId, agentId),
    });
  }

  return scheduler;
}

function registerMaintenanceTasks(
  scheduler: TaskScheduler,
  env: Env,
  coreServices: CoreServices,
): void {
  // OAuth token refresh — periodic safety-net at 30min intervals. The hot path
  // is at-use-time lazy refresh in AuthProfilesManager.ensureFreshCredential,
  // which spawns `refresh-token-for-user-agent` per-user when a soon-expiring
  // token is read. This periodic scan only catches users who haven't accessed
  // the system in a while.
  scheduler.register(
    'token-refresh',
    () => coreServices.getTokenRefreshJob().runOnce(),
    { cron: '*/30 * * * *' },
  );

  // Lazy refresh handler — spawned by AuthProfilesManager when a soon-expiring
  // OAuth token is read. Idempotency-keyed by (userId, agentId) so concurrent
  // reads collapse to one refresh.
  scheduler.register('refresh-token-for-user-agent', async (ctx) => {
    const { userId, agentId } = ctx.payload as {
      userId: string;
      agentId: string;
    };
    if (!userId || !agentId) {
      logger.warn(
        { payload: ctx.payload },
        '[task] refresh-token-for-user-agent missing userId/agentId',
      );
      return;
    }
    await coreServices.getTokenRefreshJob().refreshForUserAgent(userId, agentId);
  });

  // MCP session cleanup — drops expired session rows from the DB. Lives here
  // (cross-pod-coordinated) instead of as an mcp-handler module-level
  // setInterval. The IN-MEMORY part stays per-pod (see mcp-handler.ts).
  // Anonymous install ping. The first boot of a UTC day claims the day and
  // sends immediately, so a short-lived install still counts; the cron is the
  // heartbeat for an install that was already running. Both paths share the
  // day marker in `instance_identity`, so N replicas still send one ping a
  // day. Registered even when disabled so an already-queued tick still finds
  // its handler; sendInstallPing re-checks the opt-out and does nothing.
  logInstallTelemetryNotice();
  // Best-effort: never delay readiness on the ping or its DB round trips.
  void sendInstallPing();
  scheduler.register(INSTALL_PING_TASK, () => sendInstallPing(), { cron: '17 3 * * *' });

  scheduler.register(
    'mcp-session-cleanup',
    () => cleanupExpiredMcpSessions(),
    { cron: '*/10 * * * *' },
  );

  // Deletes OAuth tokens revoked or expired more than 30 days ago. Rationale
  // and what still reads ended rows live in scheduled/sweep-ended-oauth-tokens.ts.
  // Daily, off-peak, distinct minute from the other nightly reapers.
  scheduler.register(
    SWEEP_ENDED_OAUTH_TOKENS_TASK,
    async () => {
      const { deletedTokens, detachedClients } = await sweepEndedOAuthTokens();
      if (deletedTokens > 0 || detachedClients > 0) {
        logger.info({ deletedTokens, detachedClients }, '[task] ended OAuth tokens deleted');
      }
    },
    { cron: '47 3 * * *' },
  );

  scheduler.register(
    'mcp-app-result-snapshot-cleanup',
    async () => {
      const deleted = await cleanupExpiredMcpAppResultSnapshots();
      if (deleted > 0) {
        logger.info({ deleted }, '[task] expired MCP App result snapshots deleted');
      }
    },
    { cron: '23 */6 * * *' },
  );

  // Hygiene sweep — drops expired rows from oauth_states, rate_limits,
  // grants, and archives completed runs.
  scheduler.register(
    'sweep-ephemeral-tables',
    () => coreServices.sweepEphemeralTables(),
    { cron: '*/5 * * * *' },
  );

  // Copies of source files (outputFiles: 'source-copy') expire with their
  // links; the artifact volume is shared by every replica, so one sweep covers it.
  scheduler.register(
    'sweep-expired-artifacts',
    async () => {
      await coreServices.getArtifactStore().sweepExpired();
    },
    { cron: '17 * * * *' },
  );

  scheduler.register(
    'sweep-run-files',
    async () => {
      await sweepRunFiles(coreServices.getArtifactStore());
    },
    { cron: '47 3 * * *' },
  );

  scheduler.register(
    'check-stalled-executions',
    async () => {
      await checkStalledExecutions(env);
      logger.info('[task] check-stalled-executions completed');
    },
    { cron: '*/5 * * * *' },
  );

  // Discovery and failure recovery only: a draining backlog queues its next
  // batch from each completion (see trigger-embed-backfill.ts).
  scheduler.register(
    'trigger-embed-backfill',
    async () => {
      const result = await triggerEmbedBackfill(env);
      if (result.runsCreated > 0) {
        logger.info({ ...result }, '[task] trigger-embed-backfill enqueued runs');
      }
    },
    { cron: embedBackfillCron() },
  );

  // Connection health — keeps connections.status honest now that boot
  // no longer warm-starts (and status-marks) every connection on every pod.
  // One claimant per tick validates config rejections + secret-ref
  // resolution; instances themselves hydrate lazily on use.
  scheduler.register(
    'connection-health',
    async () => {
      const manager = getChatInstanceManager();
      if (!manager) return;
      const result = await manager.sweepConnectionHealth();
      if (result.errored > 0 || result.recovered > 0) {
        logger.info({ ...result }, '[task] connection-health swept');
      }
    },
    { cron: '*/5 * * * *' },
  );

  // ACL sync — re-materializes every registered source's `member_of` graph (the
  // authz read-gates' source of truth) from live membership: Slack channels via
  // `conversations.members`, GitHub repos via collaborators. Joins/leaves
  // converge within the cadence and the gate's freshness window keeps a stalled
  // connection fail-closed. Single-claimant per tick via the runs-queue. No-ops
  // on zero connections per source.
  scheduler.register(
    'authz-acl-sync',
    async () => {
      await runAclSyncTick(coreServices);
    },
    { cron: '*/15 * * * *' },
  );

  // Connector health alerter — surfaces connectors that have silently died
  // (every feed failing, an active connection collecting nothing, or a feed
  // that stopped syncing for days) which per-feed auto-pause alone can't catch
  // (it only fires when a worker actually runs). Single-claimant per tick;
  // alerts fire on the transition into unhealthy via a Postgres-mediated marker
  // (connections.unhealthy_alerted_at): a structured log line for operators
  // and an in-product notification to the org's admins.
  //
  // Also redelivers feed.auto_paused signals if activation was lost after a
  // hard pause (idempotent delivery_id). Remediation Automations come from the
  // Automation catalog — not auto-created automations.
  scheduler.register(
    'connector-health-alert',
    async () => {
      const result = await runConnectorHealthCheck();
      if (result.newlyAlerted > 0 || result.recovered > 0) {
        logger.info(
          {
            scanned: result.scanned,
            unhealthy: result.unhealthy,
            newly_alerted: result.newlyAlerted,
            recovered: result.recovered,
          },
          '[task] connector-health-alert swept'
        );
      }

      try {
        const retry = await retryPendingFeedAutoPausedSignals({ limit: 50 });
        if (retry.attempted > 0 || retry.errors > 0) {
          logger.info(
            {
              scanned: retry.scanned,
              attempted: retry.attempted,
              errors: retry.errors,
            },
            '[task] feed.auto_paused redelivery tick'
          );
        }
      } catch (err) {
        logger.warn({ err }, '[task] feed.auto_paused redelivery failed');
      }
    },
    { cron: '*/15 * * * *' }
  );

  scheduler.register(
    'automation-auto-pause-notifications',
    async () => {
      const result = await runAutomationAutoPauseNotificationSweep();
      if (result.attempted > 0 || result.errors > 0) {
        logger.info(
          { ...result },
          '[task] automation-auto-pause-notifications swept'
        );
      }
    },
    { cron: '*/5 * * * *' },
  );

  // A schedule that stopped running without failing — an external-executor
  // Automation no client claims, or one the dispatcher never materializes —
  // moves neither the failure counter nor auto-pause. Tell the admins once per
  // stalled cursor (and an external schedule's owner by email), and report
  // stalled external schedules to the issue rollup every tick. Single-claimant
  // per tick; notices dedupe on the events idempotency index.
  scheduler.register(
    'automation-schedule-overdue-notifications',
    async () => {
      const result = await runAutomationScheduleOverdueNotificationSweep();
      if (result.notified > 0 || result.errors > 0) {
        logger.info(
          { ...result },
          '[task] automation-schedule-overdue-notifications swept'
        );
      }
    },
    { cron: '*/15 * * * *' },
  );

  // Re-provisions members whose trusted $member claim was lost, and names the
  // ones it must leave to a person. Cron dispatch is single-claimant per tick.
  scheduler.register(
    'member-claim-drift',
    async () => {
      const { repaired, unrepaired } = await runMemberClaimRepair();
      if (repaired > 0) {
        logger.info({ repaired }, '[task] member-claim-drift repaired $member claims');
      }
      if (unrepaired.length > 0) {
        logger.error(
          { unrepaired },
          '[task] member-claim-drift found members without a resolvable $member claim',
        );
      }
    },
    { cron: '0 * * * *' },
  );

  // Connector-definition refresh — re-syncs every org's existing built-in
  // connector definition from the on-disk registry, so code-side schema changes
  // (e.g. github gaining the app_installation auth method) reach orgs that
  // installed the connector before the change. Idempotent; preserves org config
  // (login_enabled / default_connection_config). Single-claimant per tick.
  // bootTaskScheduler also refreshes in-process at startup; the hourly tick
  // remains as the backstop for local edits, Atlassian MCP feed repair, and
  // overwrites racing across a rollout.
  scheduler.register(
    'refresh-connector-definitions',
    async () => {
      const result = await refreshConnectorDefinitions();
      if (result.refreshed > 0 || result.errored > 0) {
        logger.info({ ...result }, '[task] refresh-connector-definitions completed');
      }
    },
    { cron: '0 * * * *' },
  );

  // Credential-at-rest convergence — rewrites any `env` auth profile still
  // holding a PLAINTEXT credential (e.g. a postgres DSN, which embeds its own
  // password) into an encrypted `secret://` ref. Encryption cannot happen in a
  // SQL migration, so the conversion runs here instead. Idempotent: a profile
  // already holding refs is skipped, so this is a no-op after the first pass.
  // Single-claimant per tick; pure Postgres, so multi-replica safe.
  scheduler.register(
    'converge-auth-credential-secrets',
    async () => {
      const converted = await migrateLegacyPlaintextAuthData();
      if (converted > 0) {
        logger.info({ converted }, '[task] converge-auth-credential-secrets converted profiles');
      }
    },
    { cron: '*/10 * * * *' },
  );

  // Stale device-worker reaper — deletes device_workers rows that are unseen
  // for 30+ days AND have no pinned connections/automations/auth-profiles. Safety
  // net for orphaning that identity-reuse-at-mint can't cover (extension
  // uninstall, "clear extension data", abandoned second machine): those rows
  // have no live credential anywhere, so they're dead and only clutter the
  // Devices page. Single-claimant per tick; pure Postgres (multi-replica safe).
  // Daily is plenty — these rows are already a month stale.
  scheduler.register(
    'reap-stale-device-workers',
    async () => {
      await runReapStaleDeviceWorkers();
    },
    { cron: '0 3 * * *' },
  );

  // Expired unclaimed-install reaper — deletes org-less `pending`
  // app_installations rows older than 7 days: a marketplace / "Add to Slack"
  // install the installer never claimed (after best-effort revoking the bot
  // token), and a tenant data install whose parked grant (`tokens_enc`) was
  // never claimed, so an abandoned install doesn't leave a live credential
  // lying around. Never touches active/claimed installs. Single-claimant per tick; pure Postgres (multi-replica safe).
  // Daily, off-peak, distinct minute from the device-worker reaper.
  scheduler.register(
    'reap-expired-pending-installs',
    async () => {
      await runReapExpiredPendingInstalls();
    },
    { cron: '17 3 * * *' },
  );

  // Long-horizon pending-approval expiry: the counterpart to the short-horizon
  // claim reaper, which exempts approval-pending rows on purpose (#2044) and so
  // never resolves them. Rationale + fairness/draining details live in
  // scheduled/expire-pending-approvals.ts. Daily, off-peak, distinct minute from
  // the other two reapers.
  scheduler.register(
    'expire-pending-approvals',
    async () => {
      await runExpirePendingApprovals();
    },
    { cron: '31 3 * * *' },
  );

  // Caller-chosen ask deadlines (`notifications.send({ input_schema, expires_at })`).
  // Decision paths enforce the exact deadline themselves; this minute sweep
  // only settles the run and its cards so a lapsed ask stops looking pending.
  scheduler.register(
    'expire-approval-deadlines',
    async () => {
      await runExpireApprovalDeadlines();
    },
    { cron: '* * * * *' },
  );

  // Automation tick: reconcile in-flight runs, materialize newly-due runs,
  // dispatch pending runs. The orphaned-runs reset is bounded and idempotent
  // so it runs every tick — no per-pod first-tick latch needed.
  //
  // Each phase is isolated: a throw in one (e.g. the `malformed array literal`
  // bug that wedged reconcile, lobu#1046) must NOT abort the later phases —
  // otherwise a single fault stops materialize+dispatch and no automation fires.
  scheduler.register(
    'automation',
    async () => {
      const { errors, ...summary } = await runAutomationTick(env);
      logger.info(
        { ...summary, ...(errors.length > 0 ? { errors } : {}) },
        '[task] automation completed',
      );
    },
    { cron: '* * * * *' },
  );

  // An Automation output event and this task row commit together. The handler
  // performs subscriber lookup and takes downstream per-Automation locks only
  // after the producer's window transaction has released its own resources.
  scheduler.register(WORKSPACE_EVENT_ACTIVATION_TASK, async (ctx) => {
    const result = await activateWorkspaceEventTask(
      ctx.payload as WorkspaceEventActivationTaskPayload,
    );
    if (
      result.matched > 0 ||
      result.depthLimited ||
      result.causalBreadthLimited ||
      result.fanoutLimited ||
      result.invalidCausalPath
    ) {
      logger.info(result, '[task] activate-workspace-event completed');
    }
  });

  scheduler.register(INTERACTIVE_EVENT_CARD_REFRESH_TASK, async (ctx) => {
    await refreshInteractiveEventCardTask(
      ctx.payload as InteractiveEventCardRefreshTaskPayload,
    );
  });

  // Preparation commits its inputs before either native agent lane can claim.
  scheduler.register(AUTOMATION_PREPARATION_TASK, async (ctx) => {
    await runAutomationPreparationTask(ctx.payload as AutomationScriptTaskPayload, env, ctx.taskRunId, ctx.attempt);
  });

  // Executor scripts own the parent Automation run; the child task survives restart.
  scheduler.register(AUTOMATION_SCRIPT_TASK, async (ctx) => {
    await runAutomationScriptTask(
      ctx.payload as AutomationScriptTaskPayload,
      env,
      ctx.taskRunId,
      ctx.attempt
    );
  });

  scheduler.register(SOURCE_FEED_LISTENER_TASK, async (ctx) => {
    await runSourceFeedListener(ctx.payload as SourceFeedListenerTask);
  });

  scheduler.register(ENTITY_APPROVAL_TASK, async (ctx) => {
    await runEntityApprovalTask(ctx.payload as EntityApprovalTaskPayload, ctx.taskRunId);
  });

  scheduler.register(OPERATION_ADMISSION_RETRY_TASK, async (ctx) => {
    await runOperationAdmissionRetryTask(ctx.payload as AdmissionRetryTaskPayload);
  });

  // The Automation reaction script. Queued inside `complete_window`'s window
  // transaction, so the handoff survives a crash that would previously have
  // lost the reaction outright. The handler throws only on a TRANSIENT script
  // failure — that is what asks this scheduler for another attempt; a
  // deterministic failure settles the task and is recorded on
  // `automation_reactions` instead of re-burning the 60s executor budget.
  scheduler.register(AUTOMATION_REACTION_TASK, async (ctx) => {
    const outcome = await runAutomationReactionTask(
      ctx.payload as AutomationReactionTaskPayload,
      env,
      ctx.taskRunId,
      ctx.attempt,
    );
    if (outcome.status !== 'success') {
      logger.info(
        { ...outcome, payload: ctx.payload },
        '[task] automation-reaction settled',
      );
    }
  });

  scheduler.register(NOTIFICATION_DELIVERY_TASK, async (ctx) => {
    await deliverNotificationTask(
      ctx.payload as NotificationDeliveryTaskPayload,
      { taskRunId: ctx.taskRunId, attempt: ctx.attempt },
    );
  });

  scheduler.register(PUSH_NOTIFICATION_TASK, async (ctx) => {
    await pushNotificationTask(ctx.payload as PushTaskPayload);
  });

  scheduler.register(
    ANNOUNCE_DRAFTS_TASK,
    async () => {
      const announced = await announceDrafts();
      if (announced > 0) logger.info({ announced }, '[task] announce-drafts completed');
    },
    { cron: '* * * * *' },
  );

  // The Automation material-change digest (#3663). Queued inside
  // `complete_window`'s window transaction only for runs that committed
  // material entity changes with a stored delivery target, so zero-change
  // runs stay silent. The handler throws on a TRANSIENT failure or a CHANGED
  // destination — that is what asks this scheduler for another attempt within
  // its bounded `maxAttempts: 3` budget; settled outcomes are
  // recorded on `automation_reactions` as `digest_queued` / `digest_failed` /
  // `digest_skipped` (the changed-destination `digest_failed` is recorded
  // before the throw, so the retry is visible), and the actual channel post lives on the separate
  // `deliver-notification` task (observable via its runs row + the event's
  // delivery receipts), never on the source run.
  scheduler.register(AUTOMATION_DIGEST_TASK, async (ctx) => {
    const outcome = await runAutomationDigestTask(
      ctx.payload as AutomationDigestTaskPayload,
      env,
      ctx.taskRunId,
      ctx.attempt,
    );
    if (outcome.status !== 'success') {
      logger.info(
        { ...outcome, payload: ctx.payload },
        '[task] automation-digest settled',
      );
    }
  });

  // Erase a deleted workspace's rows in lease-fenced, resumable batches. Only
  // an operator queues it (scripts/purge-deleted-workspace.ts).
  scheduler.register(WORKSPACE_PURGE_TASK, async (ctx) => {
    await runWorkspacePurgeTask(ctx.payload as WorkspacePurgeTaskPayload, {
      taskRunId: ctx.taskRunId,
      claimedBy: ctx.claimedBy,
    });
  });

  // scheduled_jobs ticker: scans the table every minute, spawns due rows
  // as task runs via this same scheduler. The actual firing handlers are
  // registered below so spawn() can find them.
  registerScheduledJobsTicker(scheduler);

  // Handler: send_notification. Payload mirrors the notify-tool shape;
  // resolves recipients to user_ids and inserts events + notification_targets.
  scheduler.register('send_notification', async (ctx) => {
    const sql = getDb();
    const p = ctx.payload as {
      __organization_id?: string;
      organization_id?: string;
      recipients?: string[] | 'admins' | 'all';
      type?: string;
      title?: string;
      body?: string | null;
      resource_url?: string | null;
    };
    const orgId = p.__organization_id ?? p.organization_id;
    const title = p.title;
    if (!orgId || !title) {
      logger.warn({ payload: ctx.payload }, '[task] send_notification missing org or title');
      return;
    }
    const recipients = p.recipients ?? 'admins';
    let userIds: string[];
    if (Array.isArray(recipients)) {
      const rows = await sql<{ userId: string }>`
        SELECT "userId" FROM "member"
        WHERE "organizationId" = ${orgId}
          AND "userId" = ANY(${pgTextArray(recipients)}::text[])
      `;
      userIds = rows.map((r) => r.userId);
    } else if (recipients === 'all') {
      const rows = await sql<{ userId: string }>`
        SELECT "userId" FROM "member"
        WHERE "organizationId" = ${orgId}
      `;
      userIds = rows.map((r) => r.userId);
    } else {
      const rows = await sql<{ userId: string }>`
        SELECT "userId" FROM "member"
        WHERE "organizationId" = ${orgId} AND role IN ('admin', 'owner')
      `;
      userIds = rows.map((r) => r.userId);
    }
    if (userIds.length === 0) {
      logger.warn(
        { organizationId: orgId, recipients },
        '[task] send_notification resolved no recipients; nothing delivered'
      );
      return;
    }
    await createNotificationForUsers(userIds, {
      organizationId: orgId,
      type: (p.type as 'agent_message') ?? 'agent_message',
      title,
      body: p.body ?? null,
      resourceUrl: p.resource_url ?? null,
    });
  });

  // Handler: wake_agent. Creates a thread for the agent (or reuses one
  // supplied by the caller) and enqueues the prompt as a user message.
  // Lets an agent schedule its own follow-up wake-ups via manage_schedules.
  scheduler.register(WAKE_AGENT_TASK, (ctx) =>
    runWakeAgentTask(coreServices, ctx.payload as WakeAgentTaskPayload)
  );
}

export interface WakeAgentTaskPayload {
  __organization_id?: string;
  __created_by_user?: string | null;
  __created_by_agent?: string | null;
  __scheduled_job_id?: string;
  __delivery_context?: unknown;
  /**
   * Stable chat message id for a wake enqueued by the platform (an operation
   * outcome), so the queue can deduplicate a retry while the message is still
   * active. Only server code sets `__` keys; schedule payloads are rebuilt
   * from an allowlist.
   */
  __message_id?: string;
  organization_id?: string;
  agent_id?: string;
  prompt?: string;
  thread_id?: string | null;
  reason?: string | null;
  /**
   * Optional per-schedule model override (a `provider/model` ref or "auto").
   * Injected into agentOptions.model at dispatch so the layered fallback
   * (automation → agent → org default) resolves it as the winning override.
   */
  model?: string | null;
}

/**
 * A wake that cannot run has nobody waiting on its reply, so the failure is
 * reported where its owner looks. Returns the error that fails the task run:
 * the run a schedule's `last_fired_run_id` names then carries the reason
 * instead of reading `completed`. A schedule's creator is told too, or the
 * org's admins once the creator has left or when an agent scheduled it.
 *
 * The queue retries the run before failing it and a recurring schedule fires
 * again, so the notice is keyed per schedule, reason and day.
 */
async function wakeNotRunnable(
  p: WakeAgentTaskPayload,
  orgId: string,
  failure: { code: string; reason: string; resourceUrl?: string | null }
): Promise<QueueReportedError> {
  logger.warn(
    { scheduled_job_id: p.__scheduled_job_id, agent_id: p.agent_id, code: failure.code },
    '[task] wake_agent could not run'
  );
  if (p.__scheduled_job_id) {
    const sql = getDb();
    const [schedule] = await sql<{ description: string }>`
      SELECT description FROM scheduled_jobs
      WHERE id = ${p.__scheduled_job_id} AND organization_id = ${orgId}
    `;
    const members = await sql<{ userId: string }>`
      SELECT "userId" FROM "member"
      WHERE "organizationId" = ${orgId}
        AND ("userId" = ${p.__created_by_user ?? null} OR role IN ('admin', 'owner'))
    `;
    const creator = members.find((m) => m.userId === p.__created_by_user);
    const userIds = creator ? [creator.userId] : members.map((m) => m.userId);
    if (userIds.length > 0) {
      await createNotificationForUsers(userIds, {
        organizationId: orgId,
        type: 'generic',
        title: `Schedule "${schedule?.description ?? p.__scheduled_job_id}" could not wake agent ${p.agent_id}`,
        body: failure.reason,
        resourceUrl: failure.resourceUrl ?? null,
        idempotencyKey: `scheduled-wake:not-runnable:${p.__scheduled_job_id}:${failure.code}:${new Date().toISOString().slice(0, 10)}`,
      });
      emit(orgId, { keys: ['notifications', 'notifications-unread-count'] });
    }
  }
  return new QueueReportedError(
    `wake_agent could not run for agent ${p.agent_id}: ${failure.reason}`
  );
}

/**
 * Execute a `wake_agent` scheduled task: post the agent's reply back into the
 * originating chat channel when the ticker injected a trusted delivery context.
 * Invalid or revoked chat delivery fails; only a wake without a delivery
 * context uses the api-platform path. Exported so the
 * fire-time delivery dispatch can be driven end-to-end in tests (the
 * registration above is a thin adapter over it).
 */
export async function runWakeAgentTask(
  coreServices: CoreServices,
  p: WakeAgentTaskPayload
): Promise<void> {
  const sql = getDb();
  const orgId = p.__organization_id ?? p.organization_id;
  if (!orgId || !p.agent_id || !p.prompt) {
    logger.warn({ payload: p }, '[task] wake_agent missing org/agent/prompt');
    return;
  }
  // Target-agent existence check. The cascade FK on scheduled_jobs only
  // covers `created_by_agent` (the *scheduler*'s identity), not the
  // *target* of a wake_agent action. If a user scheduled a wake for
  // agent X and X was deleted, we'd silently enqueue a message for a
  // ghost — so verify the target exists, and when it doesn't, auto-pause
  // the schedule and fail the wake.
  const agentRows = (await sql`
    SELECT id FROM agents
    WHERE organization_id = ${orgId} AND id = ${p.agent_id}
    LIMIT 1
  `) as unknown as Array<{ id: string }>;
  if (agentRows.length === 0) {
    if (p.__scheduled_job_id) {
      await sql`UPDATE scheduled_jobs SET paused = true, updated_at = now() WHERE id = ${p.__scheduled_job_id}`;
    }
    throw await wakeNotRunnable(p, orgId, {
      code: 'agent_missing',
      reason: 'The agent no longer exists.',
    });
  }
  const sessionManager = coreServices.getSessionManager();
  const queueProducer = coreServices.getQueueProducer();
  const agentSettingsStore = coreServices.getAgentSettingsStore();

  // Per-schedule model override (a `provider/model` ref). Both dispatch paths
  // hand it to `resolveAgentOptions` as the winning override of the layered
  // fallback; without one the agent's default, then the org's, applies.
  const automationModel =
    typeof p.model === 'string' && p.model.trim() ? p.model.trim() : undefined;

  // When the schedule carries trusted gateway-owned delivery context, dispatch
  // a real platform message so the reply posts back into the originating chat
  // channel. User action_args never supply this value; the ticker injects it
  // from scheduled_jobs.delivery_context.
  const delivery = asDeliveryContext(p.__delivery_context);
  if (p.__delivery_context != null) {
    // Losing a chat destination must never promote the sender's follow-up
    // into a headless API turn running with the agent owner's authority.
    if (!delivery || !isDeliverableChatPlatform(delivery.platform)) {
      throw new Error('Cannot dispatch scheduled chat delivery: invalid delivery context');
    }
    const authorization = await validateDeliveryAuthorization({
      organizationId: orgId,
      agentId: p.agent_id,
      delivery,
    });
    if (!authorization.authorized) {
      throw new Error(`Cannot dispatch scheduled chat delivery: ${authorization.reason}`);
    }
    await queueProducer.enqueueMessage(
      buildMessagePayload({
        platform: delivery.platform,
        userId: delivery.userId || p.__created_by_user || 'scheduled',
        botId: delivery.platform,
        conversationId: delivery.conversationId,
        teamId: delivery.teamId ?? undefined,
        agentId: p.agent_id,
        organizationId: orgId,
        messageId:
          p.__message_id ?? `wake_${p.__scheduled_job_id ?? p.agent_id}_${Date.now()}`,
        messageText: p.prompt,
        channelId: delivery.channelId,
        platformMetadata: {
          agentId: p.agent_id,
          chatId: delivery.channelId,
          senderId: delivery.userId || undefined,
          teamId: delivery.teamId || undefined,
          connectionId: delivery.connectionId,
          responseChannel: delivery.channelId,
          organizationId: orgId,
          // Only a wake scheduled by a chat sender's turn inherits chat
          // authorization, decided by the producer's own predicate.
          source:
            delivery.userId &&
            isChatSenderTurn({ platform: delivery.platform, source: delivery.originSource })
              ? FOLLOWUP_SOURCE
              : 'scheduled-job',
          [CHAT_TURN_EVIDENCE_KEYS.isDirectMessage]:
            delivery.senderEvidence?.isDirectMessage === true,
          [CHAT_TURN_EVIDENCE_KEYS.senderVouched]:
            delivery.senderEvidence?.senderVouched === true,
        },
        // A wake that resolves no model still goes out: the refusal is then
        // posted in the chat this wake replies to.
        agentOptions: await resolveAgentOptions(
          p.agent_id,
          automationModel ? { model: automationModel } : {},
          agentSettingsStore,
          orgId
        ),
      })
    );
    return;
  }

  let threadId = p.thread_id ?? null;
  if (!threadId) {
    const result = await createThreadForAgent(
      { sessionManager },
      {
        agentId: p.agent_id,
        organizationId: orgId,
        // The ticker injects the scheduling user under the `__` prefix
        // so handler payloads can mix scheduler-controlled metadata with
        // user-supplied action_args without collision. Reading from
        // p.__created_by_user keeps the wake-up's thread / message
        // attribution pointing at whoever scheduled it (not the agent
        // itself, which would obscure the audit trail).
        createdByUserId: p.__created_by_user ?? undefined,
        reason: p.reason ?? 'scheduled-wake',
      }
    );
    threadId = result.threadId;
  }
  const sent = await enqueueAgentMessage(
    { sessionManager, queueProducer, agentSettingsStore },
    {
      threadId,
      messageText: p.prompt,
      source: 'scheduled-job',
      model: automationModel,
    }
  );
  if ('unrunnable' in sent) {
    const agentId = p.agent_id;
    const rendered = await renderAgentError(sent.unrunnable, undefined, {
      'agent-settings': () =>
        buildAgentSettingsUrl(coreServices.getPublicGatewayUrl(), orgId, agentId),
    });
    throw await wakeNotRunnable(p, orgId, {
      code: sent.unrunnable,
      reason: rendered.text,
      resourceUrl: rendered.ctaUrl,
    });
  }
}
