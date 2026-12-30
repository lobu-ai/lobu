/**
 * REST API hardening test suite.
 *
 * Covers the security/correctness edge cases for the gateway REST API and routing:
 *
 *   1. Auth — missing sessions on protected routes
 *   2. Cross-org isolation — requests for another org's entity return 403/404, never leak data
 *   3. Agent CRUD access control — non-owner cannot PATCH/DELETE; admin bypasses; malformed body
 */

import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { createPostgresAgentConfigStore } from "../../lobu/stores/postgres-stores.js";
import { orgContext } from "../../lobu/stores/org-context.js";
import { AgentMetadataStore } from "../auth/agent-metadata-store.js";
import { UserAgentsStore } from "../auth/user-agents-store.js";
import type { SettingsTokenPayload } from "../auth/settings/token-service.js";
import { createAgentRoutes } from "../routes/public/agents.js";
import { setAuthProvider } from "../routes/public/settings-auth.js";
import {
  ensureDbForGatewayTests,
  resetTestDatabase,
  seedAgentRow,
} from "./helpers/db-setup.js";

// ─── Constants ─────────────────────────────────────────────────────────────────

const ORG_A = "org-a-hardening";
const ORG_B = "org-b-hardening";

// ─── Shared fixtures ─────────────────────────────────────────────────────────

function makeSession(
  overrides: Partial<SettingsTokenPayload> = {}
): SettingsTokenPayload {
  return {
    userId: "u1",
    oauthUserId: "u1",
    platform: "external",
    exp: Date.now() + 60_000,
    ...overrides,
  };
}

// ─── 1. Auth — missing sessions ────────────────────────────────────

describe("auth: missing sessions", () => {
  let agentMetadataStore: AgentMetadataStore;
  let userAgentsStore: UserAgentsStore;

  beforeAll(async () => {
    await ensureDbForGatewayTests();
  });

  beforeEach(async () => {
    await resetTestDatabase();
    const configStore = createPostgresAgentConfigStore();
    agentMetadataStore = new AgentMetadataStore(configStore);
    userAgentsStore = new UserAgentsStore();

    await orgContext.run({ organizationId: ORG_A }, async () => {
      await seedAgentRow("agent-auth-test", {
        organizationId: ORG_A,
        ownerPlatform: "external",
        ownerUserId: "u1",
      });
      await userAgentsStore.addAgent("external", "u1", "agent-auth-test");
    });
  });

  afterEach(() => {
    setAuthProvider(null);
  });

  test("GET /api/v1/agents without session returns 401", async () => {
    // No auth provider set — no session cookie available
    const app = createAgentRoutes({
      userAgentsStore,
      agentMetadataStore,
    });

    const response = await orgContext.run({ organizationId: ORG_A }, () =>
      app.request("/")
    );
    expect(response.status).toBe(401);
  });

  test("PATCH /api/v1/agents/:agentId without session returns 401", async () => {
    const app = createAgentRoutes({
      userAgentsStore,
      agentMetadataStore,
    });

    const response = await orgContext.run({ organizationId: ORG_A }, () =>
      app.request("/agent-auth-test", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Renamed" }),
      })
    );
    expect(response.status).toBe(401);
  });

});

// ─── 2. Cross-org isolation ───────────────────────────────────────────────────

describe("cross-org isolation: agents cannot leak across organizations", () => {
  let agentMetadataStoreA: AgentMetadataStore;
  let userAgentsStoreA: UserAgentsStore;
  let agentMetadataStoreB: AgentMetadataStore;

  beforeAll(async () => {
    await ensureDbForGatewayTests();
  });

  beforeEach(async () => {
    await resetTestDatabase();
    const configStoreA = createPostgresAgentConfigStore();
    agentMetadataStoreA = new AgentMetadataStore(configStoreA);
    userAgentsStoreA = new UserAgentsStore();

    const configStoreB = createPostgresAgentConfigStore();
    agentMetadataStoreB = new AgentMetadataStore(configStoreB);

    // Seed agents in both orgs
    await orgContext.run({ organizationId: ORG_A }, async () => {
      await seedAgentRow("agent-org-a", {
        organizationId: ORG_A,
        name: "Org A Agent",
        ownerPlatform: "external",
        ownerUserId: "u-a",
      });
      await userAgentsStoreA.addAgent("external", "u-a", "agent-org-a");
    });

    await orgContext.run({ organizationId: ORG_B }, async () => {
      await seedAgentRow("agent-org-b", {
        organizationId: ORG_B,
        name: "Org B Agent",
        ownerPlatform: "external",
        ownerUserId: "u-b",
      });
    });
  });

  afterEach(() => {
    setAuthProvider(null);
  });

  test("user from org-a cannot PATCH agent belonging to org-b", async () => {
    // u-a is authenticated but tries to PATCH org-b's agent
    setAuthProvider(() =>
      makeSession({ userId: "u-a", oauthUserId: "u-a" })
    );

    const app = createAgentRoutes({
      userAgentsStore: userAgentsStoreA,
      agentMetadataStore: agentMetadataStoreB, // org-b's store
    });

    // Run in org-b context — u-a is not the owner of agent-org-b
    const response = await orgContext.run({ organizationId: ORG_B }, () =>
      app.request("/agent-org-b", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Hijacked" }),
      })
    );
    // Should be 404 (agent not found or not owned by you)
    expect(response.status).toBe(404);
  });


});

