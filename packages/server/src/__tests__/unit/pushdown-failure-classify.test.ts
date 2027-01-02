/**
 * Far-end of the connector-side taxonomy pipe (lobu#2051 Item 2): when a connector
 * connector run fails, query_sql and manage_feeds re-throw with a code derived from
 * the structured `httpStatus` the executor propagates (from the SDK's
 * HttpStatusError) — not from keyword-matching the redacted message. This pins
 * that classification.
 */

import { describe, expect, it } from 'bun:test';
import { describeError, isRetryable, ToolError, BrowserInterruptionError } from '@lobu/core';
import { classifyPushdownFailure, isCompletePushdownResult, pushdownFailureError } from '../../lib/connector-pushdown';
import { ToolUserError } from '../../utils/errors';

// Mirror of ConnectorExecutionError's surface: a message plus the propagated httpStatus.
class ConnectorExecutionErrorLike extends Error {
  httpStatus?: number;
  constructor(message: string, httpStatus?: number) {
    super(message);
    this.name = 'ConnectorExecutionError';
    this.httpStatus = httpStatus;
  }
}

describe('classifyPushdownFailure', () => {
  it('classifies a propagated 429 as RATE_LIMITED (retryable)', () => {
    const code = classifyPushdownFailure(new ConnectorExecutionErrorLike('redacted', 429));
    expect(code).toBe('RATE_LIMITED');
    expect(isRetryable(code)).toBe(true);
  });

  it('classifies a propagated 503 as UPSTREAM_5XX (retryable)', () => {
    const code = classifyPushdownFailure(new ConnectorExecutionErrorLike('redacted', 503));
    expect(code).toBe('UPSTREAM_5XX');
    expect(isRetryable(code)).toBe(true);
  });

  it('classifies a propagated 404 as NOT_FOUND (not retryable)', () => {
    const code = classifyPushdownFailure(new ConnectorExecutionErrorLike('redacted', 404));
    expect(code).toBe('NOT_FOUND');
    expect(isRetryable(code)).toBe(false);
  });

  it('prefers the structured status over a misleading message', () => {
    // Message contains "timeout" (would keyword-match) but the real status is 429.
    const code = classifyPushdownFailure(
      new ConnectorExecutionErrorLike('connection timeout while fetching', 429)
    );
    expect(code).toBe('RATE_LIMITED');
  });

  it('falls back to UPSTREAM_5XX for an opaque failure with no status', () => {
    // A broken feed/connector with no HTTP status and an unclassifiable message:
    // default to a retryable server-side error rather than INTERNAL.
    const code = classifyPushdownFailure(new ConnectorExecutionErrorLike('feed exploded', undefined));
    expect(code).toBe('UPSTREAM_5XX');
  });

  it('still keyword-classifies a transient message when no status is present', () => {
    const code = classifyPushdownFailure(new ConnectorExecutionErrorLike('ECONNRESET', undefined));
    expect(code).toBe('NETWORK');
    expect(isRetryable(code)).toBe(true);
  });

  it('classifies a structured execution deadline as UPSTREAM_TIMEOUT', () => {
    const error = Object.assign(new Error('redacted'), { exitReason: 'timeout' });
    const code = classifyPushdownFailure(error);
    expect(code).toBe('UPSTREAM_TIMEOUT');
    expect(isRetryable(code)).toBe(true);
  });

  it('preserves a gateway-owned structured code regardless of message text', () => {
    const code = classifyPushdownFailure(
      new ToolError('NOT_FOUND', 'upstream body claimed an internal timeout'),
    );
    expect(code).toBe('NOT_FOUND');
    expect(isRetryable(code)).toBe(false);
  });

  it('keeps the host code a connector execution error carries out of the isolate', () => {
    const carried = Object.assign(new ConnectorExecutionErrorLike('redacted'), { exitReason: 'error_message', code: 'UPSTREAM_UNAVAILABLE' });
    expect(classifyPushdownFailure(carried)).toBe('UPSTREAM_UNAVAILABLE');
    // Only a catalog code counts; anything else falls back to the structure.
    const withheld = Object.assign(new ConnectorExecutionErrorLike('redacted', 429), { code: 'withheld' });
    expect(classifyPushdownFailure(withheld)).toBe('RATE_LIMITED');
  });

  it('keeps a typed browser interruption non-retryable even when its prose says timeout', () => {
    const code = classifyPushdownFailure(new BrowserInterruptionError('challenge_required', 'timeout is not challenge evidence'));
    expect(code).toBe('BROWSER_INTERRUPTED');
    expect(isRetryable(code)).toBe(false);
  });
});

