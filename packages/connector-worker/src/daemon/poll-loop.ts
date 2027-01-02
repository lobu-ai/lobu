/**
 * Shared worker poll lifecycle.
 *
 * The full connector worker and the lean device daemon use the same health,
 * polling, concurrency, and graceful-shutdown lifecycle. Run execution stays
 * injected so the device build does not import fleet connector machinery.
 */

import { shutdownTracing } from '@lobu/core';
import { WORKER_POLL_MAX_WAIT_SECONDS } from '@lobu/core/contracts/worker/protocol';
import {
  POLL_DEADLINE_MS,
  type PollLaneCapacity,
  type PollResponse,
  WorkerHttpError,
  WorkerUpgradeRequiredError,
  type WorkerClient,
} from './client.js';
import { log } from './log.js';
import { type ResourceAdmission, RESOURCE_ADMISSION_INTERVAL_MS } from './resource-admission.js';

export interface WorkerPollLoopOptions {
  client: WorkerClient;
  pollIntervalMs?: number;
  /**
   * Optional ceiling for the delay between claims. Device daemons that expose
   * short-deadline source reads use this so an idle server hint cannot consume
   * the caller's whole queue budget before the run is claimed.
   */
  maxIdleDelayMs?: number;
  maxConcurrentJobs?: number;
  /**
   * Give agent turns their own budget. `maxConcurrentJobs` then budgets only
   * connector work (syncs, actions, auth, embedding backfills). Unset keeps
   * the single shared budget that device daemons and the embedded worker use.
   */
  maxConcurrentAgentTurns?: number;
  /** Fleet-local resource gate; omitted for device and embedded workers. */
  resourceAdmission?: ResourceAdmission;
  execute: (job: PollResponse) => Promise<unknown>;
  beforeIdlePoll?: () => Promise<void>;
  /** Persisted device credentials treat poll-time revocation as terminal. */
  failClosedOnPollAuthError?: boolean;
  /** A successful gateway poll, including reading the response body. */
  onPollCompleted?: (completedAt: number) => void;
  /** Called with the new count each time a run starts or finishes. */
  onActiveJobsChange?: (activeJobs: number) => void;
}

export type WorkerPollLoopExit = (code: number) => void;

/** Drain budget for a daemon nobody told how long it has (devices, local runs). */
const DEFAULT_SHUTDOWN_DRAIN_MS = 30_000;
/**
 * Reserved at the end of the pod's grace period for the exit itself, so the
 * daemon leaves on its own terms instead of being SIGKILLed mid-report.
 */
const SHUTDOWN_EXIT_MARGIN_MS = 15_000;

/**
 * The pod's whole grace period after SIGTERM. A fleet pod is SIGKILLed
 * `terminationGracePeriodSeconds` after SIGTERM; the chart passes that same
 * value as `WORKER_SHUTDOWN_GRACE_SECONDS`. Anything else keeps the fixed
 * default drain plus the exit margin.
 */
function resolveWorkerShutdownGraceMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.WORKER_SHUTDOWN_GRACE_SECONDS?.trim();
  const seconds = raw ? Number(raw) : Number.NaN;
  if (!Number.isInteger(seconds) || seconds < 0) {
    return DEFAULT_SHUTDOWN_DRAIN_MS + SHUTDOWN_EXIT_MARGIN_MS;
  }
  return seconds * 1000;
}

/** How long SIGTERM waits for in-flight runs: the grace minus the exit margin. */
function resolveWorkerShutdownDrainMs(env: NodeJS.ProcessEnv = process.env): number {
  return Math.max(0, resolveWorkerShutdownGraceMs(env) - SHUTDOWN_EXIT_MARGIN_MS);
}

export interface WorkerPollLoopSignalOptions {
  /** Only a supervised parent/child launch treats stdin EOF as shutdown. */
  stdinEof?: boolean;
}

export class WorkerPollLoop {
  private readonly client: WorkerClient;
  private readonly pollIntervalMs: number;
  private readonly maxIdleDelayMs?: number;
  private readonly maxConcurrentJobs: number;
  private readonly maxConcurrentAgentTurns?: number;
  private readonly resourceAdmission?: ResourceAdmission;
  private readonly execute: (job: PollResponse) => Promise<unknown>;
  private readonly beforeIdlePoll?: () => Promise<void>;
  private readonly failClosedOnPollAuthError: boolean;
  private readonly onPollCompleted?: WorkerPollLoopOptions['onPollCompleted'];
  private readonly onActiveJobsChange?: (activeJobs: number) => void;
  private running = false;
  private admittingJobs = true;
  private activeJobs = 0;
  /** Runs charged to the agent-turn budget; only counted when it is set. */
  private activeAgentTurns = 0;
  private capacityVersion = 0;
  private wakePoll?: (capacityReleased?: boolean) => void;
  private pendingPoll?: { controller: AbortController; startedAt: number };
  private lastPollAt = -Infinity;

