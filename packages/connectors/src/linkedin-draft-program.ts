import type { DraftPrograms } from "./browser-draft-programs.js";
import type { DraftStage } from "./draft-stage.js";
import { InputError } from "./action-refusal.js";
import { LINKEDIN_HOME_URL } from "./linkedin-browser-script.js";
import { fillLinkedInComment, fillLinkedInDraft } from "./linkedin-draft-page.js";

/**
 * Canonical casing for the LinkedIn URN namespace an id came from. share and
 * ugcPost and groupPost ids live in different id spaces than activity ids, so
 * the namespace has to survive normalization; /feed/update/ resolves them all.
 */
export function linkedInUrnNamespace(
  token: string
): "activity" | "share" | "ugcPost" | "groupPost" {
  const normalized = token.toLowerCase();
  if (normalized === "shareid" || normalized === "share") return "share";
  if (normalized === "ugcpostid" || normalized === "ugcpost") return "ugcPost";
  if (normalized === "grouppost") return "groupPost";
  return "activity";
}

/**
 * Normalize a post URL or activity id into a linkedin.com update URL.
 * Accepts full URLs, `urn:li:activity:…` / `urn:li:share:…` /
 * `urn:li:ugcPost:…` / `urn:li:groupPost:<group>-<post>`, bare activity digits,
 * or `/feed/update/…` paths.
 */
export function normalizeLinkedInPostUrl(input: string): string | null {
  const raw = input.trim();
  if (!raw) return null;

  // Bare activity id (digits only, possibly with li_post_ prefix from events).
  const bareId = raw.replace(/^li_post_/, "");
  if (/^\d{6,}$/.test(bareId)) {
    return `https://www.linkedin.com/feed/update/urn:li:activity:${bareId}`;
  }

  // Post URNs or shorthand, with a compound id only for groupPost.
  const urnMatch = raw.match(
    /(?:urn:li:)?(?:(activity|share|ugcPost):(\d{6,})|(groupPost):(\d+-\d{6,}))/i
  );
  if (urnMatch && !raw.includes("://") && !raw.startsWith("/")) {
    const ns = linkedInUrnNamespace(urnMatch[1] ?? urnMatch[3] ?? "");
    return `https://www.linkedin.com/feed/update/urn:li:${ns}:${urnMatch[2] ?? urnMatch[4] ?? ""}`;
  }

  try {
    const withScheme = raw.startsWith("//")
      ? `https:${raw}`
      : raw.startsWith("/")
        ? `https://www.linkedin.com${raw}`
        : raw.includes("://")
          ? raw
          : `https://${raw}`;
    const u = new URL(withScheme);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    u.protocol = "https:";
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    if (host !== "linkedin.com" && !host.endsWith(".linkedin.com")) {
      return null;
    }
    // Prefer canonical feed/update URLs when we can extract a post id, keeping
    // whichever URN namespace the source URL used.
    const urnInUrl = `${u.pathname}${u.search}`.match(
      /(?:urn(?::|%3A)li(?::|%3A))?(?:(activity|share|ugcPost)(?::|%3A|-)(\d{6,})|(groupPost)(?::|%3A|-)(\d+-\d{6,}))/i
    );
    if (urnInUrl) {
      const ns = linkedInUrnNamespace(urnInUrl[1] ?? urnInUrl[3] ?? "");
      return `https://www.linkedin.com/feed/update/urn:li:${ns}:${urnInUrl[2] ?? urnInUrl[4] ?? ""}`;
    }
    return null;
  } catch {
    return null;
  }
}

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

export function linkedInPostReference(input: Record<string, unknown>) {
  return (typeof input.post_url === "string" && input.post_url.trim()) ||
    (typeof input.activity_id === "string" && input.activity_id.trim()) || "";
}

export function linkedInCommentFromInput(input: Record<string, unknown>) {
  if (typeof input.body !== "string") return null;
  const post = normalizeLinkedInPostUrl(linkedInPostReference(input));
  return post ? linkedInCommentProgram(post, input.body.trim()) : null;
}

export function linkedInCommentProgram(post: string, body: string) {
  // LinkedIn rewrites the post URL with a trailing slash on load.
  return {
    url: post + "/",
    run: fillLinkedInComment,
    input: { body },
    label: "LinkedIn comment",
    notStaged: (stage: (DraftStage & { reason?: unknown }) | undefined) =>
      stage?.submitted === true
        ? "LinkedIn comment: the page reported a submitted comment; stopped (must never auto-post)"
        : stage?.reason === "existing_draft"
          ? "LinkedIn comment: preserving your existing draft; clear it before preparing another comment"
          : "LinkedIn comment: could not fill comment composer. Is the post still available, and can you comment on it?",
  };
}

export function linkedInDraftProgram(kind: string, input: Record<string, unknown>) {
  const body = typeof input.body === "string" ? input.body.trim() : "";
  if (!body || body.length > 3000)
    throw new InputError("body must contain 1–3000 characters");
  const url = linkedInDraftUrl(kind, input);
  return {
    url,
    run: fillLinkedInDraft,
    input: { kind, url, body },
    label: "LinkedIn draft",
  };
}

export const draftPrograms = {
  prepare_comment: linkedInCommentFromInput,
  prepare_message: input => linkedInDraftProgram("prepare_message", input),
  prepare_post: input => linkedInDraftProgram("prepare_post", input),
} satisfies DraftPrograms;
