import type { ToolContext } from "../../../tools/registry";

export const baseCtx: ToolContext = {
  organizationId: "org_test",
  userId: "user_test",
  memberRole: "owner",
  isAuthenticated: true,
  tokenType: "oauth",
  scopedToOrg: false,
  allowCrossOrg: true,
  grantedOrganizationIds: ["org_test"],
  directSearchFederation: false,
};

export function ctx(overrides: Partial<ToolContext>): ToolContext {
  return { ...baseCtx, ...overrides };
}
