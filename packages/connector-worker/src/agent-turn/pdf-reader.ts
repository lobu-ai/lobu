/**
 * Reads the text of one PDF in an isolate of its own, for an agent turn's
 * attachments and for a connector's `ctx.extractPdfText`.
 */

import { AGENT_TURN_BRIDGE_BYTES } from '@lobu/core/contracts/worker/protocol';
import { IsolateHost, IsolateHostError } from '../isolate/bridge.js';
import { loadIsolatedVm } from '../isolate/load.js';
import type { PdfTextOutput } from './pdf-text-guest.js';
import { pdfTextGuestBundle } from './pdf-text-bundle.js';

/** A 310-page manual takes about a second. */
export const PDF_READ_TIMEOUT_MS = 20_000;
/** Same heap as an agent turn. */
const PDF_READ_MEMORY_MB = 256;

/**
 * The PDF itself is why there is no text; any other failure is the reader's own.
 *
 * A connector stores the message, and a message that differs between two reads
 * of one file would store the file again. The underlying error names the
 * milliseconds that were left, so it is not a `cause`, which the isolate
 * bridge would append.
 */
export class UnreadablePdfError extends Error {
  constructor(readonly reason: 'too_complex' | 'refused', readonly underlying: unknown) {
    super(
      reason === 'too_complex'
        ? 'the PDF is too complex to read'
        : 'the PDF is damaged or password-protected'
    );
    this.name = 'UnreadablePdfError';
  }
}

export async function readPdfText(
  base64: string,
  options: { maxBytes: number; deadline: number; signal: AbortSignal }
): Promise<PdfTextOutput> {
  const { maxBytes, deadline, signal } = options;
  const ivm = await loadIsolatedVm();
  if (!ivm) throw new Error('isolated-vm is not available');
  const code = await pdfTextGuestBundle();
  const host = await IsolateHost.create({
    ivm,
    memoryMb: PDF_READ_MEMORY_MB,
    messageBytes: AGENT_TURN_BRIDGE_BYTES,
    env: {},
    sync: { takePdf: () => base64 },
    async: {},
  });
  const stop = () => host.dispose();
  signal.addEventListener('abort', stop, { once: true });
  try {
    // The caller may have been cancelled during the setup above.
    signal.throwIfAborted();
    return (await host.run(
      `var module = { exports: {} }, exports = module.exports;\n${code}\n;module.exports.extractPdfText(__lobuHost.sync('takePdf'), ${maxBytes});`,
      { timeoutMs: Math.max(1, deadline - Date.now()), filename: 'pdf-text.js' }
    )) as PdfTextOutput;
  } catch (error) {
    signal.throwIfAborted();
    // The host ended the run (time or memory); any other error is pdf.js refusing the file.
    throw new UnreadablePdfError(error instanceof IsolateHostError ? 'too_complex' : 'refused', error);
  } finally {
    signal.removeEventListener('abort', stop);
    host.dispose();
  }
}
