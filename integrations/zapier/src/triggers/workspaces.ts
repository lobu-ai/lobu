import { type Bundle, defineTrigger, type ZObject } from "zapier-platform-core";
import { getProfile } from "../authentication.js";

/**
 * Backs every operation's Workspace dropdown with the workspaces this
 * connection was granted at consent. The id works wherever Lobu takes a
 * workspace, and unlike the slug it survives a rename.
 */
export const listWorkspaces = async (z: ZObject, _bundle: Bundle) => {
  const profile = await getProfile(z);
  return (profile.organizations ?? []).map((workspace) => ({
    id: workspace.id,
    name: workspace.name,
  }));
};

export default defineTrigger({
  key: "workspace_list",
  noun: "Workspace",
  display: {
    label: "List Workspaces",
    description: "Lists the Lobu workspaces this connection can use.",
    hidden: true,
  },
  operation: {
    type: "polling",
    perform: listWorkspaces,
    sample: { id: "org_example", name: "Acme" },
  },
});

/** The required Workspace input shared by every visible operation. */
export const workspaceField = {
  key: "workspace",
  label: "Workspace",
  required: true,
  dynamic: "workspace_list.id.name",
  helpText:
    "The Lobu workspace to use. Only workspaces you granted when you connected Lobu appear here.",
} as const;
