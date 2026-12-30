/**
 * Bounded delivery of an immutable terminal outcome. Every run type ends here:
 * they share the retry loop and its classification, and differ in budget.
 * WorkerDecodeError identifies an unreadable response, not an execution
 * failure, and is surfaced without retrying.
 */
import { WorkerDecodeError, WorkerHttpError } from './client.js';
import type {
  CompleteActionRequest,
  CompleteAgentTurnRequest,
  CompleteAgentTurnResponse,
  CompleteAuthRequest,
  CompleteAutomationRequest,
  CompleteAutomationResponse,
  CompleteEmbeddingsRequest,
  CompleteRequest,
  ExecutorClient,
  LaneClient,
} from './client.js';
import { log } from './log.js';

interface TerminalDeliveryPolicy {
  deadlineMs: number;
  attempts: number;
  /** Pause before retry N (0-based), doubled each time; 0 retries at once. */
  backoffMs: number;
  retriable: (error: unknown) => boolean;
}

/**
 * Connector runs ride out a gateway rollout: a dying replica answers 5xx or
 * drops the connection, and an immediate retry would reach the same one. Six
 * attempts back off 1s, 2s, 4s, 8s, 16s, all inside 90s -- the reaper writes
 * a run off 120s after its last heartbeat, and the executor stops heartbeating
 * up to 30s before delivery starts. A 4xx other than 429 is the gateway's
 * answer and is not re-sent.
 */
const CONNECTOR_DELIVERY: TerminalDeliveryPolicy = {
  deadlineMs: 90_000,
  attempts: 6,
  backoffMs: 1_000,
  retriable: isRetriableDeliveryFailure,
};

/** Compresses a connector run's delivery budget; tests pass this to keep backoff fast. */
export type DeliveryTiming = Partial<Pick<TerminalDeliveryPolicy, 'deadlineMs' | 'backoffMs'>>;

/**
 * Agent turns retry transient delivery failures across a short gateway outage.
 * Except for rate limiting (429), a 4xx is the gateway's decision and is not
 * retried. In particular, a divergent completion must retain its 409.
 */
const AGENT_TURN_DELIVERY: TerminalDeliveryPolicy = {
  deadlineMs: 60_000,
  attempts: 4,
  backoffMs: 1_000,
  retriable: isRetriableDeliveryFailure,
};

/**
 * A device Automation keeps heartbeating while its exit report is delivered, so
 * it can wait longer: pauses of 2s, 4s, 8s, 16s and 32s, about a minute, with
 * 30s for the first attempt.
 */
const AUTOMATION_DELIVERY: TerminalDeliveryPolicy = {
  deadlineMs: 180_000,
  attempts: 6,
  backoffMs: 2_000,
  retriable: isRetriableDeliveryFailure,
};

/**
 * A delivery failure's retry classification: HTTP 5xx/429 and transport errors
 * are retriable; an explicit decode failure or any other 4xx is not.
 */
export function isRetriableDeliveryFailure(err: unknown): boolean {
  if (err instanceof WorkerHttpError) return err.status >= 500 || err.status === 429;
  if (err instanceof WorkerDecodeError) return false;
  return true;
}

async function withTerminalDeliveryTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('terminal completion deadline exceeded')), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Retry one immutable terminal payload without changing its outcome.
 *
 * A timed-out attempt is retried, not abandoned: a hung connection is the
 * commonest transient failure, and abandoning it there would leave the rest of
 * the deadline unused. The timeout does not cancel the in-flight request, so a
 * retry can reach a gateway that already accepted the first one -- that is
 * safe because terminal writes are fenced: connector runs by
 * `status = 'running' AND claimed_by = worker_id` (a duplicate cannot repeat
 * the terminal write or its side effects), an Automation exit report by that
 * fence plus its `finalize_attempt`, an agent turn's by the run row lock
 * plus its stored completion hash (an exact retry is acknowledged, a divergent
 * one 409s).
 */
async function deliverTerminal<T>(
  send: () => Promise<T>,
  policy: TerminalDeliveryPolicy
): Promise<T> {
  const deadline = Date.now() + policy.deadlineMs;
  let lastError: unknown;
  for (let attempt = 0; attempt < policy.attempts; attempt += 1) {
    if (attempt > 0 && policy.backoffMs > 0) {
      const pause = Math.min(policy.backoffMs * 2 ** (attempt - 1), deadline - Date.now());
      if (pause > 0) await new Promise((resolve) => setTimeout(resolve, pause));
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      // Split the remaining budget across the attempts still to come, so a hung
      // connection cannot spend the whole deadline before anything is retried.
      const attemptsLeft = policy.attempts - attempt;
      return await withTerminalDeliveryTimeout(
        send(),
        Math.max(1, Math.floor(remaining / attemptsLeft))
      );
    } catch (error) {
      const retriable = policy.retriable(error);
      log.debug(
        `[executor] Terminal report failed (try ${attempt + 1}/${policy.attempts}, retriable=${retriable ? 'yes' : 'no'}):`,
        error
      );
      if (!retriable) throw error;
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/** `executeRun` is given the full client and hands its lanes the narrowed view of it. */
function terminalReports(client: LaneClient): ExecutorClient {
  return client as ExecutorClient;
}

/**
 * Deliver a connector run's report. A 409 to a re-sent report means the run is
 * already closed, normally by the earlier attempt whose answer was lost, so the
 * report is settled. The gateway answers a fleet worker 200 in the same state;
 * only a device worker, authorized per run, sees the 409.
 */
async function deliverConnectorOutcome(
  send: () => Promise<void>,
  timing: DeliveryTiming = {}
): Promise<void> {
  let resend = false;
  await deliverTerminal(
    async () => {
      const mayHaveLanded = resend;
      resend = true;
      try {
        await send();
      } catch (error) {
        if (mayHaveLanded && error instanceof WorkerHttpError && error.status === 409) return;
        throw error;
      }
    },
    { ...CONNECTOR_DELIVERY, ...timing }
  );
}

export async function completeSyncOnce(
  client: LaneClient,
  payload: CompleteRequest,
  timing?: DeliveryTiming
): Promise<void> {
  await deliverConnectorOutcome(() => terminalReports(client).complete(payload), timing);
}

export async function completeActionOnce(
  client: LaneClient,
  payload: CompleteActionRequest,
  timing?: DeliveryTiming
): Promise<void> {
  await deliverConnectorOutcome(() => terminalReports(client).completeAction(payload), timing);
}

export async function completeAuthOnce(
  client: LaneClient,
  payload: CompleteAuthRequest,
  timing?: DeliveryTiming
): Promise<void> {
  await deliverConnectorOutcome(() => terminalReports(client).completeAuth(payload), timing);
}

export async function completeEmbeddingsOnce(
  client: LaneClient,
  payload: CompleteEmbeddingsRequest,
  timing?: DeliveryTiming
): Promise<void> {
  await deliverConnectorOutcome(() => terminalReports(client).completeEmbeddings(payload), timing);
}

export function completeAutomationOnce(
  client: LaneClient,
  runId: number,
  payload: CompleteAutomationRequest
): Promise<CompleteAutomationResponse> {
  return deliverTerminal(
    () => terminalReports(client).completeAutomation(runId, payload),
    AUTOMATION_DELIVERY
  );
}

export function completeAgentTurnOnce(
  client: LaneClient,
  payload: CompleteAgentTurnRequest
): Promise<CompleteAgentTurnResponse> {
  return deliverTerminal(
    () => terminalReports(client).completeAgentTurn(payload),
    AGENT_TURN_DELIVERY
  );
}
