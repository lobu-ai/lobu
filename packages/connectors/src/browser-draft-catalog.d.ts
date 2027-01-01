// The browser build supplies this module from each connector's draft programs.
import type { DraftPrograms } from "./browser-draft-programs.js";

export const catalog: ReadonlyMap<string, ReadonlyMap<string, DraftPrograms[string]>>;
