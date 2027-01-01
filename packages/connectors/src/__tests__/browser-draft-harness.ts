import { buildBrowserDrafts } from "../../scripts/build-browser-drafts";
import type { fillBrowserDraft } from "../browser-draft-programs";

// Load the actual browser bundle in the fixture's own DOM realm, without
// installing DOM globals in Bun or importing the worker SDK into the page.
const bundle = buildBrowserDrafts(
  import.meta.resolveSync("../browser-draft-programs.ts"),
  "cjs"
);

export async function stageInPage(
  document: Document,
  draft: Parameters<typeof fillBrowserDraft>[0]
) {
  const fill: typeof fillBrowserDraft = document.defaultView!.eval(
    `(() => { const module = {}; ${await bundle}\nreturn module.exports.fillBrowserDraft; })()`
  );
  return fill(draft, () => document.location.href);
}