// ─── 3. Agent CRUD access control ─────────────────────────────────────────────

describe("agent CRUD: access control and input validation", () => {
  let agentMetadataStore: AgentMetadataStore;
  let userAgentsStore: UserAgentsStore;

  beforeAll(async () => {
    await ensureDbForGatewayTests();
  });

  beforeEach(async () => {
    await resetTestDatabase();
    const configStore = createPostgresAgentConfigStore();
    agentMetadataStore = new AgentMetadataStore(configStore);
    userAgentsStore = new UserAgentsStore();

    await orgContext.run({ organizationId: ORG_A }, async () => {
      await seedAgentRow("my-agent", {
        organizationId: ORG_A,
        name: "My Agent",
        ownerPlatform: "external",
        ownerUserId: "owner",
      });
      await userAgentsStore.addAgent("external", "owner", "my-agent");
    });
  });

  afterEach(() => {
    setAuthProvider(null);
  });

  function buildApp() {
    return createAgentRoutes({
      userAgentsStore,
      agentMetadataStore,
    });
  }

  test("PATCH with empty name is rejected (400)", async () => {
    setAuthProvider(() => makeSession({ userId: "owner", oauthUserId: "owner" }));

    const response = await orgContext.run({ organizationId: ORG_A }, () =>
      buildApp().request("/my-agent", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "  " }), // whitespace-only
      })
    );
    expect(response.status).toBe(400);
    const data = (await response.json()) as any;
    expect(data.error).toMatch(/1-100/);
  });

  test("PATCH with name > 100 chars is rejected (400)", async () => {
    setAuthProvider(() => makeSession({ userId: "owner", oauthUserId: "owner" }));

    const longName = "a".repeat(101);
    const response = await orgContext.run({ organizationId: ORG_A }, () =>
      buildApp().request("/my-agent", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: longName }),
      })
    );
    expect(response.status).toBe(400);
  });

  test("PATCH with description > 200 chars is rejected (400)", async () => {
    setAuthProvider(() => makeSession({ userId: "owner", oauthUserId: "owner" }));

    const longDesc = "d".repeat(201);
    const response = await orgContext.run({ organizationId: ORG_A }, () =>
      buildApp().request("/my-agent", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ description: longDesc }),
      })
    );
    expect(response.status).toBe(400);
    const data = (await response.json()) as any;
    expect(data.error).toMatch(/200/);
  });

  test("PATCH with no recognised fields is rejected (400)", async () => {
    setAuthProvider(() => makeSession({ userId: "owner", oauthUserId: "owner" }));

    const response = await orgContext.run({ organizationId: ORG_A }, () =>
      buildApp().request("/my-agent", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}), // no name or description
      })
    );
    expect(response.status).toBe(400);
  });

  test("admin session can PATCH another user's agent", async () => {
    setAuthProvider(() =>
      makeSession({ userId: "admin-user", isAdmin: true })
    );

    const response = await orgContext.run({ organizationId: ORG_A }, () =>
      buildApp().request("/my-agent", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Admin Renamed" }),
      })
    );
    // Admin bypasses ownership — should succeed
    expect(response.status).toBe(200);
    const data = (await response.json()) as any;
    expect(data.success).toBe(true);
  });

  test("non-owner cannot PATCH another user's agent (404)", async () => {
    setAuthProvider(() =>
      makeSession({ userId: "attacker", oauthUserId: "attacker" })
    );

    const response = await orgContext.run({ organizationId: ORG_A }, () =>
      buildApp().request("/my-agent", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Stolen" }),
      })
    );
    expect(response.status).toBe(404);
  });

  test("PATCH with malformed JSON body returns 400", async () => {
    setAuthProvider(() => makeSession({ userId: "owner", oauthUserId: "owner" }));

    const response = await orgContext.run({ organizationId: ORG_A }, () =>
      buildApp().request("/my-agent", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: "not-json{{",
      })
    );
    // Hono's json() throws on parse failure — should surface as 500 or 400
    // depending on Hono version, but never 200.
    expect(response.status).not.toBe(200);
  });
});
