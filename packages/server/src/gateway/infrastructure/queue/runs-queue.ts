/**
 * Postgres `runs`-table-backed message queue.
 *
 * SKIP-LOCKED claim loop on `public.runs`. The connector worker (run_type IN
 * 'sync', 'action', 'embed_backfill', 'automation', 'auth') keeps its existing
 * HTTP-poll claim path; this queue strictly handles the lobu-queue lanes
 * ('chat_message', 'schedule', 'agent_run', 'internal').
 *
 * Wakeup is `pg_notify('runs_lobu:<queue_name>', '<run_type>')` on every send;
 * subscribers register via the shared `getRawDb().listen()` socket so all
 * caches and the queue multiplex onto a single LISTEN connection per process.
 *
 * Connection model: this class does NOT open its own pool or LISTEN client.
 * - Read/write queries go through `getDb()` (postgres.js singleton, max 20).
 * - LISTEN goes through `getRawDb().listen(channel, fn)` (postgres.js
 *   internally maintains one shared listener Sql instance with max:1).
 * Reconnect/backoff is handled by postgres.js. We only re-issue LISTENs after
 * postgres.js's `onlisten` callback fires post-reconnect.
 */

import { randomUUID } from "node:crypto";
import {
	createChildSpan,
	createLogger,
	getErrorMessage,
	recordError,
	runInSpanContext,
	SpanStatusCode,
	traceparentHeader,
} from "@lobu/core";
import { intervals } from "../../../config/intervals.js";
import { getDb, getDbListener, type DbClient } from "../../../db/client.js";
import { isShuttingDown } from "../../../lifecycle-state.js";
import { incrementCounter } from "../../metrics/prometheus.js";
import { pruneTurnWriteReceipts } from "../../../tools/turn-write-idempotency.js";
import {
  isDeferralError,
  QueueReportedError,
  QueueRoutingRetryError,
  QueueTerminalError,
  type IMessageQueue,
  type JobHandler,
  type QueueJob,
  type QueueOptions,
  type QueueStats,
} from "./types.js";

const logger = createLogger("runs-queue");

/**
 * Per-queue_name NOTIFY channels keyed `runs_lobu:<queue_name>`. Avoids the
 * thundering herd that a single shared channel would cause: every worker
 * would wake on every insert regardless of which queue it owns.
 */
const NOTIFY_CHANNEL_PREFIX = "runs_lobu:";
export function notifyChannelFor(queueName: string): string {
  return `${NOTIFY_CHANNEL_PREFIX}${queueName}`;
}
// Poll cadence lives in config/intervals.ts (`runsPollIntervalMs`),
// env-overridable.
/** Backoff cap (seconds) when retrying a failed run. */
const MAX_BACKOFF_SECONDS = 300;
/** How often the stale-claim sweeper runs. */
const STALE_SWEEP_INTERVAL_MS = 30_000;
/** Max time to wait for in-flight handlers during graceful stop. */
const SHUTDOWN_DRAIN_MS = 30_000;

function logQueueTransition(
  category: string,
  message: string,
  data: Record<string, unknown>,
  level: "info" | "debug" = "info",
): void {
  logger[level]({ category: `runs-queue.${category}`, ...data }, message);
}
// Claim visibility timeout + heartbeat cadence live in config/intervals.ts
// (`runsClaimVisibilityTimeoutMs` / `runsClaimHeartbeatIntervalMs`),
// env-overridable. Rows in `claimed` for longer than the visibility timeout
// without a heartbeat are reset to pending so a fresh claim can pick them up;
// the active handler heartbeats well under the timeout, so a live worker
// keeps its claim indefinitely and only crashed/wedged workers fall past it.

/** Lobu-queue run types. Inserts/claims are restricted to these so connector
 *  lanes (sync, action, embed_backfill, automation, auth) are never disturbed. */
const LOBU_RUN_TYPES = [
  "chat_message",
  "schedule",
  "agent_run",
  "internal",
  "task",
] as const;

type LobuRunType = (typeof LOBU_RUN_TYPES)[number];

/** Per-queue concurrency for handler invocations. Hardcoded today; lift to a
 *  config knob if/when a queue legitimately needs >1. */
const DEFAULT_WORKER_CONCURRENCY = 1;

interface QueueWorker {
  queueName: string;
  runType: LobuRunType;
  handler: JobHandler<unknown>;
  concurrency: number;
  paused: boolean;
  stopped: boolean;
  /** Claims issued to `claimOne` that have not returned yet. */
  claiming: number;
  active: number;
  wakeup: () => void;
  pendingWakeup: boolean;
}

