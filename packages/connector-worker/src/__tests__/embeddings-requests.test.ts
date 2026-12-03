/**
 * A backfill run of up to 256 events reaches the single embeddings service as
 * several smaller requests: bounded by text count and by body bytes, each with
 * a timeout sized to its texts. One request of 100 long events used to abort
 * at the flat 30 s timeout, failing the whole run.
 */

import { describe, expect, test } from 'bun:test';
import {
  MAX_BYTES_PER_EMBEDDING_REQUEST,
  MAX_TEXTS_PER_EMBEDDING_REQUEST,
  embeddingRequestPauseMs,
  embeddingRequestTimeoutMs,
  planEmbeddingRequests,
} from '../embeddings-requests.js';
import { MAX_EMBEDDING_TEXT_BYTES } from '../embeddings-text.js';

const SERVICE_MAX_TEXTS = 256;

function sizes(slices: Array<{ start: number; end: number }>) {
  return slices.map(({ start, end }) => end - start);
}

describe('planEmbeddingRequests', () => {
  test('splits a full batch of short texts by count, in order, covering every text', () => {
    const texts = Array.from({ length: SERVICE_MAX_TEXTS }, (_, i) => `memory ${i}`);
    const slices = planEmbeddingRequests(texts);
    expect(sizes(slices)).toEqual([64, 64, 64, 64]);
    expect(slices[0]!.start).toBe(0);
    expect(slices.at(-1)!.end).toBe(texts.length);
    for (let i = 1; i < slices.length; i++) expect(slices[i]!.start).toBe(slices[i - 1]!.end);
  });

  test('splits long texts by bytes before the count bound', () => {
    const long = 'x'.repeat(MAX_EMBEDDING_TEXT_BYTES);
    const slices = planEmbeddingRequests(Array.from({ length: 40 }, () => long));
    for (const { start, end } of slices) {
      expect((end - start) * MAX_EMBEDDING_TEXT_BYTES).toBeLessThanOrEqual(MAX_BYTES_PER_EMBEDDING_REQUEST);
    }
    expect(sizes(slices)).toEqual([16, 16, 8]);
  });

  test('keeps every request body, escaping and envelope included, within the byte budget', () => {
    const bodyBytes = (texts: string[], { start, end }: { start: number; end: number }) =>
      Buffer.byteLength(JSON.stringify({ texts: texts.slice(start, end) }), 'utf8');

    const quoted = Array.from({ length: 16 }, () => '"'.repeat(MAX_EMBEDDING_TEXT_BYTES));
    const quotedSlices = planEmbeddingRequests(quoted);
    for (const slice of quotedSlices) expect(bodyBytes(quoted, slice)).toBeLessThanOrEqual(MAX_BYTES_PER_EMBEDDING_REQUEST);
    expect(sizes(quotedSlices)).toEqual([8, 8]);

    // 64 texts whose JSON strings alone sum to exactly the budget.
    const exact = Array.from({ length: 64 }, () => 'x'.repeat(8190));
    const exactSlices = planEmbeddingRequests(exact);
    for (const slice of exactSlices) expect(bodyBytes(exact, slice)).toBeLessThanOrEqual(MAX_BYTES_PER_EMBEDDING_REQUEST);
    expect(exactSlices.length).toBe(2);
  });

  test('sends a single text over the byte budget on its own instead of dropping or looping', () => {
    const slices = planEmbeddingRequests(['a', 'x'.repeat(MAX_BYTES_PER_EMBEDDING_REQUEST + 1), 'b']);
    expect(slices).toEqual([
      { start: 0, end: 1 },
      { start: 1, end: 2 },
      { start: 2, end: 3 },
    ]);
  });

  test('stays within what the service accepts per request', () => {
    expect(MAX_TEXTS_PER_EMBEDDING_REQUEST).toBeLessThanOrEqual(SERVICE_MAX_TEXTS);
    expect(planEmbeddingRequests([])).toEqual([]);
  });
});

describe('embedding request timing', () => {
  test('sizes the timeout to the request: the configured base per 32 texts', () => {
    expect(embeddingRequestTimeoutMs(1, 30_000)).toBe(30_000);
    expect(embeddingRequestTimeoutMs(32, 30_000)).toBe(30_000);
    expect(embeddingRequestTimeoutMs(33, 30_000)).toBe(60_000);
    expect(embeddingRequestTimeoutMs(MAX_TEXTS_PER_EMBEDDING_REQUEST, 30_000)).toBe(60_000);
  });

  test('pauses after a request that used more than half its timeout, for as long as it took', () => {
    expect(embeddingRequestPauseMs(10_000, 60_000)).toBe(0);
    expect(embeddingRequestPauseMs(30_000, 60_000)).toBe(0);
    expect(embeddingRequestPauseMs(45_000, 60_000)).toBe(45_000);
  });
});