  constructor(options: WorkerPollLoopOptions) {
    this.client = options.client;
    this.pollIntervalMs = options.pollIntervalMs ?? 10000;
    this.maxIdleDelayMs = options.maxIdleDelayMs === undefined
      ? undefined
      : Math.max(1, options.maxIdleDelayMs);
    this.maxConcurrentJobs = Math.max(1, options.maxConcurrentJobs ?? 1);
    this.maxConcurrentAgentTurns = options.maxConcurrentAgentTurns === undefined
      ? undefined
      : Math.max(1, options.maxConcurrentAgentTurns);
    this.execute = options.execute;
    this.resourceAdmission = options.resourceAdmission;
    this.beforeIdlePoll = options.beforeIdlePoll;
    this.failClosedOnPollAuthError = options.failClosedOnPollAuthError === true;
    this.onPollCompleted = options.onPollCompleted;
    this.onActiveJobsChange = options.onActiveJobsChange;
  }

  async start(): Promise<void> {
    if (this.running) {
      log.info('[daemon] Already running');
      return;
    }

    if (!(await this.client.healthCheck())) {
      throw new Error('Backend health check failed');
    }
    if (!this.admittingJobs) return;

    log.info(
      this.maxConcurrentAgentTurns === undefined
        ? `[daemon] Starting worker daemon (max concurrent jobs: ${this.maxConcurrentJobs})...`
        : `[daemon] Starting worker daemon (max concurrent connector jobs: ${this.maxConcurrentJobs}, agent turns: ${this.maxConcurrentAgentTurns})...`
    );
    this.running = true;
    while (this.running) {
      if (this.activeJobs === 0) await this.beforeIdlePoll?.();
      let nextDelayMs: number | undefined;
      // A job may finish while the HTTP poll is in flight, before its wait
      // exists. Keep that completion observable when deciding whether to wait.
      let capacityVersion: number | undefined = this.capacityVersion;
      try {
        nextDelayMs = await this.pollAndExecute();
      } catch (err) {
        if (!this.running) break;
        // Server errors retain their retry backoff even if a slot opens.
        capacityVersion = undefined;
        // Below the server's version floor, every retry sends the same version
        // and is refused the same way: stop, so the launcher can say how to
        // update instead of logging a poll error every interval forever.
        if (err instanceof WorkerUpgradeRequiredError) throw err;
        if (
          this.failClosedOnPollAuthError &&
          err instanceof WorkerHttpError &&
          (err.status === 401 || err.status === 403)
        ) {
          throw err;
        }
        log.info('[daemon] Poll error:', err);
      }
      if (this.running) {
        const requestedDelayMs = nextDelayMs ?? this.pollIntervalMs;
        const delayMs = nextDelayMs === undefined || this.maxIdleDelayMs === undefined
          ? requestedDelayMs
          : Math.min(requestedDelayMs, this.maxIdleDelayMs);
        await this.waitForNextPoll(delayMs, capacityVersion);
      }
    }
    log.info('[daemon] Stopped');
  }

  /** Timers may pause during sleep. Only interrupt an overdue request, never
   * a healthy long poll or the separate controller used by active jobs. */
  wake(now = Date.now()): void {
    if (!this.running) return;
    if (this.pendingPoll && now - this.pendingPoll.startedAt >= POLL_DEADLINE_MS) {
      this.pendingPoll.controller.abort();
    }
    this.wakePoll?.();
  }

  stop(): void {
    log.info('[daemon] Stopping...');
    this.running = false;
    this.admittingJobs = false;
    this.pendingPoll?.controller.abort();
    this.wakePoll?.();
  }

  async waitForActiveJobs(timeoutMs = 30000, pollMs = 500): Promise<boolean> {
    if (this.activeJobs === 0) return true;

    log.debug(`[daemon] Waiting for ${this.activeJobs} active job(s) to finish...`);
    const deadline = Date.now() + timeoutMs;
    while (this.activeJobs > 0 && Date.now() < deadline) {
      await this.sleep(pollMs);
    }

    if (this.activeJobs > 0) {
      log.info(
        `[daemon] Timed out after ${timeoutMs}ms waiting for ${this.activeJobs} active job(s)`
      );
      return false;
    }

    log.debug('[daemon] All active jobs completed');
    return true;
  }

