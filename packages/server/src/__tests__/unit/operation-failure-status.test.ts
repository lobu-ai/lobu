import { describe, expect, it } from 'bun:test';
import { isFailedOperationStatus } from '../../tools/result-failure';

/**
 * `manage_operations` execute reports a device/connector run that ended
 * without a result as `{ action, run_id, status: 'failed' | 'timeout',
 * error_message, next_action }` — an `error_message`, never a top-level
 * `error` string. The MCP conversation's failed_count is decided by
 * `isSoftErrorResult`, which only reads a top-level `error`, so without this
 * status check a timed-out device action counts as a successful call while
 * the tool-invocation audit records the same call as failed.
 */
describe('isFailedOperationStatus', () => {
  it('treats a timed-out device run as a failure', () => {
    expect(
      isFailedOperationStatus({
        action: 'execute',
        run_id: 4392335,
        status: 'timeout',
        error_message: 'Run 4392335: caller cancelled the wait or reached its deadline after 3252ms, while the device was executing.',
        next_action: 'Read operations.getRun(4392335) for its result.',
      })
    ).toBe(true);
  });

  it('treats a failed device run as a failure', () => {
    expect(
      isFailedOperationStatus({
        action: 'execute',
        run_id: 4327352,
        status: 'failed',
        error_message: 'Detached while handling command.',
        next_action: 'Do not retry.',
      })
    ).toBe(true);
  });

  it('leaves every non-terminal state a success', () => {
    // These are not failures: the caller has a run to read or a decision to
    // make, and counting them failed would inflate the same counter.
    for (const status of ['completed', 'in_progress', 'pending_approval', 'pending_check', 'cancelled']) {
      expect(isFailedOperationStatus({ action: 'execute', run_id: 1, status })).toBe(false);
    }
  });

  it('ignores non-objects and results without a status', () => {
    expect(isFailedOperationStatus(null)).toBe(false);
    expect(isFailedOperationStatus(undefined)).toBe(false);
    expect(isFailedOperationStatus('timeout')).toBe(false);
    expect(isFailedOperationStatus({ success: false })).toBe(false);
  });
});
