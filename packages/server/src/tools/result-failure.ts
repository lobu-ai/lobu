/**
 * A tool result that reports its own failure as data instead of throwing.
 *
 * `manage_operations` execute answers a device/connector run that ended
 * without a result as `{ action, run_id, status: 'failed' | 'timeout',
 * error_message, next_action }` — the reason is an `error_message`, never a
 * top-level `error` string. `isSoftErrorResult` only sees the string form, so
 * anything deciding "did this call fail" from that alone reads a failed or
 * timed-out device action as a success. The tool-invocation audit has always
 * counted both statuses as failures; this keeps the activity counters (the
 * MCP conversation's failed_count, and workspace activity) on the same rule.
 *
 * Non-terminal statuses (`completed`, `in_progress`, `pending_approval`,
 * `pending_check`) are successes: the caller has a result to read or a
 * decision to make, not a failure.
 */
export function isFailedOperationStatus(result: unknown): boolean {
  if (typeof result !== 'object' || result === null) return false;
  const status = (result as { status?: unknown }).status;
  return status === 'failed' || status === 'timeout' || status === 'error';
}
