import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";

// Only the browser-safe entry points ship. Generate static imports in memory,
// so an installed extension can never fetch code or resolve an input as a path.
export async function buildBrowserDrafts(
  entry: string,
  format: "iife" | "cjs",
  source = resolve(import.meta.dir, "../src")
) {
  const suffix = "-draft-program.ts";
  const files = readdirSync(source).filter(name => name.endsWith(suffix)).sort();
  if (!files.length) throw new Error("No browser draft programs found");
  const imports = files.map((name, i) =>
    `import { draftPrograms as p${i} } from ${JSON.stringify("./" + name)};`
  );
  const entries = files.map((name, i) =>
    `[${JSON.stringify(name.slice(0, -suffix.length))}, new Map(Object.entries(p${i}))]`
  );
  const result = await Bun.build({
    entrypoints: [resolve(entry)],
    target: "browser",
    format,
    minify: true,
    files: {
      [join(source, "browser-draft-catalog.js")]:
        `${imports.join("\n")}\nexport const catalog = new Map([${entries.join(",")}]);`,
    },
  });
  return result.outputs[0]!.text();
}

if (import.meta.main) {
  const [, , entry, destination] = Bun.argv;
  if (!entry || !destination) throw new Error("Expected an entry point and output path");
  await Bun.write(destination, await buildBrowserDrafts(entry, "iife"));
}
