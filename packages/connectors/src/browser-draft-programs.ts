// Static page programs for browsers that run inside the user's document.
// Only connector-owned builders can select a program. A handoff supplies
// data, never JavaScript, selectors, or a command to execute.
import { draftPageKit, draftTextMatches } from "./draft-page-kit.js";
import { verifiedStage, type DraftStage } from "./draft-stage.js";
import { catalog } from "./browser-draft-catalog.js";

type Input = Record<string, unknown>;
interface Program {
  url: string;
  input: { body: string };
  label: string;
  run: (input: { body: string }, kit: ReturnType<typeof draftPageKit>) => Promise<DraftStage>;
  /** The connector's own words for a page it could not fill. */
  notStaged?: (stage: DraftStage | undefined) => string;
}

export type DraftPrograms = Record<string, (data: Input) => Program | null>;

interface Operation {
  connector_key: string;
  operation_key: string;
  input: Input;
  url: string;
}

function resolveProgram(operation: Operation) {
  const make = catalog.get(operation.connector_key)?.get(operation.operation_key);
  const program = make?.(operation.input);
  if (!program || program.url !== operation.url || !program.input.body?.trim())
    throw new Error("The draft cannot be verified");
  return program;
}

export function previewBrowserDraft(operation: Operation) {
  return resolveProgram(operation).input.body;
}

export async function fillBrowserDraft(
  draft: Operation & { reply: string },
  activeUrl: () => string | null
): Promise<void> {
  const program = resolveProgram(draft);
  if (program.input.body !== draft.reply)
    throw new Error("The draft changed since it was displayed");
  let transition: string | undefined;
  const verify = (nextUrl?: string) => {
    const here = activeUrl();
    if (!here || (here !== program.url && here !== transition))
      throw new Error("The activated page changed");
    // Only the bundled connector can name the route its opener leads to.
    if (nextUrl) transition = nextUrl;
  };
  verify();
  const kit = draftPageKit(draftTextMatches, program.label, verify);
  const stage = await program.run(program.input, kit);
  verify();
  verifiedStage({ body: program.input.body, notStaged: program.notStaged }, stage);
}
