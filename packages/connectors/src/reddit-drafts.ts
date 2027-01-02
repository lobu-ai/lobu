import {
  type ActionContext,
  type ActionResult,
  buildInjectHandoffBannerExpression,
  requireBrowser,
} from "@lobu/connector-sdk";
import {
  prepareActivatedDraft,
  runDraftPageProgram,
} from "./page-activated-draft.js";
import { redditCommentProgram } from "./reddit-draft-program.js";

export async function prepareRedditComment(
  ctx: ActionContext
): Promise<ActionResult> {
  const program = redditCommentProgram(ctx.input);
  const { url, allowedOrigins, input: { commentId, body } } = program;
  const browser = requireBrowser(ctx);
  const { tabId, stage, bannerShown } = await prepareActivatedDraft(browser, {
    url,
    body,
    allowedOrigins,
    tabUnavailable: "The activated Reddit page is unavailable",
    stage: (tabId) => runDraftPageProgram(browser, tabId, program),
    ...(ctx.input.banner === false
      ? {}
      : {
          banner: buildInjectHandoffBannerExpression({
            reason:
              typeof ctx.input.reason === "string"
                ? ctx.input.reason
                : undefined,
            title: "Lobu prepared this comment",
            instruction:
              "Edit it, then click Comment yourself. Lobu did not submit it.",
            composerSelectors: [
              "shreddit-composer",
              "shreddit-simple-composer",
            ].map((box) =>
              commentId
                ? `comment-composer-host[parent-id="${commentId}"] ${box}`
                : `comment-composer-host:not([parent-id]) ${box}`
            ),
            // Reddit's elements show only the children they expect, so the note
            // goes before the outermost one around the box.
            hostSelectors: [
              "shreddit-comment-action-row",
              "shreddit-async-loader",
            ],
          }),
        }),
  });
  return {
    success: true,
    output: {
      ...stage,
      url,
      tab_id: tabId,
      banner_shown: bannerShown,
      message: "Draft ready. Review it and click Comment on Reddit.",
    },
  };
}
