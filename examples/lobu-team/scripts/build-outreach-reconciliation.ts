import { readFile } from "node:fs/promises";
import { build } from "bun";
import { fileURLToPath } from "node:url";
import type { OutreachReconciliationConfig } from "../outreach-reconciliation";

/**
 * The reconciler and one config as a single script for MCP. Run it with
 * query_sdk to see the plan: that tool cannot write, whatever the config says.
 * run_sdk makes the changes when the config sets `apply`.
 *
 *   bun examples/lobu-team/scripts/build-outreach-reconciliation.ts config.json
 */
export async function buildOutreachReconciliation(
  config: OutreachReconciliationConfig
): Promise<string> {
  const result = await build({
    entrypoints: [
      fileURLToPath(new URL("../outreach-reconciliation.ts", import.meta.url)),
    ],
    target: "browser",
    format: "cjs",
    env: "disable",
    sourcemap: "none",
    minify: { whitespace: true, identifiers: false, syntax: false },
  });
  if (!result.success)
    throw new AggregateError(
      result.logs,
      "Outreach reconciliation build failed"
    );
  const code = await result.outputs[0]!.text();
  return `const { reconcileOutreach } = (() => { const module = {exports:{}}; ${code}\nreturn module.exports; })();\nexport default (_ctx, client) => reconcileOutreach(client, ${JSON.stringify(config)});\n`;
}

if (import.meta.main) {
  const path = process.argv[2];
  if (!path) throw new Error("Pass the path of a config JSON file");
  process.stdout.write(
    await buildOutreachReconciliation(JSON.parse(await readFile(path, "utf8")))
  );
}
