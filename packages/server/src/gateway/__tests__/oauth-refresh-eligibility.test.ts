/**
 * Refresh-eligibility regression: `scanAllOAuth` (LEFT JOIN agents + COALESCE)
 * surfaces an ORG-BUCKET row (`agent_id = "__org_oauth__:<org>"`, no agents row,
 * `organization_id` set on the row) with the right org — the fix that keeps
 * org-bucket tokens refreshing. A plain per-agent row still resolves its org via
 * the join.
 */

import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { PostgresSecretStore } from "../../lobu/stores/postgres-secret-store.js";
import {
  isOrgBucketAgentId,
  orgBucketAgentId,
  UserAuthProfileStore,
} from "../auth/settings/user-auth-profile-store.js";
import {
  ensureDbForGatewayTests,
  ensureEncryptionKey,
  resetTestDatabase,
  seedAgentRow,
} from "./helpers/db-setup.js";

const ORG = "org-refresh";

let store: UserAuthProfileStore;

beforeAll(async () => {
  await ensureDbForGatewayTests();
});

beforeEach(async () => {
  ensureEncryptionKey();
  await resetTestDatabase();
  store = new UserAuthProfileStore(new PostgresSecretStore());
});

describe("OAuth refresh eligibility", () => {
  test("scanAllOAuth surfaces an org-bucket row via LEFT JOIN + COALESCE", async () => {
    // A normal per-agent row (org derived via the agents join).
    await seedAgentRow("agent-1", { organizationId: ORG });
    await store.upsert("u1", "agent-1", {
      id: "claude-1",
      provider: "claude",
      credential: "sk-ant-oat01",
      authType: "oauth",
      label: "Claude",
      model: "*",
      createdAt: 0,
      metadata: { refreshToken: "rt-claude", expiresAt: 1 },
    });

    // An ORG-BUCKET row: NO agents row, org lives on the row's column.
    const bucketAgentId = orgBucketAgentId(ORG);
    expect(isOrgBucketAgentId(bucketAgentId)).toBe(true);
    await store.upsert(
      "u1",
      bucketAgentId,
      {
        id: "org-claude-1",
        provider: "claude",
        credential: "sk-ant-oat01-org",
        authType: "oauth",
        label: "Claude (org)",
        model: "*",
        createdAt: 0,
        metadata: { refreshToken: "rt-org", expiresAt: 1 },
      },
      { organizationId: ORG },
    );

    const seen = new Map<string, string>();
    for await (const ref of store.scanAllOAuth()) {
      seen.set(ref.agentId, ref.organizationId);
    }
    // Both rows are surfaced, each with the right org — the org-bucket one via
    // the column (no agents row), the plain one via the join.
    expect(seen.get("agent-1")).toBe(ORG);
    expect(seen.get(bucketAgentId)).toBe(ORG);

    // And the direct read the refresh job uses for org-bucket ids works.
    expect(await store.getOrganizationId("u1", bucketAgentId)).toBe(ORG);
  });
});