/** Map a queue name to a lobu-queue `run_type`. */
export function classifyQueue(queueName: string): LobuRunType {
  if (queueName === "task" || queueName.startsWith("task:")) return "task";
  if (queueName.startsWith("schedule")) return "schedule";
  if (queueName === "agent_run" || queueName.startsWith("agent_run:"))
    return "agent_run";
  if (queueName.startsWith("internal")) return "internal";
  return "chat_message";
}

/** Compute the next-attempt delay for a failed run. Exponential, base 2 seconds,
 *  capped at MAX_BACKOFF_SECONDS. */
export function backoffSeconds(attempt: number): number {
  const seconds = 2 ** Math.max(0, attempt);
  return Math.min(seconds, MAX_BACKOFF_SECONDS);
}

function recordQueueFailures(rows: Array<{ run_type: string | null; queue_name: string | null }>): void {
  for (const row of rows) {
    incrementCounter("lobu_runs_failed_total", {
      run_type: row.run_type ?? "unknown",
      queue: row.queue_name ?? "unknown",
    });
  }
}

/** A lost claimant consumes the same failure budget as a thrown handler. */
async function recoverStaleQueueClaims(thresholdMs: number, includeRunning: boolean): Promise<number> {
  const sql = getDb();
  const exhausted = sql`COALESCE(attempts, 0) + 1 >= COALESCE(max_attempts, 3)`;
  const rows = await sql`
    UPDATE public.runs
    SET status = CASE WHEN ${exhausted} THEN 'failed' ELSE 'pending' END,
        attempts = COALESCE(attempts, 0) + 1,
        completed_at = CASE WHEN ${exhausted} THEN now() ELSE NULL END,
        error_message = CASE WHEN ${exhausted}
          THEN 'Queue claim expired after exhausting its attempt budget' ELSE error_message END,
        claimed_at = NULL,
        claimed_by = NULL,
        run_at = now()
    WHERE ${includeRunning ? sql`status IN ('claimed', 'running')` : sql`status = 'claimed'`}
      AND run_type IN ('chat_message', 'schedule', 'agent_run', 'internal', 'task')
      -- Human approvals have a separate inline lease/reconciliation owner.
      AND COALESCE(approval_status, 'auto') = 'auto'
      AND (${includeRunning ? sql`claimed_at IS NULL OR` : sql``}
           claimed_at < now() - (${thresholdMs}::int * interval '1 millisecond'))
    RETURNING id, status, run_type, queue_name
  `;
  recordQueueFailures(rows.filter((row) => row.status === 'failed'));
  return rows.length;
}

/**
 * Insert one lobu-queue job inside the caller's transaction, so the job and
 * the caller's own writes commit (and its wakeup NOTIFY fires) together.
 * `RunsQueue.send` is this in a transaction of its own. `connectionId` stamps
 * `runs.connection_id` for jobs that belong to one connection.
 */
