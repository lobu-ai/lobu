/**
 * Gives the agent the text of the PDFs attached to a turn.
 *
 * The agent's file tools read text only, so a PDF in `input/` is a file the
 * model can see and not open. The worker extracts the text before the turn
 * starts and the guest seeds it beside the file.
 */

import { AGENT_TURN_BRIDGE_BYTES, AGENT_TURN_PDF_TEXT_BYTES } from '@lobu/core/contracts/worker/protocol';
import { IsolateHost, IsolateHostError } from '../isolate/bridge.js';
import { loadIsolatedVm } from '../isolate/load.js';
import { log } from '../daemon/log.js';
import type { PdfTextOutput } from './pdf-text-guest.js';
import { pdfTextGuestBundle } from './pdf-text-bundle.js';
import type { AgentTurnFile } from './types.js';

/** All of a turn's PDFs together; a 310-page manual takes about a second. */
const PDF_TEXT_TIMEOUT_MS = 20_000;
/** Same heap as the turn that follows. The two never run at once. */
const PDF_TEXT_MEMORY_MB = 256;

/** A file declared as a PDF, or one that starts like a PDF under another type. */
function isPdf(file: AgentTurnFile): boolean {
  if (!file.data) return false;
  // `trimStart` also drops a byte-order mark.
  return file.mimeType === 'application/pdf' ||
    Buffer.from(file.data.slice(0, 64), 'base64').toString().trimStart().startsWith('%PDF-');
}

type PdfText = Pick<AgentTurnFile, 'text' | 'textNote'>;

/** Adds `text`, or a `textNote` saying why there is none, to every PDF. */
export async function withPdfText(files: AgentTurnFile[], signal: AbortSignal): Promise<AgentTurnFile[]> {
  const deadline = Date.now() + PDF_TEXT_TIMEOUT_MS;
  let bytesLeft = AGENT_TURN_PDF_TEXT_BYTES;
  const read: AgentTurnFile[] = [];
  for (const file of files) {
    if (!file.data || !isPdf(file) || signal.aborted) {
      read.push(file);
      continue;
    }
    const pdf = await readPdf(file.data, bytesLeft, deadline, signal);
    if (pdf.text) bytesLeft -= Buffer.byteLength(JSON.stringify(pdf.text));
    read.push({ ...file, ...pdf });
  }
  return read;
}

async function readPdf(data: string, maxBytes: number, deadline: number, signal: AbortSignal): Promise<PdfText> {
  let host: IsolateHost | undefined;
  const stop = () => host?.dispose();
  try {
    const ivm = await loadIsolatedVm();
    if (!ivm) throw new Error('isolated-vm is not available');
    const code = await pdfTextGuestBundle();
    host = await IsolateHost.create({
      ivm,
      memoryMb: PDF_TEXT_MEMORY_MB,
      messageBytes: AGENT_TURN_BRIDGE_BYTES,
      env: {},
      sync: { takePdf: () => data },
      async: {},
    });
    signal.addEventListener('abort', stop, { once: true });
    // The turn may have been cancelled during the setup above.
    if (signal.aborted) return {};
    const timeoutMs = deadline - Date.now();
    if (timeoutMs <= 0) {
      return { textNote: "its text was not extracted, because this message's other PDFs took too long to read" };
    }
    const output = (await host.run(
      `var module = { exports: {} }, exports = module.exports;\n${code}\n;module.exports.extractPdfText(__lobuHost.sync('takePdf'), ${maxBytes});`,
      { timeoutMs, filename: 'pdf-text.js' }
    )) as PdfTextOutput;
    if (!output.text && output.pagesRead < output.pages) {
      return { textNote: 'its text was not extracted, because it is over the limit for one message' };
    }
    if (!output.text) return { textNote: 'it has no text layer, so it is probably a scan and its text cannot be read' };
    return {
      text: output.text,
      ...(output.pagesRead < output.pages
        ? { textNote: `only the first ${output.pagesRead} of ${output.pages} pages fit` }
        : {}),
    };
  } catch (error) {
    if (signal.aborted) return {};
    log.warn('[agent-turn] could not read a PDF attachment:', error);
    // The host ended the run (time or memory); any other error is pdf.js refusing the file.
    if (error instanceof IsolateHostError) return { textNote: 'its text could not be extracted, because the PDF is too complex' };
    return { textNote: 'its text could not be extracted; the PDF may be damaged or password-protected' };
  } finally {
    signal.removeEventListener('abort', stop);
    host?.dispose();
  }
}
