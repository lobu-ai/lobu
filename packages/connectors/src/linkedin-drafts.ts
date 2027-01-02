import {
  requireBrowser,
  type ActionContext,
  type ActionResult,
} from "@lobu/connector-sdk";
import {
  prepareActivatedDraft,
  runDraftPageProgram,
} from "./page-activated-draft.js";
import { linkedInDraftProgram } from "./linkedin-draft-program.js";

export async function prepareLinkedInDraft(
  ctx: ActionContext
): Promise<ActionResult> {
  const program = linkedInDraftProgram(ctx.actionKey, ctx.input);
  const { url, input: { body } } = program;
  const browser = requireBrowser(ctx);
  const { tabId, stage } = await prepareActivatedDraft(browser, {
    url,
    body,
    tabUnavailable: "The activated LinkedIn page is unavailable",
    stage: (tabId) => runDraftPageProgram(browser, tabId, program),
  });
  return { success: true, output: { ...stage, tab_id: tabId } };
}