export async function insertQueueJob<T>(
  tx: DbClient,
  queueName: string,
  data: T,
  options?: QueueOptions & { connectionId?: number },
): Promise<string> {
  const runType = classifyQueue(queueName);
  const idempotencyKey = options?.singletonKey ?? null;
  const maxAttempts = options?.retryLimit ?? 3;
  const delayMs = options?.delayMs ?? 0;
  const priority = options?.priority ?? 0;
  const retryDelaySeconds = options?.retryDelay ?? null;
  const expireInSeconds = options?.expireInSeconds;
  const actionKey = options?.actionKey ?? null;
  // runAt/expires_at are interpolated as raw SQL fragments because
  // postgres-js can't parameterize an `interval` argument that is itself a JS
  // number-of-ms — we just compose the SQL.
  const runAtSql = delayMs > 0
    ? `now() + ${Number(delayMs) / 1000}::float * interval '1 second'`
    : "now()";
  const expiresAtSql = expireInSeconds && expireInSeconds > 0
    ? `now() + ${Number(expireInSeconds)}::int * interval '1 second'`
    : "NULL";

  // Pass the payload object through postgres-js's `sql.json()` helper so the
  // driver sends it as a single-encoded JSONB value. A `JSON.stringify(data)`
  // bound to a `$4::jsonb` parameter via `tx.unsafe()` round-trips as a JSONB
  // *string* (jsonb_typeof = 'string'), which breaks every downstream reader
  // using `action_input ->> 'field'`.
  const actionInput = tx.json(data ?? {});

  // runs.organization_id comes from the payload: the snapshot verifier checks
  // it via `WHERE organization_id = $X` in isRunOwnedByJwtScope.
  const organizationIdFromPayload =
    typeof (data as { organizationId?: unknown })?.organizationId ===
      "string" &&
    ((data as { organizationId?: string }).organizationId as string).length >
      0
      ? (data as { organizationId: string }).organizationId
      : null;

  // ON CONFLICT must match the index predicate exactly. The
  // `runs_idempotency_key_uniq` index is partial:
  //   WHERE idempotency_key IS NOT NULL
  //     AND status IN ('pending', 'claimed', 'running')
  // Rows whose status has already moved to a terminal value drop out of
  // the index, so a later enqueue with the same singleton key inserts a
  // fresh row instead of being silently swallowed.
  const result = await tx.unsafe<{ id: number | string }>(
    `INSERT INTO public.runs (
      run_type,
      queue_name,
      action_key,
      action_input,
      idempotency_key,
      max_attempts,
      attempts,
      status,
      run_at,
      priority,
      expires_at,
      retry_delay_seconds,
      organization_id,
      connection_id,
      initiator_kind,
      initiator_ref,
      created_by_user_id
    ) VALUES (
      $1, $2, $3, $4, $5, $6, 0, 'pending', ${runAtSql}, $7, ${expiresAtSql}, $8, $9, $10, $11, $12, $13
    )
    ON CONFLICT (idempotency_key)
      WHERE idempotency_key IS NOT NULL
        AND status IN ('pending', 'claimed', 'running')
    DO NOTHING
    RETURNING id`,
    [
      runType,
      queueName,
      actionKey,
      actionInput,
      idempotencyKey,
      maxAttempts,
      priority,
      retryDelaySeconds,
      organizationIdFromPayload,
      options?.connectionId ?? null,
      options?.initiator?.initiatorKind ?? null,
      options?.initiator ? tx.json(options.initiator.initiatorRef) : null,
      options?.initiator?.createdByUserId ?? null,
    ],
  );

  const id = result.length === 0 && idempotencyKey
    ? (await tx<{ id: number | string }>`
        SELECT id FROM public.runs
        WHERE idempotency_key = ${idempotencyKey}
          AND status IN ('pending', 'claimed', 'running')
        ORDER BY id DESC
        LIMIT 1
      `)[0]?.id
    : result[0]?.id;
  // A NOTIFY issued inside a transaction is delivered at commit, so listeners
  // never wake before the row is visible.
  await tx`SELECT pg_notify(${notifyChannelFor(queueName)}, ${queueName})`;
  return String(id ?? "");
}

export class RunsQueue implements IMessageQueue {
  private staleSweepTimer: ReturnType<typeof setInterval> | null = null;
  private isConnected = false;
  /** Set true on stop(); send/work check this and refuse new work. */
  private shuttingDown = false;

  isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  /** Workers keyed by queue name. */
  private workers = new Map<string, QueueWorker>();
  /** Per-channel subscribers, keyed by full per-queue_name channel. */
  private subscribersByChannel = new Map<string, Set<QueueWorker>>();
  /** Active LISTEN subscriptions, keyed by channel. */
  private listenSubs = new Map<string, { unlisten: () => Promise<unknown> }>();

  /**
   * Per-process claim identity. UUID instead of `process.pid` because pids
   * collide across Kubernetes pods — two replicas can each have pid 42, and
   * filtering ownership by pid would let one pod's heartbeat / completion
   * silently mutate another pod's claim. Generated once at construction and
   * stamped into `claimed_by` on every claim; every subsequent ownership
   * mutation (heartbeat / mark-completed / mark-failed / schedule-retry /
   * shutdown release) MUST include `AND claimed_by = ${this.claimedBy}` to
   * prevent cross-pod ownership corruption.
   */
  private readonly claimedBy: string;

  constructor() {
    if (!process.env.DATABASE_URL) {
      throw new Error("RunsQueue: DATABASE_URL is required");
    }
    this.claimedBy = `gateway-${randomUUID()}`;
  }

  // ── Lifecycle ───────────────────────────────────────────────────────────

  async start(): Promise<void> {
    if (this.isConnected) return;

    this.isConnected = true;
    this.shuttingDown = false;

    // Reset any rows orphaned by a hard crash before SIGTERM ran
    // (claimed/running with no recent heartbeat).
    await this.recoverStaleClaimedRowsOnStartup();

    this.startStaleSweep();
    logger.debug("Runs queue started");
  }

  /** At startup, reset rows orphaned by a hard crash. */
  private async recoverStaleClaimedRowsOnStartup(): Promise<void> {
    try {
      const recoveryWindowMs = intervals.runsClaimVisibilityTimeoutMs * 2;
      const count = await recoverStaleQueueClaims(recoveryWindowMs, true);
      if (count > 0) {
        logger.warn(
          `Startup recovery: recovered ${count} stale runs orphaned by crash`,
        );
      }
    } catch (err) {
      logger.warn(
        `Startup recovery scan failed: ${(err as Error).message}`,
      );
    }
  }

