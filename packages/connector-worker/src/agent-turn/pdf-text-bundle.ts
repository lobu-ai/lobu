/**
 * Builds the PDF text extractor's guest bundle, the same way `bundle.ts` builds
 * the agent guest. It is a bundle of its own so a turn without a PDF never
 * compiles a PDF parser.
 */

import { build, type Plugin } from 'esbuild';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ISOLATE_LANE_BUILD_OPTIONS } from '../compile/index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const CMAPS = 'lobu:pdf-cmaps';

/** Written at build time and shipped; absent in a source checkout. */
const PREBUILT_PDF_TEXT_BUNDLE = join(HERE, 'pdf-text.bundle.js');

/** Adobe's predefined character maps, inlined with their license notice. */
function pdfCMaps(): Plugin {
  return {
    name: 'pdf-cmaps',
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^lobu:pdf-cmaps$/ }, () => ({ path: CMAPS, namespace: CMAPS }));
      pluginBuild.onLoad({ filter: /.*/, namespace: CMAPS }, () => {
        const dir = join(dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json')), 'cmaps');
        const maps = readdirSync(dir)
          .filter((name) => name.endsWith('.bcmap'))
          .sort()
          .map((name) => [name, readFileSync(join(dir, name), 'base64')]);
        const license = readFileSync(join(dir, 'LICENSE'), 'utf8').replaceAll('*/', '* /');
        return {
          contents: `/*! @license\n${license}\n*/\nexport default ${JSON.stringify(Object.fromEntries(maps))};`,
          loader: 'js',
        };
      });
    },
  };
}

export async function buildPdfTextGuest(): Promise<string> {
  const compiled = join(HERE, 'pdf-text-guest.js');
  const result = await build({
    ...ISOLATE_LANE_BUILD_OPTIONS,
    entryPoints: [existsSync(compiled) ? compiled : join(HERE, 'pdf-text-guest.ts')],
    bundle: true,
    write: false,
    sourcemap: false,
    logLevel: 'silent',
    plugins: [pdfCMaps()],
  });
  const code = result.outputFiles?.[0]?.text;
  if (!code) throw new Error('the PDF text bundle built to nothing');
  return code;
}

let cached: Promise<string> | null = null;

export function pdfTextGuestBundle(): Promise<string> {
  cached ??= (existsSync(PREBUILT_PDF_TEXT_BUNDLE) ? readFile(PREBUILT_PDF_TEXT_BUNDLE, 'utf8') : buildPdfTextGuest()).catch(
    (error) => {
      // A failed build must not poison every later turn with the same rejection.
      cached = null;
      throw error;
    }
  );
  return cached;
}