  /** Free slots per budget, or undefined while every run shares one budget. */
  private laneCapacity(): PollLaneCapacity | undefined {
    if (this.maxConcurrentAgentTurns === undefined) return undefined;
    return {
      agentTurns: Math.max(0, this.maxConcurrentAgentTurns - this.activeAgentTurns),
      connectorJobs: Math.max(
        0,
        this.maxConcurrentJobs - (this.activeJobs - this.activeAgentTurns)
      ),
    };
  }

  private freeSlots(lanes: PollLaneCapacity | undefined): number {
    return lanes
      ? lanes.agentTurns + lanes.connectorJobs
      : Math.max(0, this.maxConcurrentJobs - this.activeJobs);
  }

  private async pollAndExecute(): Promise<number | undefined> {
    if (!this.admittingJobs) return undefined;
    const budgetLanes = this.laneCapacity();
    const resourceCapacity = this.resourceAdmission?.capacity();
    // Recheck local pressure frequently without turning that cadence into
    // gateway heartbeats. A recovered worker can claim immediately; a paused
    // one still reports liveness at the normal polling interval.
    if (resourceCapacity === 0 && performance.now() - this.lastPollAt < this.pollIntervalMs) {
      return RESOURCE_ADMISSION_INTERVAL_MS;
    }
    const lanes = resourceCapacity === 0 && budgetLanes
      ? { agentTurns: 0, connectorJobs: 0 }
      : budgetLanes;
    const capacityAvailable = Math.min(this.freeSlots(lanes), resourceCapacity ?? Infinity);
    const controller = new AbortController();
    const startedAt = Date.now();
    this.pendingPoll = { controller, startedAt };
    let job: PollResponse;
    try {
      this.lastPollAt = performance.now();
      job = await this.client.poll(capacityAvailable, {
        // A worker with no free slot must not hold the request: it cannot take
        // the run the hold would return. Nor may one whose turn budget is full:
        // the hold cannot learn that a turn slot reopened, so a queued chat
        // turn would wait out the whole hold. Polling without one re-polls as
        // soon as any run finishes. A full connector budget still holds: a
        // connector slot freed mid-hold is taken only when the hold returns,
        // at most WORKER_POLL_MAX_WAIT_SECONDS later, which a minutes-long sync
        // can bear; not holding would instead cost every chat turn the idle
        // poll interval for as long as the connector slots stay busy.
        waitSeconds:
          capacityAvailable > 0 && (lanes === undefined || lanes.agentTurns > 0)
            ? WORKER_POLL_MAX_WAIT_SECONDS
            : 0,
        signal: controller.signal,
        ...(lanes ? { lanes } : {}),
      });
    } catch (error) {
      // A wake that interrupted an overdue poll should immediately re-poll.
      // Preserve ordinary backoff, authentication and version refusals.
      if (this.running && controller.signal.aborted &&
          (error === controller.signal.reason || (error instanceof Error && error.name === 'AbortError'))) {
        return 0;
      }
      throw error;
    } finally {
      this.pendingPoll = undefined;
    }
    // A buffered response can beat abort on wake, or arrive before the wake
    // notification. Preserve any claim, but require a fresh poll for health.
    const completedAt = Date.now();
    const elapsed = completedAt - startedAt;
    const fresh = !controller.signal.aborted && elapsed >= 0 && elapsed < POLL_DEADLINE_MS;
    if (fresh) this.onPollCompleted?.(completedAt);
    if (!job.run_id) {
      if (!fresh) return 0;
      if (!this.admittingJobs) return undefined;
      const nextPoll = job.next_poll_seconds ?? 30;
      log.debug(`[daemon] No runs available, next poll in ${nextPoll}s`);
      const delay = Number.isFinite(nextPoll) && nextPoll >= 0 ? nextPoll * 1000 : 1000;
      // Resource pressure can recover while every turn is still waiting on a
      // provider. Recheck locally instead of sleeping through the server hint.
      return resourceCapacity === 0 ? Math.min(delay, RESOURCE_ADMISSION_INTERVAL_MS) : delay;
    }

    // A zero-capacity response should be impossible: the server must not enter
    // a claim lane when the worker truthfully reports no free slot. Do not
    // execute a job if a server bug violates that contract.
    if (capacityAvailable === 0) {
      log.info(
        `[daemon] Server returned run ${job.run_id} while worker is at capacity; leaving it untouched`
      );
      return undefined;
    }

    // An agent turn takes a turn slot; everything else is connector work. The
    // gateway gates turns on `agent_turn` and connector runs on compiled
    // capacity, but an embedding backfill has no gate besides free capacity,
    // so it can arrive while only turn slots are free. It then borrows a turn
    // slot: total concurrency stays within both budgets, and backfills are few
    // (one per organization, a handful per scheduler tick).
    const chargedToTurns = lanes !== undefined && (
      job.run_type === 'agent_turn'
        ? lanes.agentTurns > 0
        : lanes.connectorJobs === 0
    );
    this.activeJobs++;
    // Honour an admitted held claim even if pressure rose during the HTTP
    // request: the server may already own its lease. Only future claims pause.
    this.resourceAdmission?.started();
    if (chargedToTurns) this.activeAgentTurns++;
    this.onActiveJobsChange?.(this.activeJobs);
    Promise.resolve()
      .then(() => this.execute(job))
      .catch((err) => {
        log.info(`[daemon] Run ${job.run_id} crashed:`, err);
      })
      .finally(() => {
        this.activeJobs--;
        if (chargedToTurns) this.activeAgentTurns--;
        this.onActiveJobsChange?.(this.activeJobs);
        this.capacityVersion++;
        this.wakePoll?.(true);
      });
    // Fill remaining slots while the queue has work, then wait for capacity
    // or the normal heartbeat instead of delaying every successful claim.
    return this.resourceAdmission
      ? RESOURCE_ADMISSION_INTERVAL_MS
      : this.freeSlots(this.laneCapacity()) > 0 ? 0 : undefined;
  }

