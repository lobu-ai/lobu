/**
 * Pure text-budget helpers for embedding generation.
 *
 * Kept in its own module (separate from `embeddings.ts`) so it can be unit
 * tested in isolation — `embeddings.ts` is module-mocked by the executor tests,
 * and bun's `mock.module` is process-global, so this logic would otherwise be
 * unreachable in those test runs.
 */

/**
 * The embeddings service rejects any single text larger than 32 KiB
 * (`MAX_TEXT_BYTES` in @lobu/embeddings's `server.ts`) with HTTP 400. A batch
 * containing even one oversized text fails wholesale, and because the executor
 * swallowed that error and still marked the run completed, the offending batch
 * never got embedded and re-failed forever (re-queued oldest-first). Long
 * reddit/forum post bodies routinely exceed this.
 *
 * The embedding model has a fixed max sequence length (~512 tokens), so content
 * past the first few KB contributes nothing to the vector anyway — the local
 * backend silently truncates. Clamping to this budget is therefore lossless for
 * the vector while keeping the service path from tripping the size guard. Kept
 * a hair under 32 KiB to leave headroom for the server-side `.trim()`.
 */
export const MAX_EMBEDDING_TEXT_BYTES = 32 * 1024 - 256;

// Keep passages short enough for the default encoder. Retain the existing
// representative vector and add at most two passage vectors per source. The
// ANN search over-fetches three vectors per event before deduplicating by ID.
const EMBEDDING_PASSAGE_CHARS = 1200;
const EMBEDDING_PASSAGE_OVERLAP = 240;

/**
 * True when `content` needs passage vectors beyond the representative one.
 * Every writer that can embed an event inline with a single vector must skip
 * these sources and leave them to the outbox's multi-vector lane: a chunk-0
 * vector alone marks the event ready, so nothing would re-queue it.
 */
export function needsPassageEmbeddings(content: string | null | undefined): boolean {
  return typeof content === 'string' && content.trim().length > EMBEDDING_PASSAGE_CHARS;
}

export function eventEmbeddingTexts(title: string | null | undefined, content: string): string[] {
  const representative = [title, content].filter(Boolean).join(' ').trim();
  if (!representative) return [];

  if (!needsPassageEmbeddings(content)) return [representative];
  const body = content.trim();

  const lastStart = body.length - EMBEDDING_PASSAGE_CHARS;
  const nextStart = EMBEDDING_PASSAGE_CHARS - EMBEDDING_PASSAGE_OVERLAP;
  const starts = lastStart <= nextStart ? [lastStart] : [nextStart, lastStart];
  const label = title?.trim().slice(0, 160).replace(/[\uD800-\uDBFF]$/, '');
  return [
    representative,
    ...starts.map((start) => {
      // Overlap keeps nearby conditions with their text. Avoid sending half
      // a surrogate pair at a boundary. The source stored on the event is exact.
      const passage = body.slice(start, start + EMBEDDING_PASSAGE_CHARS)
        .replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '').trim();
      return passage ? [label, passage].filter(Boolean).join(' ') : '';
    }).filter(Boolean),
  ];
}

/**
 * Truncate `text` so its UTF-8 byte length is at most `maxBytes`, without
 * splitting a multi-byte code point. Returns the original string when it
 * already fits.
 */
export function truncateToBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const buf = Buffer.from(text, 'utf8').subarray(0, maxBytes);
  // toString('utf8') replaces a trailing partial code point with U+FFFD;
  // strip it so we never emit a replacement char.
  return buf.toString('utf8').replace(/�+$/, '');
}