describe('pushdownFailureError', () => {
  const expired = async () => {
    const deadline = AbortSignal.timeout(1);
    await new Promise((resolve) => deadline.addEventListener('abort', resolve, { once: true }));
    return AbortSignal.any([new AbortController().signal, deadline]);
  };

  it('hands back the abort reason of a caller that left, not a failed source', () => {
    // The node adapter's reason when the client socket closes.
    const caller = new AbortController();
    caller.abort('Client connection prematurely closed.');
    const failure = pushdownFailureError(new Error('aborted'), 'synthetic-source', 'query', caller.signal);
    expect(failure).toBe('Client connection prematurely closed.');
  });

  it('still reports a deadline composed onto the signal as the source failing', async () => {
    const failure = pushdownFailureError(
      Object.assign(new Error('redacted'), { exitReason: 'timeout' }), 'synthetic-source', 'query', await expired(),
    );
    expect(failure).toBeInstanceOf(ToolUserError);
    expect(failure).toMatchObject({ code: 'UPSTREAM_TIMEOUT' });
  });

  it('reports a source failure while its caller is still waiting', () => {
    const failure = pushdownFailureError(new Error('feed exploded'), 'synthetic-source', 'query', new AbortController().signal);
    expect(failure).toMatchObject({ code: 'UPSTREAM_5XX', httpStatus: 500 });
  });
});

describe('failed source queries as tracked issues', () => {
  const grouping = (fields: object, message = 'm', slug = 'synthetic-source') =>
    describeError(pushdownFailureError(Object.assign(new Error(message), fields), slug, 'query'), { scope: 's' }).grouping;

  it('groups by the most specific code the source gave, not by message or connection', () => {
    const tooManyBytes = grouping({ httpStatus: 400, sourceCode: '307' });
    expect(tooManyBytes).toBe('v1|ToolUserError|VALIDATION|key:source-query>no-connector>source:307');
    expect(grouping({ httpStatus: 400, sourceCode: '307' }, 'other text', 'other-source')).toBe(tooManyBytes);
    const others = [
      grouping({ httpStatus: 400, sourceCode: '184' }),
      grouping({ httpStatus: 400, pgCode: '42703' }),
      grouping({ httpStatus: 400 }),
      grouping({}),
    ];
    expect(new Set([tooManyBytes, ...others]).size).toBe(5);
  });

  it('keeps the source code out of what the caller is told', () => {
    const failure = pushdownFailureError(
      Object.assign(new Error('read limit'), { httpStatus: 400, sourceCode: '307' }), 'synthetic-source', 'query',
    ) as ToolUserError;
    expect(failure.message).not.toContain('307');
    expect(failure.details).toBeUndefined();
  });
});

describe('isCompletePushdownResult', () => {
  const page = (n: number, total?: number) => ({
    rows: Array.from({ length: n }, (_, i) => ({ i })),
    columns: [],
    ...(total === undefined ? {} : { total }),
  });

  it('accepts a page only when the reported total fits it', () => {
    expect(isCompletePushdownResult(page(3, 3))).toBe(true);
    expect(isCompletePushdownResult(page(0, 0))).toBe(true);
    expect(isCompletePushdownResult(page(500, 501))).toBe(false);
  });

  it('cannot prove a nonempty page complete without a total', () => {
    // A connector capping its page below the requested limit would otherwise
    // pass a prefix off as the whole result.
    expect(isCompletePushdownResult(page(1000))).toBe(false);
    expect(isCompletePushdownResult(page(0))).toBe(true);
  });
});
