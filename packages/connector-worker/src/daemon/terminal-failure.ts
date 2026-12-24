import type { LaneClient, PollResponse } from './client.js';
import {
  completeActionOnce,
  completeAgentTurnOnce,
  completeAuthOnce,
  completeAutomationOnce,
  completeSyncOnce,
} from './terminal-delivery.js';

export async function reportTerminalFailure(
  client: LaneClient,
  job: PollResponse,
  message: string,
  exitReason: 'error_message' | 'crash' = 'crash',
): Promise<void> {
  if (job.run_id == null) return;
  if (job.run_type === 'action') {
    await completeActionOnce(client, {
      run_id: job.run_id,
      worker_id: client.id,
      status: 'failed',
      error_message: message,
    });
    return;
  }
  if (job.run_type === 'auth') {
    await completeAuthOnce(client, {
      run_id: job.run_id,
      worker_id: client.id,
      status: 'failed',
      error_message: message,
    });
    return;
  }
  if (job.run_type === 'agent_turn') {
    // The generic route refuses an agent turn with a 409, so a failure that
    // fell through to it would leave the run parked until the stale sweep.
    await completeAgentTurnOnce(client, {
      run_id: job.run_id,
      worker_id: client.id,
      status: 'failed',
      error: message,
      exit_reason: exitReason,
    });
    return;
  }
  if (job.run_type === 'automation') {
    await completeAutomationOnce(client, job.run_id, {
      worker_id: client.id,
      output: '',
      error: message,
      duration_ms: 0,
      exit_reason: exitReason,
    });
    return;
  }
  await completeSyncOnce(client, {
    run_id: job.run_id,
    worker_id: client.id,
    status: 'failed',
    error_message: message,
    items_collected: 0,
  });
}