  async stop(): Promise<void> {
    this.isConnected = false;
    this.shuttingDown = true;

    // Graceful shutdown: stop accepting new claims, wait for in-flight
    // handlers to finish (with a timeout), then release any rows still in
    // `claimed` state by this consumer back to `pending`.
    for (const w of this.workers.values()) {
      w.stopped = true;
      w.wakeup();
    }

    const drainStart = Date.now();
    while (Date.now() - drainStart < SHUTDOWN_DRAIN_MS) {
      // `claiming` as well as `active`: a claim still inside `claimOne` is
      // about to become a row this process owns, so breaking the drain before
      // it lands would leave it claimed by an exiting pod.
      const inFlight = Array.from(this.workers.values()).reduce(
        (sum, w) => sum + w.claiming + w.active,
        0,
      );
      if (inFlight === 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    // Release any rows still claimed by this process so a fresh gateway
    // can pick them up immediately rather than waiting for the stale
    // sweeper. Filter by our per-process claim identity so a sibling pod's
    // in-flight claims aren't released out from under it.
    try {
      const released = await this.releaseAllClaims();
      if (released > 0) {
        logger.info(`Released ${released} claimed run(s) on shutdown`);
      }
    } catch (err) {
      logger.warn(
        `Failed to release claimed rows on shutdown: ${(err as Error).message}`,
      );
    }

    this.workers.clear();
    this.subscribersByChannel.clear();

    if (this.staleSweepTimer) {
      clearInterval(this.staleSweepTimer);
      this.staleSweepTimer = null;
    }

    // Tear down all LISTEN subscriptions on the shared postgres-js listener.
    const subs = Array.from(this.listenSubs.values());
    this.listenSubs.clear();
    for (const sub of subs) {
      try {
        await sub.unlisten();
      } catch {
        // ignore
      }
    }

    logger.debug("Runs queue stopped");
  }

  isHealthy(): boolean {
    return this.isConnected;
  }

  // ── Producer ────────────────────────────────────────────────────────────

  async createQueue(queueName: string): Promise<void> {
    if (!queueName) {
      throw new Error("queueName is required");
    }
  }

  async send<T>(
    queueName: string,
    data: T,
    options?: QueueOptions,
  ): Promise<string> {
    if (!this.isConnected) throw new Error("RunsQueue not started");
    if (this.shuttingDown) {
      throw new Error("RunsQueue is shutting down; refusing new work");
    }
    const id = await getDb().begin((tx: DbClient) =>
      insertQueueJob(tx, queueName, data, options),
    );

    logQueueTransition("enqueue", `Enqueued run ${id}`, {
      runId: id,
      queueName,
      runType: classifyQueue(queueName),
      priority: options?.priority ?? 0,
      idempotencyKey: options?.singletonKey ?? null,
    });

    return id;
  }

  // ── Consumer ────────────────────────────────────────────────────────────

  async work<T>(
    queueName: string,
    handler: JobHandler<T>,
    options?: { startPaused?: boolean },
  ): Promise<void> {
    if (!this.isConnected) throw new Error("RunsQueue not started");
    if (this.shuttingDown) {
      throw new Error("RunsQueue is shutting down; refusing new work");
    }

    // Re-register in place. The worker object is the concurrency boundary, so
    // swapping it out on a reconnect published a fresh `active: 0` alongside a
    // handler the old worker was still running, and the replacement's poll loop
    // then claimed a second row for a queue meant to run one at a time.
    // `registerWorker` is documented as safe to call repeatedly, so this ran
    // every time a worker's SSE connection came back.
    const existing = this.workers.get(queueName);
    if (existing) {
      existing.handler = handler as JobHandler<unknown>;
      existing.paused = options?.startPaused ?? false;
      existing.wakeup();
      await this.ensureChannelListened(notifyChannelFor(queueName));
      return;
    }

    const runType = classifyQueue(queueName);
    let resolveWake: (() => void) | null = null;
    const worker: QueueWorker = {
      queueName,
      runType,
      handler: handler as JobHandler<unknown>,
      concurrency: DEFAULT_WORKER_CONCURRENCY,
      paused: options?.startPaused ?? false,
      stopped: false,
      claiming: 0,
      active: 0,
      pendingWakeup: false,
      wakeup: () => {
        worker.pendingWakeup = true;
        if (resolveWake) {
          const r = resolveWake;
          resolveWake = null;
          r();
        }
      },
    };
    this.workers.set(queueName, worker);

    const channel = notifyChannelFor(queueName);
    let channelSet = this.subscribersByChannel.get(channel);
    if (!channelSet) {
      channelSet = new Set();
      this.subscribersByChannel.set(channel, channelSet);
    }
    channelSet.add(worker);
    await this.ensureChannelListened(channel);

    // Self-driving poll loop. Sleeps `intervals.runsPollIntervalMs` between
    // empty claims;
    // a NOTIFY for the channel cuts the sleep short.
    const loop = async () => {
      // Readiness drain begins before queue.stop(): finish active handlers but
      // leave new work for a replica that will remain available.
      while (!worker.stopped && !isShuttingDown()) {
        if (worker.paused) {
          await this.sleep(intervals.runsPollIntervalMs, worker, () => {
            resolveWake = null;
          }, (resolve) => {
            resolveWake = resolve;
          });
          continue;
        }
        if (worker.active >= worker.concurrency) {
          await this.sleep(50, worker, () => {
            resolveWake = null;
          }, (resolve) => {
            resolveWake = resolve;
          });
          continue;
        }
        try {
          worker.claiming += 1;
          let claimed: Awaited<ReturnType<RunsQueue["claimOne"]>>;
          try {
            claimed = await this.claimOne(worker);
          } finally {
            worker.claiming -= 1;
          }
          // Shutdown can begin while the claim above is in flight.
          // There is no await between this check and `active += 1`, so a row
          // claimed by a queue that is going away is handed back rather than
          // started on a process that is exiting.
          if (claimed && (worker.stopped || this.shuttingDown || isShuttingDown())) {
            await this.releaseClaim(claimed.runId);
            continue;
          }
          if (!claimed) {
            await this.sleep(intervals.runsPollIntervalMs, worker, () => {
              resolveWake = null;
            }, (resolve) => {
              resolveWake = resolve;
            });
            continue;
          }
          worker.active += 1;
          this.runHandler(worker, claimed).finally(() => {
            worker.active -= 1;
          });
        } catch (err) {
          logger.error(`Poll loop error for ${queueName}:`, err);
          await this.sleep(intervals.runsPollIntervalMs, worker, () => {
            resolveWake = null;
          }, (resolve) => {
            resolveWake = resolve;
          });
        }
      }
    };
    void loop();
  }

  async pauseWorker(queueName: string): Promise<void> {
    const w = this.workers.get(queueName);
    if (!w) return;
    w.paused = true;
  }

  async resumeWorker(queueName: string): Promise<void> {
    const w = this.workers.get(queueName);
    if (!w) return;
    w.paused = false;
    w.wakeup();
  }

  async getQueueStats(queueName: string): Promise<QueueStats> {
    const sql = getDb();
    const rows = await sql<{
      waiting: number;
      active: number;
      completed: number;
      failed: number;
    }>`
      SELECT
        COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0)::int AS waiting,
        COALESCE(SUM(CASE WHEN status IN ('claimed','running') THEN 1 ELSE 0 END), 0)::int AS active,
        COALESCE(SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END), 0)::int AS completed,
        COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0)::int AS failed
      FROM public.runs
      WHERE queue_name = ${queueName}
    `;
    const row = rows[0] ?? {} as Partial<{
      waiting: number;
      active: number;
      completed: number;
      failed: number;
    }>;
    return {
      waiting: Number(row.waiting ?? 0),
      active: Number(row.active ?? 0),
      completed: Number(row.completed ?? 0),
      failed: Number(row.failed ?? 0),
    };
  }

  // ── Internals ───────────────────────────────────────────────────────────

  /** Claim one row scoped to the worker's `queue_name`. */
  private async claimOne(worker: QueueWorker): Promise<{
    runId: number;
    payload: unknown;
    attempts: number;
    maxAttempts: number;
    retryDelaySeconds: number | null;
    organizationId: string | null;
    createdByUserId: string | null;
  } | null> {
    const sql = getDb();
    const claimedBy = this.claimedBy;
    const rows = await sql<{
      id: number | string;
      action_input: unknown;
      attempts: number | string;
      max_attempts: number | string;
      retry_delay_seconds: number | string | null;
      organization_id: string | null;
      created_by_user_id: string | null;
    }>`
      WITH next_run AS (
        SELECT id FROM public.runs
        WHERE status = 'pending'
          AND run_type = ${worker.runType}
          AND queue_name = ${worker.queueName}
          AND run_at <= now()
          AND (expires_at IS NULL OR expires_at > now())
        ORDER BY priority DESC, run_at ASC, id ASC
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      )
      UPDATE public.runs r
      SET status = 'claimed',
          claimed_at = now(),
          claimed_by = ${claimedBy}
      FROM next_run nr
      WHERE r.id = nr.id
      RETURNING r.id, r.action_input, r.attempts, r.max_attempts, r.retry_delay_seconds,
        r.organization_id, r.created_by_user_id
    `;
    const row = rows[0];
    if (!row) return null;
    // Every streamed delta is a job, and the run row keeps who claimed it and
    // when it completed, so claim and completion stay out of the info log.
    logQueueTransition(
      "claim",
      `Claimed run ${row.id}`,
      {
        runId: Number(row.id),
        queueName: worker.queueName,
        attempts: Number(row.attempts ?? 0),
      },
      "debug",
    );
    return {
      runId: Number(row.id),
      payload: row.action_input,
      attempts: Number(row.attempts ?? 0),
      maxAttempts: Number(row.max_attempts ?? 3),
      retryDelaySeconds:
        row.retry_delay_seconds === null
          ? null
          : Number(row.retry_delay_seconds),
      organizationId: row.organization_id,
      createdByUserId: row.created_by_user_id,
    };
  }

  private async runHandler(
    worker: QueueWorker,
    claimed: {
      runId: number;
      payload: unknown;
      attempts: number;
      maxAttempts: number;
      retryDelaySeconds: number | null;
      organizationId: string | null;
      createdByUserId: string | null;
    },
  ): Promise<void> {
    const job: QueueJob<unknown> = {
      id: String(claimed.runId),
      data: claimed.payload,
      name: worker.queueName,
      attempt: claimed.attempts,
      maxAttempts: claimed.maxAttempts,
      claimedBy: this.claimedBy,
    };
    const heartbeat = setInterval(() => {
      void this.heartbeatClaim(claimed.runId);
    }, intervals.runsClaimHeartbeatIntervalMs);
    if (typeof heartbeat.unref === "function") heartbeat.unref();
    // One span per claimed run, joined to the trace that enqueued it when the
    // payload carries one, so a failing job shows up under its request.
    // Producers carry trace context in `platformMetadata.traceparent`, the field
    // the message and thread-response consumers read.
    const span = createChildSpan(
      `run ${worker.queueName}`,
      traceparentHeader(
        (
          claimed.payload as {
            platformMetadata?: { traceparent?: unknown };
          } | null
        )?.platformMetadata?.traceparent,
      ),
      {
        "lobu.run_id": claimed.runId,
        "lobu.run_type": worker.runType,
        "lobu.queue": worker.queueName,
        "lobu.attempt": claimed.attempts,
        // The run's owning org and creating user, as the request span carries
        // them, so a failed job counts toward the issue's affected orgs/users.
        ...(claimed.organizationId ? { "lobu.org_id": claimed.organizationId } : {}),
        ...(claimed.createdByUserId ? { "user.id": claimed.createdByUserId } : {}),
      },
    );
    try {
      await runInSpanContext(span, () => worker.handler(job));
      span?.setStatus({ code: SpanStatusCode.OK });
      await this.markCompleted(claimed.runId);
    } catch (err) {
      if (isDeferralError(err)) {
        span?.setAttribute("lobu.run_deferred", true);
      } else {
        const finalAttempt =
          err instanceof QueueTerminalError || claimed.attempts + 1 >= claimed.maxAttempts;
        span?.setAttribute(
          "lobu.run_final_attempt",
          finalAttempt,
        );
        if (err instanceof QueueRoutingRetryError && !finalAttempt) {
          span?.setAttribute("lobu.run_routing_retry", true);
        } else if (err instanceof QueueReportedError) {
          span?.setStatus({ code: SpanStatusCode.ERROR });
        } else {
          recordError(span, err, { scope: `run ${worker.queueName}` });
        }
      }
      if (err instanceof QueueTerminalError) {
        // The provider may already have accepted part or all of the delivery.
        // Keep the failed row for reconciliation instead of sending it again.
        await this.markFailed(claimed.runId, err);
      } else if (isDeferralError(err)) {
        // Waiting, not failing — reschedule without consuming an attempt
        // (see isDeferralError in types.ts for the contract).
        await this.scheduleRetry(
          claimed.runId,
          claimed.attempts,
          claimed.retryDelaySeconds,
        );
      } else {
        const nextAttempt = claimed.attempts + 1;
        if (nextAttempt >= claimed.maxAttempts) {
          await this.markFailed(claimed.runId, err);
        } else {
          await this.scheduleRetry(
            claimed.runId,
            nextAttempt,
            claimed.retryDelaySeconds,
          );
        }
      }
    } finally {
      clearInterval(heartbeat);
      span?.end();
    }
  }

  /** Refresh `claimed_at` so the stale-claim sweeper does not reclaim a row
   *  whose handler is still running. Filters on `claimed_by = ${this.claimedBy}`
   *  so a sibling pod that has since reclaimed this row (after a heartbeat
   *  gap → sweep → re-claim cycle) doesn't have its claim silently extended
   *  by ours. */
  private async heartbeatClaim(runId: number): Promise<void> {
    try {
      const sql = getDb();
      await sql`
        UPDATE public.runs
        SET claimed_at = now()
        WHERE id = ${runId}
          AND status = 'claimed'
          AND claimed_by = ${this.claimedBy}
      `;
    } catch (err) {
      logger.warn({ runId, err }, "runs-queue heartbeat failed");
    }
  }

  private async markCompleted(runId: number): Promise<void> {
    const sql = getDb();
    await sql`
      UPDATE public.runs
      SET status = 'completed',
          completed_at = now()
      WHERE id = ${runId}
        AND status = 'claimed'
        AND claimed_by = ${this.claimedBy}
    `;
    logQueueTransition("complete", `Completed run ${runId}`, { runId }, "debug");
  }

  private async markFailed(runId: number, err: unknown): Promise<void> {
    const sql = getDb();
    const message = getErrorMessage(err);
    const rows = await sql`
      UPDATE public.runs
      SET status = 'failed',
          completed_at = now(),
          error_message = ${message},
          attempts = attempts + 1
      WHERE id = ${runId}
        AND status = 'claimed'
        AND claimed_by = ${this.claimedBy}
      RETURNING run_type, queue_name
    `;
    const row = rows[0] as
      | { run_type?: string; queue_name?: string }
      | undefined;
    // Only emit when we actually transitioned the row (a sibling pod may have
    // reclaimed it after a heartbeat gap). The failed `runs` row is the durable
    // dead-letter record (kept FAILED_RUNS_RETENTION_DAYS); this counter is the
    // aggregate, alertable signal the log alone never provided — a
    // user-facing reply (run_type='chat_message') here was silently dropped.
    if (row) recordQueueFailures([{ run_type: row.run_type ?? null, queue_name: row.queue_name ?? null }]);
    // Per-run terminal failures remain warnings to avoid an alert per failed run.
    // The aggregate "we have failed runs" signal lives on lobu_runs_failed_total.
    logger.warn(`Run ${runId} failed: ${message}`);
  }

  private async scheduleRetry(
    runId: number,
    attempt: number,
    retryDelaySeconds: number | null,
  ): Promise<void> {
    const sql = getDb();
    const delay = retryDelaySeconds !== null
      ? Math.max(0, retryDelaySeconds)
      : backoffSeconds(attempt);
    await sql`
      UPDATE public.runs
      SET status = 'pending',
          attempts = ${attempt},
          run_at = now() + (${delay}::int * interval '1 second'),
          claimed_at = NULL,
          claimed_by = NULL
      WHERE id = ${runId}
        AND status = 'claimed'
        AND claimed_by = ${this.claimedBy}
    `;
    logQueueTransition("retry", `Scheduled retry for run ${runId}`, {
      runId,
      attempt,
      delaySeconds: delay,
    });
  }

  /** Release every row still claimed by this process. Scoped to our own claim
   *  identity so a sibling pod's in-flight claims are left alone. */
  private async releaseAllClaims(): Promise<number> {
    const sql = getDb();
    const result = await sql`
      UPDATE public.runs
      SET status = 'pending',
          claimed_at = NULL,
          claimed_by = NULL
      WHERE claimed_by = ${this.claimedBy}
        AND status = 'claimed'
    `;
    return result.count;
  }

  /** Hand a just-claimed row straight back to `pending`. Scoped to this
   *  process's claim identity for the same reason `scheduleRetry` is: a sibling
   *  pod that reclaimed the row after a heartbeat gap keeps it. */
  private async releaseClaim(runId: number): Promise<void> {
    const sql = getDb();
    await sql`
      UPDATE public.runs
      SET status = 'pending',
          claimed_at = NULL,
          claimed_by = NULL
      WHERE id = ${runId}
        AND status = 'claimed'
        AND claimed_by = ${this.claimedBy}
    `;
    logQueueTransition("release", `Released run ${runId} on shutdown`, { runId });
  }

  /**
   * Subscribe to a per-queue_name channel via the shared postgres-js
   * listener. Idempotent — repeat calls return immediately. postgres-js
   * handles disconnect/reconnect internally and re-LISTENs on its own;
   * callers don't need a reconnect timer.
   */
  private async ensureChannelListened(channel: string): Promise<void> {
    if (this.listenSubs.has(channel)) return;
    try {
      const sub = await getDbListener().listen(channel, () => {
        const set = this.subscribersByChannel.get(channel);
        if (!set) return;
        for (const w of set) w.wakeup();
      });
      this.listenSubs.set(channel, { unlisten: sub.unlisten });
      logger.debug(`LISTEN ${channel}`);
    } catch (err) {
      logger.warn(
        `LISTEN ${channel} failed: ${(err as Error).message}`,
      );
    }
  }

  /** Sleep for `ms` or until the worker's wakeup() is called or it stops. */
  private async sleep(
    ms: number,
    worker: QueueWorker,
    onClear: () => void,
    onCapture: (resolve: () => void) => void,
  ): Promise<void> {
    if (worker.pendingWakeup) {
      worker.pendingWakeup = false;
      return;
    }
    return new Promise<void>((resolve) => {
      let resolved = false;
      const finish = () => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timer);
        worker.pendingWakeup = false;
        onClear();
        resolve();
      };
      const timer = setTimeout(finish, ms);
      timer.unref?.();
      onCapture(finish);
      if (worker.stopped) finish();
    });
  }

