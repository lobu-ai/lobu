/**
 * Reads the text out of one PDF.
 *
 * GUEST code: a PDF is a stranger's file and its parser is large, so the
 * parser runs in an isolate of its own with no host capability beyond the
 * bytes it was handed (`pdf-text.ts` is the host half).
 */

import { extractText, getDocumentProxy } from 'unpdf';
import cMaps from 'lobu:pdf-cmaps';

export interface PdfTextOutput {
  pages: number;
  /** Pages whose text is in `text`; fewer than `pages` when `maxBytes` ran out. */
  pagesRead: number;
  /** Empty when no page has a text layer. */
  text: string;
}

/**
 * Chinese, Japanese and Korean PDFs may name one of Adobe's predefined
 * character maps instead of embedding it. Without the map, pdf.js drops the
 * text of that font and still reports success.
 */
class BundledCMaps {
  async fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
    const data = kind === 'cMapUrl' ? cMaps[filename] : undefined;
    if (data === undefined) throw new Error(`${filename} is not bundled`);
    return new Uint8Array(Buffer.from(data, 'base64'));
  }
}

export async function extractPdfText(base64: string, maxBytes: number): Promise<PdfTextOutput> {
  const pdf = await getDocumentProxy(new Uint8Array(Buffer.from(base64, 'base64')), {
    BinaryDataFactory: BundledCMaps,
    cMapPacked: true,
    // pdf.js asks the factory for a map only when a URL is set.
    cMapUrl: 'bundled:/',
    useWorkerFetch: false,
    verbosity: 0,
  });
  let text = '';
  let hasText = false;
  let pagesRead = 0;
  let bytesLeft = maxBytes;
  while (pagesRead < pdf.numPages) {
    const page = pagesRead + 1;
    const { text: pageText } = await extractText(pdf, { pages: [page], mergePages: true });
    const section = `--- Page ${page} of ${pdf.numPages} ---\n${pageText}\n\n`;
    bytesLeft -= Buffer.byteLength(JSON.stringify(section));
    if (bytesLeft < 0) break;
    if (pageText.trim() !== '') hasText = true;
    text += section;
    pagesRead = page;
  }
  return { pages: pdf.numPages, pagesRead, text: hasText ? text : '' };
}
