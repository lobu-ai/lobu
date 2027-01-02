import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { mergeSourceImports } from "../../../../cli/src/commands/_lib/source-bundler";
import { compileReactionScript } from "../../automations/reaction-executor";

const project = fileURLToPath(
  new URL("../../../../../examples/lobu-team/", import.meta.url)
);

/** The server compiles one source file, so `lobu apply` merges local imports. */
describe("example reaction sources", () => {
  test.each(["issue-tracker.reaction.ts", "issue-grouping-check.reaction.ts", "issue-triage.reaction.ts", "work-reconciler.reaction.ts"])(
    "%s compiles as `lobu apply` ships it",
    async (name) => {
      const entry = `${project}${name}`;
      const source = (await mergeSourceImports(entry, project)) ?? (await readFile(entry, "utf8"));
      await expect(compileReactionScript(source)).resolves.toBeString();
    }
  );
});
