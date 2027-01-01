import { draftTextMatches } from "./draft-page-kit.js";

/** `staged_text` is a read-back from a draft typed through the browser. */
export interface DraftStage {
  prepared?: unknown;
  submitted?: unknown;
  staged_text?: unknown;
}

export function verifiedStage<S extends DraftStage>(
  draft: {
    body: string;
    notStaged?: (stage: S | undefined) => string;
    mismatch?: (stagedText: string) => string;
  },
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
