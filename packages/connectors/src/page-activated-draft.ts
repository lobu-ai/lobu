/**
 * Page-activated drafts, shared by every connector that prepares a post,
 * comment, reply or message for a human to submit.
 *
 * The user opens the exact target page; Lobu fills that page's empty composer
 * and stops. HARD RULE — never auto-post: nothing here or in a site adapter
 * clicks a submit control, presses Enter, or opens a tab of its own.
 */
import {
  buildInjectHandoffBannerExpression,
  type ChromeActionDispatcher,
} from "@lobu/connector-sdk";
import { draftPageKit, draftTextMatches } from "./draft-page-kit.js";
import { inertScriptArgument } from "./inert-script-argument.js";

/** `staged_text` is a read-back from a draft typed through the browser. */
interface DraftStage {
  prepared?: unknown;
  submitted?: unknown;
  staged_text?: unknown;
}

interface ActivatedDraft<S extends DraftStage> {
  /** The exact page-activation target, already validated by the site. */
  url: string;
  body: string;
  allowedOrigins?: readonly string[];
  tabUnavailable: string;
  /** Throws when the tab landed on the site's sign-in wall. */
  assertPageOpen?: (currentUrl: string | undefined) => unknown;
  /** Fill the activated tab's composer and stop. */
  stage: (tabId: number) => Promise<S | undefined>;
  notStaged?: (stage: S | undefined) => string;
  mismatch?: (stagedText: string) => string;
  /** Handoff banner expression, injected best-effort once the draft is verified. */
  banner?: string;
}

/**
 * navigate (page activation required) → stage → verify prepared, unsubmitted
 * and the read-back → optional banner. When the composer cannot be filled, the
 * page shows the draft's text instead, so the user can still copy it.
 */
export async function prepareActivatedDraft<S extends DraftStage>(
  dispatcher: ChromeActionDispatcher,
  draft: ActivatedDraft<S>
): Promise<{ tabId: number; stage: S; bannerShown: boolean }> {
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

  // Best-effort: a note never decides whether the draft was staged.
  const showBanner = async (expression: string) => {
    try {
      const out = await dispatcher.dispatch<{ value?: { ok?: boolean } }>(
        "evaluate",
        { tab_id: tabId, expression, await_promise: true, ...fence }
      );
      return out.value?.ok === true;
    } catch {
      return false;
    }
  };

  let stage: S;
  try {
    stage = verifiedStage(draft, await draft.stage(tabId));
  } catch (error) {
    await showBanner(
      buildInjectHandoffBannerExpression({
        title: "Lobu could not fill this draft",
        instruction: "Copy it into the box yourself. Nothing was submitted.",
        footer: draft.body,
        composerSelectors: [],
      })
    );
    throw error;
  }

  // After verification: a banner claiming a staged draft on a page without
  // one would be a lie.
  const bannerShown = draft.banner ? await showBanner(draft.banner) : false;
  return { tabId, stage, bannerShown };
}

function verifiedStage<S extends DraftStage>(
  draft: ActivatedDraft<S>,
  stage: S | undefined
): S {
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
  return stage;
}

/** The shared page kit as an expression, for page code to call directly. */
export function draftPageKitExpression(label: string): string {
  return `(${draftPageKit.toString()})(${draftTextMatches.toString()}, ${inertScriptArgument(label)})`;
}

/**
 * Run a site page program — plain JS serialized with toString(), called with
 * its input (passed verbatim) and the shared page kit — in the activated tab.
 * Returns its result. A page throw, including the kit's `fail()`, fails the
 * evaluate step, so the dispatch rejects with the page's error message.
 */
export async function runDraftPageProgram(
  dispatcher: ChromeActionDispatcher,
  tabId: number,
  program: {
    run: (input: never, kit: never) => unknown;
    input: Record<string, unknown>;
    /** Prefix for the kit's in-page failures. */
    label: string;
    allowedOrigins?: readonly string[];
  }
): Promise<Record<string, unknown> | undefined> {
  const out = await dispatcher.dispatch<{ value?: Record<string, unknown> }>(
    "evaluate",
    {
      tab_id: tabId,
      await_promise: true,
      expression: `(${program.run.toString()})(${inertScriptArgument(program.input)}, ${draftPageKitExpression(program.label)})`,
      ...(program.allowedOrigins
        ? { allowed_origins: program.allowedOrigins }
        : {}),
    }
  );
  return out.value;
}
