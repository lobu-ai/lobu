import { spyOn } from "bun:test";
import * as context from "../../../../internal/context.js";
import * as credentials from "../../../../internal/credentials.js";
import type { DesiredState } from "../desired-state.js";
import type { RemoteSnapshot } from "../diff.js";

export function emptyRemote(
  overrides: Partial<RemoteSnapshot> = {}
): RemoteSnapshot {
  return {
    agents: [],
    agentSettings: new Map(),
    entityTypes: [],
    relationshipTypes: [],
    automations: [],
    connectorDefinitions: [],
    authProfiles: [],
    connections: [],
    feedsByConnectionId: new Map(),
    inferenceProviders: [],
    views: [],
    ...overrides,
  };
}

export function emptyState(
  overrides: Partial<DesiredState> = {}
): DesiredState {
  return {
    agents: [],
    prune: false,
    memorySchema: { entityTypes: [], relationshipTypes: [] },
    automations: [],
    connectors: { definitions: [], authProfiles: [], connections: [] },
    providers: [],
    requiredSecrets: [],
    ...overrides,
  };
}

/** A signed-in CLI on the hosted context, printing nothing. */
export function stubCliContext(activeOrg: string | undefined): void {
  const url = "https://app.lobu.ai/api/v1";
  spyOn(process.stdout, "write").mockImplementation(() => true);
  spyOn(context, "resolveContext").mockResolvedValue({
    name: "prod",
    url,
    source: "config",
  });
  spyOn(credentials, "getToken").mockResolvedValue("tok");
  spyOn(context, "getActiveOrg").mockResolvedValue(activeOrg);
  spyOn(context, "loadContextConfig").mockResolvedValue({
    currentContext: "prod",
    contexts: { prod: { url } },
  });
}
