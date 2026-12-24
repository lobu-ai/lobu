/**
 * `completeActionOnce` carries an already-decided terminal outcome to the
 * gateway. Losing it costs a real run: the gateway then has no report and the
 * stale-run reaper mislabels a finished action as a timeout. These pin the two
 * properties that make the retry worth having — a hung first attempt is
 * retried inside the remaining budget, and a payload the gateway could not
 * parse is not re-sent.
 */

import { afterAll, describe, expect, it, mock } from 'bun:test';
import { WorkerDecodeError, WorkerHttpError } from '../daemon/client.js';
import type { ExecutorClient, PollResponse } from '../daemon/client.js';
import { executeRun } from '../daemon/executor.js';
import {
  completeActionOnce,
  completeAgentTurnOnce,
  completeAuthOnce,
  completeEmbeddingsOnce,
  completeSyncOnce,
} from '../daemon/terminal-delivery.js';
import { reportTerminalFailure } from '../daemon/terminal-failure.js';
import * as runtimeModule from '../executor/runtime.js';

type CompletePayload = Parameters<ExecutorClient['completeAction']>[0];

// The production budget compressed: six attempts in 1.2s, 1ms initial backoff.
const FAST = { deadlineMs: 1_200, backoffMs: 1 };

const PAYLOAD = {
  run_id: 1,
  worker_id: 'wk-terminal-delivery',
  status: 'completed',
} as unknown as CompletePayload;

function clientWith(
  completeAction: (payload: CompletePayload) => Promise<void>
): ExecutorClient {
  return { completeAction } as unknown as ExecutorClient;
}

describe('completeActionOnce', () => {
  it('retries a hung attempt instead of spending the whole deadline on it', async () => {
    const calls: number[] = [];
    const started = Date.now();
    const client = clientWith(async () => {
      calls.push(Date.now() - started);
      // The first attempt never settles — exactly the dropped-connection case
      // the deadline exists for. The second answers immediately.
      if (calls.length === 1) return new Promise<void>(() => {});
    });

    await completeActionOnce(client, PAYLOAD, FAST);

    expect(calls.length).toBe(2);
    // The retry starts after the first attempt's sixth of the budget, not
    // after the whole of it: the split is what makes a second attempt possible.
    expect(calls[1]).toBeGreaterThanOrEqual(200);
    expect(calls[1]).toBeLessThan(1_000);
  });

  it('re-sends a payload the gateway rejected transiently', async () => {
    let attempts = 0;
    const client = clientWith(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('socket hang up');
    });

    await completeActionOnce(client, PAYLOAD, FAST);

    expect(attempts).toBe(2);
  });

  it('does NOT re-send a payload the gateway could not decode', async () => {
    let attempts = 0;
    const client = clientWith(async () => {
      attempts += 1;
      throw new WorkerDecodeError('unparseable completion payload');
    });

    await expect(completeActionOnce(client, PAYLOAD, FAST)).rejects.toThrow(WorkerDecodeError);
    expect(attempts).toBe(1);
  });

  it('surfaces the last transport error when every attempt fails', async () => {
    let attempts = 0;
    const client = clientWith(async () => {
      attempts += 1;
      throw new Error(`ECONNRESET ${attempts}`);
    });

    await expect(completeActionOnce(client, PAYLOAD, FAST)).rejects.toThrow('ECONNRESET 6');
    expect(attempts).toBe(6);
  });
});

/** Every terminal route shares one script: each call takes the next answer, then all succeed. */
function scriptedClient(answers: Error[]) {
  const sent: Array<{ route: string; payload: unknown }> = [];
  const route = (name: string) => async (...args: unknown[]) => {
    sent.push({ route: name, payload: args.at(-1) });
    const answer = answers.shift();
    if (answer) throw answer;
    return { status: 'failed' };
  };
  const routes = [
    'complete',
    'completeAction',
    'completeAuth',
    'completeEmbeddings',
    'completeAutomation',
    'completeAgentTurn',
  ];
  const client = {
    id: 'wk-terminal-delivery',
    heartbeat: async () => ({}),
    ...Object.fromEntries(routes.map((name) => [name, route(name)])),
  } as unknown as ExecutorClient;
  return { client, sent };
}

const badGateway = () => new WorkerHttpError(502, '/complete', 'Bad Gateway');
const notInProgress = () => new WorkerHttpError(409, '/complete', 'Run is not in progress');

describe('a run closed before its report was re-sent', () => {
  const lanes = {
    sync: completeSyncOnce,
    action: completeActionOnce,
    auth: completeAuthOnce,
    embeddings: completeEmbeddingsOnce,
  };

  it.each(Object.entries(lanes))('%s: settles when the earlier attempt may have landed', async (_lane, deliver) => {
    const { client, sent } = scriptedClient([badGateway(), notInProgress()]);
    await deliver(client, PAYLOAD as never, FAST);
    expect(sent).toHaveLength(2);
  });

  it.each(Object.entries(lanes))('%s: surfaces a 409 to the first attempt', async (_lane, deliver) => {
    const { client, sent } = scriptedClient([notInProgress()]);
    await expect(deliver(client, PAYLOAD as never, FAST)).rejects.toThrow('409');
    expect(sent).toHaveLength(1);
  });

  it('agent turn: surfaces a divergent completion even after a lost attempt', async () => {
    const { client, sent } = scriptedClient([badGateway(), notInProgress()]);
    await expect(completeAgentTurnOnce(client, PAYLOAD as never)).rejects.toThrow('409');
    expect(sent).toHaveLength(2);
  });
});

describe('reportTerminalFailure', () => {
  it.each([
    ['sync', 'complete'],
    ['embed_backfill', 'complete'],
    ['action', 'completeAction'],
    ['auth', 'completeAuth'],
    ['automation', 'completeAutomation'],
    ['agent_turn', 'completeAgentTurn'],
  ])('%s: re-sends the same failure after a 502', async (runType, route) => {
    const { client, sent } = scriptedClient([badGateway()]);
    await reportTerminalFailure(client, { run_id: 1, run_type: runType } as PollResponse, 'no backend');
    expect(sent.map((call) => call.route)).toEqual([route, route]);
    expect(sent[1]).toEqual(sent[0]);
  });
});

describe('sign-in run', () => {
  // Module mocks are process-wide: another file's runtime may still be installed.
  const runtime = { ...runtimeModule };
  afterAll(() => {
    mock.module('../executor/runtime.js', () => runtime);
  });

  it('never replaces an undelivered success with a failure', async () => {
    const { client, sent } = scriptedClient([new WorkerHttpError(413, '/complete-auth', 'Too Large')]);
    const executor = {
      execute: async () => ({ mode: 'authenticate', auth: { credentials: { session: 'synthetic' } } }),
    };
    mock.module('../executor/runtime.js', () => ({
      ...runtime,
      executeCompiledConnector: executor.execute,
    }));

    const result = await executeRun(
      client,
      { run_id: 1, run_type: 'auth', connector_key: 'synthetic', compiled_code: 'unused' } as PollResponse,
      {},
      { executor: executor as never }
    );

    expect(result.error).toContain('413');
    expect(sent.map((call) => (call.payload as { status: string }).status)).toEqual(['success']);
  });
});