  private waitForNextPoll(ms: number, capacityVersion: number | undefined): Promise<void> {
    if (
      !this.running ||
      (capacityVersion !== undefined && capacityVersion !== this.capacityVersion)
    ) return Promise.resolve();

    return new Promise((resolve) => {
      const wake = (capacityReleased = false) => {
        if (capacityReleased && capacityVersion === undefined) return;
        clearTimeout(timer);
        this.wakePoll = undefined;
        resolve();
      };
      const timer = setTimeout(wake, ms);
      this.wakePoll = wake;
    });
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

export function createWorkerPollLoopShutdownHandler(
  loop: WorkerPollLoop,
  onShutdown: () => void | Promise<void> = () => loop.stop(),
  exit: WorkerPollLoopExit = process.exit
): (signal: string) => Promise<void> {
  const drainTimeoutMs = resolveWorkerShutdownDrainMs();
  const shutdownGraceMs = resolveWorkerShutdownGraceMs();
  let shuttingDown = false;
  return async (signal: string) => {
    if (shuttingDown) {
      console.error(`[daemon] Received ${signal} during shutdown, forcing exit`);
      exit(130);
      return;
    }
    shuttingDown = true;
    const shutdownDeadline = Date.now() + shutdownGraceMs;
    log.info(`\n[daemon] Received ${signal}, shutting down...`);
    let shutdownHookSucceeded = true;
    try {
      await onShutdown();
    } catch (error) {
      shutdownHookSucceeded = false;
      log.info('[daemon] Shutdown hook failed:', error);
    }
    log.info(`[daemon] Draining in-flight runs for up to ${drainTimeoutMs}ms`);
    const allDone = await loop.waitForActiveJobs(drainTimeoutMs);
    if (!allDone) log.info('[daemon] Forcing exit with active jobs still running');
    // Exporters can still be waiting on a collector. Spend only the grace
    // left after hooks/draining, cap telemetry at 5s, and retain 1s to exit.
    const tracingTimeoutMs = Math.min(
      5_000,
      Math.max(0, shutdownDeadline - Date.now() - 1_000)
    );
    if (tracingTimeoutMs > 0) {
      try {
        await shutdownTracing(tracingTimeoutMs);
      } catch (error) {
        log.info('[daemon] Tracing shutdown failed:', error);
      }
    }
    exit(allDone && shutdownHookSucceeded ? 0 : 1);
  };
}

export function installWorkerPollLoopSignals(
  loop: WorkerPollLoop,
  onShutdown: () => void | Promise<void> = () => loop.stop(),
  options: WorkerPollLoopSignalOptions = { stdinEof: false }
): void {
  const gracefulShutdown = createWorkerPollLoopShutdownHandler(loop, onShutdown);
  process.on('SIGINT', () => void gracefulShutdown('SIGINT'));
  process.on('SIGTERM', () => void gracefulShutdown('SIGTERM'));
  if (options.stdinEof === true) {
    process.stdin.once('end', () => void gracefulShutdown('EOF'));
    process.stdin.resume();
  }
}
