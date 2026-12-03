/**
 * Request planning for the embeddings service.
 *
 * Kept free of the provider stack (like `embeddings-text.ts`) so the executor
 * can import it statically and its tests are immune to the process-global
 * `mock.module('../embeddings.js')` in the sibling executor tests.
 */

/**
 * Texts per service request. The service accepts up to 256
 * (`MAX_TEXTS_PER_REQUEST` in @lobu/embeddings's `server.ts`), but a smaller
 * request gets a timeout sized to its own work, loses less when it fails, and
 * gives the pacing below a latency sample per slice of a large batch.
 */
export const MAX_TEXTS_PER_EMBEDDING_REQUEST = 64;

/**
 * Request body budget, measured as JSON-encoded text: at most 16 plain texts
 * at the per-text cap (`MAX_EMBEDDING_TEXT_BYTES`), fewer when escaping
 * (quotes, control characters, backslashes) inflates them.
 */
export const MAX_BYTES_PER_EMBEDDING_REQUEST = 512 * 1024;

/**
 * `EMBEDDINGS_TIMEOUT_MS` is the budget for this many texts (the worker's
 * default local batch). A larger request gets proportionally more, so a
 * 64-text request of long events is not cut off at the single-batch timeout.
 */
const TEXTS_PER_TIMEOUT_BUDGET = 32;

/** `{"texts":[]}`: the request body around the texts. */
const REQUEST_ENVELOPE_BYTES = Buffer.byteLength(JSON.stringify({ texts: [] }), 'utf8');

/** Consecutive `[start, end)` slices of `texts`, each within the count and request-body byte budgets. */
export function planEmbeddingRequests(
  texts: readonly string[],
  maxTexts = MAX_TEXTS_PER_EMBEDDING_REQUEST,
  maxBytes = MAX_BYTES_PER_EMBEDDING_REQUEST
): Array<{ start: number; end: number }> {
  const slices: Array<{ start: number; end: number }> = [];
  let start = 0;
  let bytes = REQUEST_ENVELOPE_BYTES;
  for (let i = 0; i < texts.length; i++) {
    // The text as JSON plus its separating comma.
    const size = Buffer.byteLength(JSON.stringify(texts[i]!), 'utf8') + 1;
    // A slice always takes at least one text, so a single text over the byte
    // budget still goes out (alone) instead of looping forever.
    if (i > start && (i - start >= maxTexts || bytes + size > maxBytes)) {
      slices.push({ start, end: i });
      start = i;
      bytes = REQUEST_ENVELOPE_BYTES;
    }
    bytes += size;
  }
  if (start < texts.length) slices.push({ start, end: texts.length });
  return slices;
}

/** Timeout for one request of `textCount` texts, given the configured base. */
export function embeddingRequestTimeoutMs(textCount: number, baseTimeoutMs: number): number {
  return baseTimeoutMs * Math.max(1, Math.ceil(textCount / TEXTS_PER_TIMEOUT_BUDGET));
}

/**
 * Pause after a request of a batch. A request that used more than half its
 * timeout means the service is congested (other batches, live queries, a
 * constrained CPU): wait as long as it took, so backfill at most halves its
 * share of the service until latency recovers.
 */
export function embeddingRequestPauseMs(elapsedMs: number, timeoutMs: number): number {
  return elapsedMs > timeoutMs / 2 ? elapsedMs : 0;
}

/**
 * A batch whose later request failed after earlier ones succeeded.
 * `embeddings` holds the vectors for the first `embeddings.length` texts, in
 * order, so the caller can keep them and report the failure for the rest.
 */
export class PartialEmbeddingError extends Error {
  constructor(
    message: string,
    readonly embeddings: number[][],
    readonly model: string
  ) {
    super(message);
    this.name = 'PartialEmbeddingError';
  }
}
