import type { DraftPrograms } from "./browser-draft-programs.js";
import { fillXReply } from "./x-draft-page.js";

/**
 * Normalize a tweet reference into an x.com status permalink. Accepts a full
 * x.com/twitter.com status URL, a bare numeric tweet id, or the `i/web/status`
 * form. Returns null when nothing addressable can be derived — callers must
 * treat that as an error rather than navigating somewhere arbitrary.
 */
export function normalizeXPostUrl(raw: string): string | null {
	const value = raw.trim();
	if (!value) return null;

	if (/^\d{6,}$/.test(value)) {
		return `https://x.com/i/web/status/${value}`;
	}

	let parsed: URL;
	try {
		parsed = new URL(value);
	} catch {
		return null;
	}
	const host = parsed.hostname.replace(/^www\./, "");
	if (host !== "x.com" && host !== "twitter.com") return null;

	const statusId = parsed.pathname.match(/\/status(?:es)?\/(\d{6,})/);
	if (!statusId) return null;
	// Preserve the handle when present — x.com/i/web/status/<id> redirects, and
	// the canonical form is friendlier in the handoff banner and logs.
	const handle = parsed.pathname.match(/^\/([A-Za-z0-9_]{1,15})\/status/);
	return handle
		? `https://x.com/${handle[1]}/status/${statusId[1]}`
		: `https://x.com/i/web/status/${statusId[1]}`;
}

export function xPostReference(input: Record<string, unknown>) {
  return (typeof input.tweet_url === "string" && input.tweet_url.trim()) ||
    (typeof input.tweet_id === "string" && input.tweet_id.trim()) || "";
}

export function xReplyFromInput(input: Record<string, unknown>) {
  if (typeof input.body !== "string") return null;
  const url = normalizeXPostUrl(xPostReference(input));
  return url ? xReplyProgram(url, input.body.trim()) : null;
}

export function xReplyProgram(url: string, body: string) {
  return {
    url,
    run: fillXReply,
    input: { postId: url.split("/").at(-1)!, body },
    label: "prepare_reply",
  };
}

export const draftPrograms = {
  prepare_reply: xReplyFromInput,
} satisfies DraftPrograms;