  // ── Stale-claim recovery ────────────────────────────────────────────────

  private staleSweepInFlight = false;

  private startStaleSweep(): void {
    if (this.staleSweepTimer) return;
    const tick = async () => {
      if (this.staleSweepInFlight) return;
      this.staleSweepInFlight = true;
      try {
        // Both recovery paths use the configured claim visibility deadline.
        const thresholdMs = intervals.runsClaimVisibilityTimeoutMs;
        const count = await recoverStaleQueueClaims(thresholdMs, false);
        if (count > 0) {
          // Reclamation is operational housekeeping; retain a warning for diagnosis.
          logger.warn(
            `Recovered ${count} stale runs (claimed > ${
              thresholdMs / 1000
            }s ago)`,
          );
        }
      } catch (err) {
        logger.warn(
          `Stale-claim sweep failed: ${(err as Error).message}`,
        );
      } finally {
        this.staleSweepInFlight = false;
      }
    };
    void tick();
    this.staleSweepTimer = setInterval(tick, STALE_SWEEP_INTERVAL_MS);
    this.staleSweepTimer.unref?.();
  }
}

/**
 * Terminalize expired pending work and delete terminal lobu-queue runs older than
 * the configured retention window. Called from the periodic ephemeral-table
 * sweep. RUNS_RETENTION_DAYS env override (defaults to 30).
 */
