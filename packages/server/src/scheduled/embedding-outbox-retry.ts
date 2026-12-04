import { incrementCounter } from '../gateway/metrics/prometheus';

export const EMBEDDING_OUTBOX_RETRY_ALERT_THRESHOLD = 8;

export function recordEmbeddingOutboxRetriesAtThreshold(count: number): void {
  if (count > 0) incrementCounter('lobu_embedding_outbox_high_retry_total', {}, count);
}

/** Assignments applied only when a run transitions to a retryable terminal state. */
export const EMBEDDING_OUTBOX_RETRY_ASSIGNMENTS = `
  attempts = pending.attempts + 1,
  next_attempt_at = GREATEST(
    pending.next_attempt_at,
    now() + LEAST(360, power(2, LEAST(pending.attempts, 9))) * interval '1 minute'
  )
`;
