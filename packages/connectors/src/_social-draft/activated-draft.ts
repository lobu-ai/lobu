/**
 * Page-activated drafts, shared by every connector that prepares a post,
 * comment, reply or message for a human to submit.
 *
 * The user opens the exact target page; Lobu fills that page's empty composer
 * and stops. HARD RULE — never auto-post: nothing here or in a site adapter
 * clicks a submit control, presses Enter, or opens a tab of its own. The
 * human submits.
 *
 * A site adapter supplies only site specifics: the validated target URL, its
 * staging step (a page program run with the shared page kit, or an action
 * sequence that types through the browser) and its result shape.
 */
import type {
  ActionResult,
  ChromeActionDispatcher,
} from "@lobu/connector-sdk";
import { draftPageKit, draftTextMatches } from "./draft-page-kit.js";
import { inertScriptArgument } from "./script-argument.js";

/** What a staging step reports. The runner refuses anything else. */
interface DraftStage {
  /** True once the composer holds the draft. */
  prepared?: unknown;
  /** Must be false: a draft is never submitted. */
  submitted?: unknown;
  /**
   * The composer's read-back text, when staging typed through the browser
   * rather than verifying in the page. The runner checks it against `body`.
   */
  staged_text?: unknown;
}

interface ActivatedDraft<S extends DraftStage> {
  /**
   * The exact page-activation target. The site adapter validates it before
   * calling, so an invalid target never reaches the browser.
   */
  url: string;
  /** The draft text the composer must end up holding. */
  body: string;
  /** Origins every dispatch is fenced to, when the site declares them. */
  allowedOrigins?: readonly string[];
  /** Failure when the activation handed back no tab. */
  tabUnavailable: string;
  /** Throws when the tab landed on the site's sign-in wall. */
  assertPageOpen?: (currentUrl: string | undefined) => unknown;
  /** Fill the activated tab's composer and stop. */
  stage: (tabId: number) => Promise<S | undefined>;
  /** Failure when staging did not report a prepared, unsubmitted draft. */
  notStaged?: (stage: S | undefined) => string;
  /** Failure when the read-back `staged_text` is not the draft. */
  mismatch?: (stagedText: string) => string;
  /** Handoff banner expression, injected best-effort once the draft is verified. */
  banner?: string;
}

/** A draft the runner verified in the user's tab. */
interface PreparedDraft<S> {
  tabId: number;
  stage: S;
  bannerShown: boolean;
}

/**
 * navigate (page activation required) → stage → verify prepared, unsubmitted
 * and the read-back → optional banner.
 */
export async function prepareActivatedDraft<S extends DraftStage>(
  dispatcher: ChromeActionDispatcher,
  draft: ActivatedDraft<S>
): Promise<PreparedDraft<S>> {
  const fence = draft.allowedOrigins
    ? { allowed_origins: draft.allowedOrigins }
    : {};
  const nav = await dispatcher.dispatch<{
    tab_id?: number;
    current_url?: string;
  }>("navigate", {
    url: draft.url,
    require_page_activation: true,
    ...fence,
  });
  const tabId = nav.tab_id;
  if (typeof tabId !== "number") throw new Error(draft.tabUnavailable);
  draft.assertPageOpen?.(nav.current_url);

  const stage = await draft.stage(tabId);
  if (!stage || stage.prepared !== true || stage.submitted !== false) {
    throw new Error(
      draft.notStaged?.(stage) ??
        `Draft could not be verified: ${JSON.stringify(stage)}`
    );
  }
  if (
    typeof stage.staged_text === "string" &&
    !draftTextMatches(draft.body, stage.staged_text)
  ) {
    throw new Error(
      draft.mismatch?.(stage.staged_text) ??
        "The draft text could not be verified; review the composer"
    );
  }

  // After verification: a banner claiming a staged draft on a page without
  // one would be a lie.
  let bannerShown = false;
  if (draft.banner) {
    try {
      const out = await dispatcher.dispatch<{
        value?: { ok?: boolean };
        exception?: unknown;
      }>("evaluate", {
        tab_id: tabId,
        expression: draft.banner,
        await_promise: true,
        ...fence,
      });
      bannerShown = out.value?.ok === true && !out.exception;
    } catch {
      // Best-effort; the draft is already staged.
    }
  }
  return { tabId, stage, bannerShown };
}

/**
 * A site page program: plain JS serialized with Function.prototype.toString(),
 * called with its input and the shared page kit. It verifies its read-back in
 * the page and reports `{ prepared: true, submitted: false }`.
 */
interface DraftPageProgram {
  run: (input: never, kit: never) => unknown;
  /** Passed verbatim; extra fields reach the program unchanged. */
  input: Record<string, unknown>;
  /** Prefix for the kit's in-page failures. */
  label: string;
  allowedOrigins?: readonly string[];
}

/** Run a site page program in the activated tab. Returns the raw evaluation. */
export function runDraftPageProgram(
  dispatcher: ChromeActionDispatcher,
  tabId: number,
  program: DraftPageProgram
): Promise<{ value?: Record<string, unknown>; exception?: unknown }> {
  const kit = `(${draftPageKit.toString()})(${draftTextMatches.toString()}, ${inertScriptArgument(program.label)})`;
  return dispatcher.dispatch("evaluate", {
    tab_id: tabId,
    await_promise: true,
    expression: `(${program.run.toString()})(${inertScriptArgument(program.input)}, ${kit})`,
    ...(program.allowedOrigins
      ? { allowed_origins: program.allowedOrigins }
      : {}),
  });
}

/**
 * A draft operation's ActionResult: its output, or its failure carrying any
 * sign-in code. Operation recovery reads the code, never the text.
 */
export async function draftActionResult(
  run: () => Promise<Record<string, unknown>>
): Promise<ActionResult> {
  try {
    return { success: true, output: await run() };
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
      ...(code === "AUTH_MISSING" || code === "AUTH_INVALID"
        ? { error_code: code }
        : {}),
    };
  }
}
