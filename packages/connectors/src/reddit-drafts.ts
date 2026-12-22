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
import { fillRedditComment } from "./reddit-draft-page.js";

export const REDDIT_ORIGIN = "https://www.reddit.com";

/** The post, and the comment when the link names one, as Reddit's t3_/t1_ ids. */
export function redditCommentTarget(value: unknown): {
  url: string;
  postId: string;
  commentId: string | null;
} {
  const url = new URL(String(value));
  // /r/<sub>/comments/<post>/<slug>/<comment>/, with "comment" as the slug in
  // the links Reddit's own Share button makes. Profile posts start /user/<name>.
  const [scope, name, kind, post, , comment] = url.pathname
    .split("/")
    .slice(1);
  // The opened page must match this link exactly, so one that Reddit would
  // redirect or that carries tracking parameters could never be filled.
  if (
    url.origin !== REDDIT_ORIGIN ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (scope !== "r" && scope !== "user") ||
    !name ||
    kind !== "comments" ||
    !post
  )
    throw new Error(
      `url must be the exact ${REDDIT_ORIGIN} link of a thread or comment, without a query string`
    );
  return {
    url: url.href,
    postId: `t3_${post}`,
    commentId: comment ? `t1_${comment}` : null,
  };
}

export async function prepareRedditComment(
  ctx: ActionContext
): Promise<ActionResult> {
  try {
    const body =
      typeof ctx.input.body === "string"
        ? ctx.input.body.replaceAll("\r\n", "\n").trim()
        : "";
    if (!body) throw new Error("body is required");
    const { url, postId, commentId } = redditCommentTarget(ctx.input.url);
    const browser = requireBrowser(ctx);
    const allowedOrigins = [REDDIT_ORIGIN];
    const { tabId, stage, bannerShown } = await prepareActivatedDraft(browser, {
      url,
      body,
      allowedOrigins,
      tabUnavailable: "The activated Reddit page is unavailable",
      stage: (tabId) =>
        runDraftPageProgram(browser, tabId, {
          run: fillRedditComment,
          input: { postId, commentId, body },
          label: "Reddit comment",
          allowedOrigins,
        }),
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
                commentId
                  ? `comment-composer-host[parent-id="${commentId}"] shreddit-composer`
                  : "comment-composer-host:not([parent-id]) shreddit-composer",
              ],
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
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
