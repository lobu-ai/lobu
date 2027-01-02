// Empty here: scripts/build-browser-drafts.ts replaces this module with every
// connector's draft programs. It is a real file so each source compiles alone.
import type { DraftPrograms } from "./browser-draft-programs.js";

export const catalog: ReadonlyMap<string, ReadonlyMap<string, DraftPrograms[string]>> = new Map();
