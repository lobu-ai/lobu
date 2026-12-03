/** Assignments applied only when a run transitions to a retryable terminal state. */
export const EMBEDDING_OUTBOX_RETRY_ASSIGNMENTS = `
  attempts = pending.attempts + 1,
  next_attempt_at = GREATEST(
    pending.next_attempt_at,
    now() + LEAST(360, power(2, LEAST(pending.attempts, 9))) * interval '1 minute'
  )
`;