export async function sweepCompletedRuns(): Promise<number> {
  const sql = getDb();
  const retentionDays = (() => {
    const raw = Number(process.env.RUNS_RETENTION_DAYS);
    return Number.isFinite(raw) && raw > 0 ? raw : 30;
  })();
  // Failed runs are the dead-letter record an operator inspects/replays. Keep
  // them at least as long as completed runs, but allow a longer, independent
  // window via FAILED_RUNS_RETENTION_DAYS so the dead-letter lane isn't pruned
  // at the same cadence as routine completions. Defaults to retentionDays, so
  // execution is unchanged unless an operator opts into a longer window.
  const failedRetentionDays = (() => {
    const raw = Number(process.env.FAILED_RUNS_RETENTION_DAYS);
    return Number.isFinite(raw) && raw > 0
      ? Math.max(raw, retentionDays)
      : retentionDays;
  })();

  let total = 0;

  const expired = await sql`
      UPDATE runs
      SET status = 'failed', completed_at = now(),
          claimed_at = NULL, claimed_by = NULL,
          error_message = 'Queue job expired before completion'
      WHERE expires_at IS NOT NULL
        AND expires_at <= now()
        AND status = 'pending'
        AND run_type IN ('chat_message', 'schedule', 'agent_run', 'internal', 'task')
        -- A pending approval's expires_at is a decision deadline, settled as
        -- 'expired' (with its card) by the approval deadline sweep — never a
        -- queue job to fail here.
        AND approval_status IS DISTINCT FROM 'pending'
      RETURNING run_type, queue_name
  `;
  recordQueueFailures(expired);
  total += expired.length;

  const aged = await sql`
    WITH d AS (
      DELETE FROM runs
      WHERE status IN ('completed', 'cancelled', 'timeout')
        AND run_type IN ('chat_message', 'schedule', 'agent_run', 'internal', 'task')
        AND completed_at IS NOT NULL
        AND completed_at < now() - (${retentionDays}::int * interval '1 day')
      RETURNING id
    )
    SELECT count(*)::int AS count FROM d
  `;
  total += Number((aged[0] as { count?: number } | undefined)?.count ?? 0);

  // Dead-letter lane: prune failed runs on their own (>=) retention window.
  const agedFailed = await sql`
    WITH d AS (
      DELETE FROM runs
      WHERE status = 'failed'
        AND run_type IN ('chat_message', 'schedule', 'agent_run', 'internal', 'task')
        AND completed_at IS NOT NULL
        AND completed_at < now() - (${failedRetentionDays}::int * interval '1 day')
      RETURNING id
    )
    SELECT count(*)::int AS count FROM d
  `;
  total += Number((agedFailed[0] as { count?: number } | undefined)?.count ?? 0);

  // Bound receipt storage by the configured retention window. Agent-turn
  // rows are not pruned above; replay after this window can repeat a write.
  total += await pruneTurnWriteReceipts(retentionDays);

  return total;
}
