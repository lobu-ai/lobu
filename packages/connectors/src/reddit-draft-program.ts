import type { DraftPrograms } from "./browser-draft-programs.js";
import { InputError } from "./action-refusal.js";
import { fillRedditComment } from "./reddit-draft-page.js";

export const REDDIT_ORIGIN = "https://www.reddit.com";

/** The post, and the comment when the link names one, as Reddit's t3_/t1_ ids. */
function redditCommentTarget(value: unknown): {
  url: string;
  postId: string;
  commentId: string | null;
} {
  const raw = String(value);
  const url = URL.canParse(raw) ? new URL(raw) : null;
  // /r/<sub>/comments/<post>/<slug>/<comment>/, with "comment" as the slug in
  // the links Reddit's own Share button makes. Profile posts start /user/<name>.
  const [scope, name, kind, post, , comment] =
    url?.pathname.split("/").slice(1) ?? [];
  // The opened page must match this link exactly, so one that Reddit would
  // redirect or that carries tracking parameters could never be filled.
  if (
    url?.origin !== REDDIT_ORIGIN ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (scope !== "r" && scope !== "user") ||
    !name ||
    kind !== "comments" ||
    !post
  )
    throw new InputError(
      `url must be the exact ${REDDIT_ORIGIN} link of a thread or comment, without a query string`
    );
  return {
    url: url.href,
    postId: `t3_${post}`,
    commentId: comment ? `t1_${comment}` : null,
  };
}

export function redditCommentProgram(input: Record<string, unknown>) {
  const { url, postId, commentId } = redditCommentTarget(input.url);
  const text = typeof input.body === "string" ? input.body : "";
  const body = text.replaceAll("\r\n", "\n").trim();
  if (!body) throw new InputError("body is required");
  return {
    url,
    run: fillRedditComment,
    input: { postId, commentId, body },
    label: "Reddit comment",
    allowedOrigins: [REDDIT_ORIGIN],
  };
}

export const draftPrograms = {
  prepare_comment: redditCommentProgram,
} satisfies DraftPrograms;
