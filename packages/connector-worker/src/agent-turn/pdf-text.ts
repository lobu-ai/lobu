/**
 * Gives the agent the text of the PDFs attached to a turn.
 *
 * The agent's file tools read text only, so a PDF in `input/` is a file the
 * model can see and not open. The worker extracts the text before the turn
 * starts and the guest seeds it beside the file.
 */

import { AGENT_TURN_PDF_TEXT_BYTES } from '@lobu/core/contracts/worker/protocol';
import { log } from '../daemon/log.js';
import { PDF_READ_TIMEOUT_MS, readPdfText, UnreadablePdfError } from './pdf-reader.js';
import type { AgentTurnFile } from './types.js';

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
  // One budget for all of the turn's PDFs together.
  const deadline = Date.now() + PDF_READ_TIMEOUT_MS;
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
  if (Date.now() >= deadline) {
    return { textNote: "its text was not extracted, because this message's other PDFs took too long to read" };
  }
  try {
    const output = await readPdfText(data, { maxBytes, deadline, signal });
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
    log.warn('[agent-turn] could not read a PDF attachment:', error instanceof UnreadablePdfError ? error.underlying : error);
    if (error instanceof UnreadablePdfError && error.reason === 'too_complex') {
      return { textNote: 'its text could not be extracted, because the PDF is too complex' };
    }
    return { textNote: 'its text could not be extracted; the PDF may be damaged or password-protected' };
  }
}
