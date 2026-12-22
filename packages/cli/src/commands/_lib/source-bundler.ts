import { dirname, relative, resolve } from "node:path";
import { type BuildFailure, build, type Plugin } from "esbuild";
import {
  createSourceCapture,
  ISOLATE_LANE_BUILD_OPTIONS,
  SDK_SPECIFIER_RE,
} from "../../internal/connector-compiler.js";

const resolvingLocally = Symbol("resolving-locally");

/**
 * Imports the server's own compiler resolves when it receives the source: the
 * SDK, `npm:` specifiers, and any package this project has not installed.
 */
const serverProvidedImports: Plugin = {
  name: "server-provided-imports",
  setup(b) {
    for (const filter of [SDK_SPECIFIER_RE, /^npm:/])
      b.onResolve({ filter }, ({ path }) => ({ path, external: true }));
    b.onResolve({ filter: /^[^./]/ }, async (args) => {
      if (args.pluginData?.[resolvingLocally]) return undefined;
      const { path, importer, resolveDir, kind, namespace } = args;
      const found = await b.resolve(path, {
        importer,
        resolveDir,
        kind,
        namespace,
        pluginData: { ...args.pluginData, [resolvingLocally]: true },
      });
      return found.errors.length > 0 ? { path, external: true } : undefined;
    });
  },
};

function describeBuildFailure(error: unknown): string {
  const first = (error as Partial<BuildFailure>).errors?.[0];
  if (!first) return error instanceof Error ? error.message : String(error);
  // A containment error is located in the plugin that raised it, with the
  // author's import in a note. Name only a file inside the project.
  const at = [first, ...first.notes]
    .map(({ location }) => location)
    .find((location) => location && !location.file.startsWith("../"));
  return at ? `${first.text} (${at.file}:${at.line})` : first.text;
}

/**
 * Merge the project files and installed packages a source file imports into one
 * module, because the server stores and compiles a single file. Returns `null`
 * when there is nothing to merge, so the author's own text ships unchanged,
 * comments and types included.
 *
 * Containment is `createSourceCapture`'s, shared with views and connectors: an
 * import may not leave `projectRoot` except through an installed package.
 */
export async function mergeSourceImports(
  entry: string,
  projectRoot: string
): Promise<string | null> {
  const root = resolve(projectRoot);
  try {
    const result = await build({
      entryPoints: [`./${relative(root, resolve(entry))}`],
      // Module comments name paths relative to this directory.
      absWorkingDir: root,
      bundle: true,
      write: false,
      metafile: true,
      platform: "node",
      target: ISOLATE_LANE_BUILD_OPTIONS.target,
      conditions: [...ISOLATE_LANE_BUILD_OPTIONS.conditions],
      external: [...ISOLATE_LANE_BUILD_OPTIONS.external],
      format: "esm",
      charset: "utf8",
      logLevel: "silent",
      plugins: [
        createSourceCapture(resolve(entry), root).plugin,
        serverProvidedImports,
      ],
    });
    if (Object.keys(result.metafile.inputs).length <= 1) return null;
    const merged = result.outputFiles[0]?.text ?? "";
    assertBundlePortable(merged, entry);
    return merged;
  } catch (error) {
    throw new Error(describeBuildFailure(error), { cause: error });
  }
}

/**
 * Generated bundles must be portable: no developer home, checkout, or worktree
 * directory may leak into the shipped bytes (or the stored view breaks on any
 * other machine and leaks machine state). esbuild emits relative names by
 * default; this is the backstop that fails the apply when it does not.
 */
export function assertBundlePortable(
  compiledCode: string,
  entry: string
): void {
  // Decode percent escapes individually: a JavaScript bundle can also contain
  // literal percent signs, so decoding the whole bundle as a URI would throw.
  const decodedCode = compiledCode.replace(/%([0-9a-f]{2})/gi, (_, hex) =>
    String.fromCharCode(Number.parseInt(hex, 16))
  );
  const suspects: string[] = [entry, dirname(entry)];
  const home = process.env.HOME ?? process.env.USERPROFILE;
  if (home) suspects.push(home);
  for (const suspect of suspects) {
    if (
      suspect &&
      (compiledCode.includes(suspect) || decodedCode.includes(suspect))
    ) {
      throw new Error(
        `bundle embeds the local path ${JSON.stringify(suspect)} — bundles must be portable`
      );
    }
  }
  const encoded = decodedCode.match(/file:\/\/[^"'`\s]*/gi) ?? [];
  for (const url of encoded) {
    // Libraries may compare origins against the bare protocol marker. It has
    // no machine path; trailing escapes belong to an embedded string's quote.
    if (/^file:\/\/\\*$/i.test(url)) continue;
    // A URL with a host or path still leaks machine state, including foreign
    // build-machine paths that the checkout checks above cannot recognize.
    throw new Error(
      `bundle embeds a file URL ${JSON.stringify(url)} — bundles must be portable`
    );
  }
}
