import { defineApp, version as platformVersion } from "zapier-platform-core";
import packageJson from "../package.json" with { type: "json" };
import authentication, { includeBearerToken } from "./authentication.js";
import saveMemory from "./creates/save-memory.js";
import findMemory from "./searches/find-memory.js";
import newMemory from "./triggers/new-memory.js";
import workspaceList from "./triggers/workspaces.js";

export default defineApp({
  version: packageJson.version,
  platformVersion,
  flags: { cleanInputData: false },
  authentication,
  beforeRequest: [includeBearerToken],
  triggers: {
    [workspaceList.key]: workspaceList,
    [newMemory.key]: newMemory,
  },
  creates: {
    [saveMemory.key]: saveMemory,
  },
  searches: {
    [findMemory.key]: findMemory,
  },
});
