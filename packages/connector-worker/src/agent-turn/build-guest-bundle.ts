/**
 * Build step: write the agent guest bundle next to the compiled `bundle.js`,
 * and the PDF text extractor next to `pdf-text-bundle.js`.
 *
 * Runs after `tsc` (see the package `build` script) so the bundle is produced
 * from the compiled entry and lands in `dist/`, which is what the package
 * ships. `bundle.ts` prefers this file when it exists; see the note there for
 * why the published package must carry it.
 */
import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildAgentGuest } from './bundle.js';
import { buildPdfTextGuest } from './pdf-text-bundle.js';

const here = dirname(fileURLToPath(import.meta.url));
for (const [name, code] of [
  ['guest.bundle.js', await buildAgentGuest()],
  ['pdf-text.bundle.js', await buildPdfTextGuest()],
] as const) {
  const target = join(here, name);
  await writeFile(target, code, 'utf8');
  console.log(`[agent-turn] wrote ${target} (${code.length} chars)`);
}
