import {
  requireBrowser,
  type ActionContext,
  type ActionResult,
} from "@lobu/connector-sdk";
import { InputError } from "./action-refusal.js";
import {
  prepareActivatedDraft,
  runDraftPageProgram,
} from "./page-activated-draft.js";
import { LINKEDIN_HOME_URL } from "./linkedin-browser-script.js";
import { fillLinkedInDraft } from "./linkedin-draft-page.js";

export function linkedInDraftUrl(
  kind: string,
  input: Record<string, unknown>
): string {
  if (kind === "prepare_post") return LINKEDIN_HOME_URL;
  const raw = String(input.conversation_url ?? "");
  const url = URL.canParse(raw) ? new URL(raw) : null;
  if (
    url?.origin !== "https://www.linkedin.com" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/^\/messaging\/thread\/[A-Za-z0-9_=%-]+\/$/.test(url.pathname)
  ) {
    throw new InputError(
      "conversation_url must be the exact LinkedIn conversation URL ending in a slash"
    );
  }
  return url.href;
}

export async function prepareLinkedInDraft(
  ctx: ActionContext
): Promise<ActionResult> {
  const body =
    typeof ctx.input.body === "string" ? ctx.input.body.trim() : "";
  if (!body || body.length > 3000)
    throw new InputError("body must contain 1–3000 characters");
  const url = linkedInDraftUrl(ctx.actionKey, ctx.input);
  const browser = requireBrowser(ctx);
  const { tabId, stage } = await prepareActivatedDraft(browser, {
    url,
    body,
    tabUnavailable: "The activated LinkedIn page is unavailable",
    stage: (tabId) =>
      runDraftPageProgram(browser, tabId, {
        run: fillLinkedInDraft,
        input: { kind: ctx.actionKey, url, body },
        label: "LinkedIn draft",
      }),
  });
  return { success: true, output: { ...stage, tab_id: tabId } };
}
