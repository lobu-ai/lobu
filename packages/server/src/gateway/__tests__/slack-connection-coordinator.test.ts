import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import { getDb } from "../../db/client.js";
import { createPostgresAppInstallationStore } from "../../lobu/stores/app-installation-store.js";
import {
  getSlackEnterpriseInstall,
  getSlackInstallByEnterpriseId,
  getSlackInstallByTeamId,
  upsertSlackInstallByTeam,
} from "../../lobu/stores/slack-installations.js";
import {
  maybeSendSlackWorkspaceWelcome,
  SlackConnectionCoordinator,
} from "../connections/slack-connection-coordinator.js";
import type { PlatformConnection } from "../connections/types.js";
import { ensureDbForGatewayTests } from "./helpers/db-setup.js";

function createSlackConnection(
  id: string,
  metadata: Record<string, unknown> = {},
  config: Record<string, unknown> = {},
	settings: PlatformConnection["settings"] = { allowGroups: true },
): PlatformConnection {
  return {
    id,
    platform: "slack",
    agentId: "template",
    config: {
      platform: "slack",
      signingSecret: "signing-secret",
      clientId: "client-id",
      clientSecret: "client-secret",
      ...config,
    } as any,
    settings,
    metadata,
    status: "active",
    createdAt: 0,
    updatedAt: 0,
  };
}

type Deps = ConstructorParameters<typeof SlackConnectionCoordinator>[0];
/** No-op secret store: returns a deterministic ref so token persistence works. */
function makeSecretStore(): ReturnType<Deps["getSecretStore"]> {
  return {
		get: async () => null,
		put: async (name: string) => `secret://${encodeURIComponent(name)}`,
		delete: async () => undefined,
		list: async () => [],
	} as unknown as ReturnType<Deps["getSecretStore"]>;
}

/** Deps stub with sensible no-op defaults; override per test. */
function makeDeps(overrides: Partial<Deps> = {}): Deps {
  return {
    createStateAdapter: mock(async () => ({})),
    ensureConnectionRunning: mock(async () => true),
    forwardWebhook: mock(async () => new Response("ok")),
    getRunningChat: () => undefined,
    listSlackConnections: async () => [],
    getAppInstallationStore: () => createPostgresAppInstallationStore(),
    getSecretStore: () => makeSecretStore(),
    ...overrides,
  };
}

const SLACK_ENV_KEYS = [
  "SLACK_SIGNING_SECRET",
  "SLACK_CLIENT_ID",
  "SLACK_CLIENT_SECRET",
  "SLACK_BOT_TOKEN",
  "SLACK_ENCRYPTION_KEY",
  "SLACK_INSTALLATION_KEY_PREFIX",
  "SLACK_USER_NAME",
] as const;

describe("SlackConnectionCoordinator", () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    await ensureDbForGatewayTests();
  });

  beforeEach(async () => {
    for (const key of SLACK_ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    // The managed-install path now dual-writes a `connections` projection (Stage
    // 2a), whose organization_id FKs `organization` — seed the test org so the
    // write-through INSERT is satisfied (an OAuth install always has a real org).
    await getDb()`
      INSERT INTO organization (id, name, slug)
      VALUES ('org-acme', 'Acme', 'org-acme') ON CONFLICT DO NOTHING
    `;
    await getDb()`DELETE FROM connections WHERE organization_id = 'org-acme'`;
    // Tenant and enterprise lookups are not org-scoped, so clear every Slack
    // install: a row another file left for a shared id would change the routing.
    await getDb()`DELETE FROM app_installations WHERE provider = 'slack'`;
    await getDb()`DELETE FROM authz_source_acl_state WHERE organization_id = 'org-acme'`;
  });

  afterEach(async () => {
    for (const key of SLACK_ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    await getDb()`DELETE FROM authz_source_acl_state WHERE organization_id = 'org-acme'`;
    await getDb()`DELETE FROM connections WHERE organization_id = 'org-acme'`;
    await getDb()`DELETE FROM app_installations WHERE provider = 'slack'`;
  });

  test("handleAppWebhook routes a matched team to its OAuth installation", async () => {
    const body = JSON.stringify({ team_id: "T777", type: "event_callback" });
    const forwarded: string[] = [];
    const appStore = createPostgresAppInstallationStore();
    const secretStore = makeSecretStore();
    // Seed an OAuth install for the team (no BYO connection exists).
    const seeded = await upsertSlackInstallByTeam(
      appStore,
      secretStore,
      "org-acme",
      "T777",
			{ botToken: "xoxb-T777" },
    );
    const coordinator = new SlackConnectionCoordinator(
      makeDeps({
        listSlackConnections: async () => [],
        getAppInstallationStore: () => appStore,
        getSecretStore: () => secretStore,
        forwardWebhook: mock(async (connectionId: string) => {
          forwarded.push(connectionId);
          return new Response("ok");
        }),
			}),
    );

    const response = await coordinator.handleAppWebhook(
      new Request("https://gateway.example.com/slack/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
			}),
    );

    expect(response.status).toBe(200);
    expect(forwarded).toEqual([seeded.id]);
  });

  /**
   * The delivery reaching the coordinator is already `v0`-verified at the edge
   * (`routes/public/app-webhooks.ts` 401s before delegating here), so the
   * revocation must land regardless of what happens downstream: an unavailable
   * connection (503) and a failed adapter delivery (401) must BOTH still leave
   * the ACL stale. Anything else lets an availability blip preserve a departed
   * member's recall until the next periodic sync.
   */
  test("handleAppWebhook invalidates a verified leave even when delivery fails", async () => {
    await getDb()`
      INSERT INTO authz_source_acl_state
        (organization_id, connection_id, acl_support, freshness_state, last_synced_at)
      VALUES ('org-acme', 'conn-team', 'full', 'fresh', current_timestamp)
    `;
    for (const [running, forwardedStatus, expectedStatus, expectedFreshness] of [
      [true, 200, 200, "stale"],
      [true, 401, 401, "stale"],
      [false, 200, 503, "stale"],
    ] as const) {
      await getDb()`
        UPDATE authz_source_acl_state
        SET freshness_state = 'fresh', updated_at = current_timestamp
        WHERE organization_id = 'org-acme'
          AND connection_id = 'conn-team'
      `;
      const coordinator = new SlackConnectionCoordinator(
        makeDeps({
          listSlackConnections: async () => [
            {
              ...createSlackConnection("conn-team", { teamId: "T123" }),
              organizationId: "org-acme",
            },
          ],
          ensureConnectionRunning: async () => running,
          forwardWebhook: async () =>
            new Response(forwardedStatus === 200 ? "ok" : "unauthorized", {
              status: forwardedStatus,
            }),
        }),
      );

      const response = await coordinator.handleAppWebhook(
        new Request("https://gateway.example.com/slack/events", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            type: "event_callback",
            team_id: "T123",
            event: {
              type: "member_left_channel",
              user: "U123",
              channel: "C123",
            },
          }),
        }),
      );

      const [state] = await getDb()<{
        freshness_state: string;
      }[]>`
        SELECT freshness_state
        FROM authz_source_acl_state
        WHERE organization_id = 'org-acme'
          AND connection_id = 'conn-team'
      `;
      expect(response.status).toBe(expectedStatus);
      expect(state?.freshness_state).toBe(expectedFreshness);
    }
  });

  test("handleAppWebhook requires an exact workspace before invalidating preview", async () => {
    for (const [connectionId, metadata] of [
      ["conn-preview-other", { teamId: "THOST" }],
      ["conn-preview-unscoped", {}],
    ] as const) {
      await getDb()`
        INSERT INTO authz_source_acl_state
          (organization_id, connection_id, acl_support, freshness_state, last_synced_at)
        VALUES ('org-acme', ${connectionId}, 'full', 'fresh', current_timestamp)
      `;
      const coordinator = new SlackConnectionCoordinator(
        makeDeps({
          listSlackConnections: async () => [
            {
              ...createSlackConnection(
                connectionId,
                metadata,
                {},
                { allowGroups: true, previewMode: true },
              ),
              organizationId: "org-acme",
            },
          ],
        }),
      );

      await coordinator.handleAppWebhook(
        new Request("https://gateway.example.com/slack/events", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            type: "event_callback",
            team_id: "TFOREIGN",
            event: {
              type: "member_left_channel",
              user: "U123",
              channel: "C123",
            },
          }),
        }),
      );

      const [state] = await getDb()<{
        freshness_state: string;
      }[]>`
        SELECT freshness_state
        FROM authz_source_acl_state
        WHERE organization_id = 'org-acme'
          AND connection_id = ${connectionId}
      `;
      expect(state?.freshness_state).toBe("fresh");
    }
  });

  test("handleAppWebhook revokes the install on an app_uninstalled event (per-workspace)", async () => {
    // Slack posts `app_uninstalled` when a workspace removes the app. The bot
    // token is now dead; leaving the install `active` would route events to a
    // zombie row that fails every send. The install must be stopped.
    const appStore = createPostgresAppInstallationStore();
    const secretStore = makeSecretStore();
    const seeded = await upsertSlackInstallByTeam(
      appStore,
      secretStore,
      "org-acme",
      "T-GONE",
      { botToken: "xoxb-gone" },
    );
    const forwarded: string[] = [];
    const coordinator = new SlackConnectionCoordinator(
      makeDeps({
        listSlackConnections: async () => [],
        getAppInstallationStore: () => appStore,
        getSecretStore: () => secretStore,
        forwardWebhook: mock(async (connectionId: string) => {
          forwarded.push(connectionId);
          return new Response("ok");
        }),
      }),
    );

    const response = await coordinator.handleAppWebhook(
      new Request("https://gateway.example.com/slack/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "event_callback",
          team_id: "T-GONE",
          event: { type: "app_uninstalled" },
        }),
      }),
    );

    // Acked (Slack retries on non-2xx), NOT forwarded to the dead install.
    expect(response.status).toBe(200);
    expect(forwarded).toEqual([]);
    // The install is no longer active.
    expect(
      await getSlackInstallByTeamId(appStore, "T-GONE"),
    ).toBeNull();
    expect((seeded as { id: string }).id).toBeTruthy();
  });

  test("handleAppWebhook does NOT revoke the install on a tokens_revoked event", async () => {
    // tokens_revoked can fire for a single user-token de-authorization while the
    // bot install is still valid — stopping the whole install would be too
    // aggressive. Only app_uninstalled/app_deleted revoke.
    const appStore = createPostgresAppInstallationStore();
    const secretStore = makeSecretStore();
    const seeded = await upsertSlackInstallByTeam(
      appStore,
      secretStore,
      "org-acme",
      "T-KEEP",
      { botToken: "xoxb-keep" },
    );

    const coordinator = new SlackConnectionCoordinator(
      makeDeps({
        listSlackConnections: async () => [],
        getAppInstallationStore: () => appStore,
        getSecretStore: () => secretStore,
        // A tokens_revoked isn't a user message, so it won't forward; the assert
        // that matters is the install stays active.
        forwardWebhook: mock(async () => new Response("ok")),
      }),
    );

    await coordinator.handleAppWebhook(
      new Request("https://gateway.example.com/slack/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "event_callback",
          team_id: "T-KEEP",
          event: { type: "tokens_revoked", tokens: { bot: ["B1"] } },
        }),
      }),
    );

    // Install is still active — tokens_revoked is not treated as an uninstall.
    expect((await getSlackInstallByTeamId(appStore, "T-KEEP"))?.id).toBe(
      seeded.id,
    );
  });

  test("handleAppWebhook revokes the org-wide install on an enterprise app_uninstalled event", async () => {
    // A Grid org-wide uninstall arrives stamped with the enterprise id (and often
    // no team id). The org-wide install (keyed on the enterprise id) must be
    // stopped so sibling events stop routing to the dead token.
    const appStore = createPostgresAppInstallationStore();
    const secretStore = makeSecretStore();
    await upsertSlackInstallByTeam(
      appStore,
      secretStore,
      "org-acme",
      "E-GRID", // org-wide install is keyed on the enterprise id (no team id)
      {
        botToken: "xoxb-orgwide",
        enterpriseId: "E-GRID",
        isEnterpriseInstall: true,
      },
    );
    expect(await getSlackEnterpriseInstall(appStore, "E-GRID")).not.toBeNull();

    const coordinator = new SlackConnectionCoordinator(
      makeDeps({
        listSlackConnections: async () => [],
        getAppInstallationStore: () => appStore,
        getSecretStore: () => secretStore,
      }),
    );

    const response = await coordinator.handleAppWebhook(
      new Request("https://gateway.example.com/slack/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "event_callback",
          enterprise_id: "E-GRID",
          event: { type: "app_uninstalled" },
        }),
      }),
    );

    expect(response.status).toBe(200);
    // The org-wide install is stopped (no longer resolvable by the router).
    expect(await getSlackEnterpriseInstall(appStore, "E-GRID")).toBeNull();
  });

  test("app_uninstalled for one Grid workspace does NOT revoke a sibling's own install", async () => {
    // A per-workspace uninstall must stop only that workspace's install — a
    // sibling's separately-installed row (same enterprise) stays active.
    const appStore = createPostgresAppInstallationStore();
    const secretStore = makeSecretStore();
    await upsertSlackInstallByTeam(appStore, secretStore, "org-acme", "T-GONE", {
      botToken: "xoxb-gone",
      enterpriseId: "E-GRID",
    });
    const sibling = await upsertSlackInstallByTeam(
      appStore,
      secretStore,
      "org-acme",
      "T-STAYS",
      { botToken: "xoxb-stays", enterpriseId: "E-GRID" },
    );

    const coordinator = new SlackConnectionCoordinator(
      makeDeps({
        listSlackConnections: async () => [],
        getAppInstallationStore: () => appStore,
        getSecretStore: () => secretStore,
      }),
    );

    await coordinator.handleAppWebhook(
      new Request("https://gateway.example.com/slack/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "event_callback",
          team_id: "T-GONE",
          enterprise_id: "E-GRID",
          event: { type: "app_uninstalled" },
        }),
      }),
    );

    expect(await getSlackInstallByTeamId(appStore, "T-GONE")).toBeNull();
    // The sibling's OWN per-workspace install is untouched.
    const stays = await getSlackInstallByTeamId(appStore, "T-STAYS");
    expect(stays?.id).toBe(sibling.id);
  });

  test("Grid: a DM stamped with a sibling team id routes via the enterprise fallback", async () => {
    // A Slack Enterprise Grid workspace is installed against one team id, but its
    // message.im events arrive stamped with a DIFFERENT sibling workspace's
    // team_id — only the shared enterprise_id links them. The exact team-id
    // lookup misses; routing must fall back to the enterprise id.
    const forwarded: string[] = [];
    const appStore = createPostgresAppInstallationStore();
    const secretStore = makeSecretStore();
    const seeded = await upsertSlackInstallByTeam(
      appStore,
      secretStore,
      "org-acme",
      "T-INSTALL",
      { botToken: "xoxb-grid", enterpriseId: "E-GRID" },
    );
    const coordinator = new SlackConnectionCoordinator(
      makeDeps({
        listSlackConnections: async () => [],
        getAppInstallationStore: () => appStore,
        getSecretStore: () => secretStore,
        forwardWebhook: mock(async (connectionId: string) => {
          forwarded.push(connectionId);
          return new Response("ok");
        }),
      }),
    );

    // Event's team_id is a SIBLING (T-SIBLING), not the install's (T-INSTALL);
    // the shared enterprise id resolves it.
    const response = await coordinator.handleAppWebhook(
      new Request("https://gateway.example.com/slack/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "event_callback",
          team_id: "T-SIBLING",
          enterprise_id: "E-GRID",
          event: { type: "message", channel_type: "im" },
        }),
      }),
    );

    expect(response.status).toBe(200);
    expect(forwarded).toEqual([seeded.id]);
  });

  test("Grid: an enterprise-only interactive payload routes to the org-wide install", async () => {
    const forwarded: Array<{ connectionId: string; body: string }> = [];
    const appStore = createPostgresAppInstallationStore();
    const secretStore = makeSecretStore();
    const seeded = await upsertSlackInstallByTeam(
      appStore,
      secretStore,
      "org-acme",
      "E-GRID",
      {
        botToken: "xoxb-grid-wide",
        enterpriseId: "E-GRID",
        isEnterpriseInstall: true,
      },
    );
    const coordinator = new SlackConnectionCoordinator(
      makeDeps({
        listSlackConnections: async () => [],
        getAppInstallationStore: () => appStore,
        getSecretStore: () => secretStore,
        forwardWebhook: mock(async (connectionId: string, request: Request) => {
          forwarded.push({ connectionId, body: await request.text() });
          return new Response("ok");
        }),
      }),
    );

    // Org-wide Grid block_actions payloads may omit `team` entirely. The
    // enterprise id is still authoritative and must reach the already-selected
    // managed connection instead of the adapter's tokenless OAuth fallback.
    const payload = {
      type: "block_actions",
      team: null,
      enterprise: { id: "E-GRID", name: "Acme Grid" },
      user: { id: "U-ACTOR" },
      actions: [{ action_id: "tool:req-grid:1h", value: "1h" }],
    };
    const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
    const response = await coordinator.handleAppWebhook(
      new Request("https://gateway.example.com/slack/actions", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
      }),
    );

    expect(response.status).toBe(200);
    expect(forwarded).toEqual([{ connectionId: seeded.id, body }]);
  });

  test("Grid: an enterprise-only action routes the newest same-org install alias", async () => {
    const forwarded: string[] = [];
    const appStore = createPostgresAppInstallationStore();
    const secretStore = makeSecretStore();
    await upsertSlackInstallByTeam(
      appStore,
      secretStore,
      "org-acme",
      "T-GRID-HOME",
      {
        botToken: "xoxb-old-alias",
        enterpriseId: "E-GRID",
        isEnterpriseInstall: true,
      },
    );
    const canonical = await upsertSlackInstallByTeam(
      appStore,
      secretStore,
      "org-acme",
      "E-GRID",
      {
        botToken: "xoxb-current-alias",
        enterpriseId: "E-GRID",
        isEnterpriseInstall: true,
      },
    );
    const coordinator = new SlackConnectionCoordinator(
      makeDeps({
        listSlackConnections: async () => [],
        getAppInstallationStore: () => appStore,
        getSecretStore: () => secretStore,
        forwardWebhook: mock(async (connectionId: string) => {
          forwarded.push(connectionId);
          return new Response("ok");
        }),
      }),
    );

    const body = new URLSearchParams({
      payload: JSON.stringify({
        type: "block_actions",
        team: null,
        enterprise: { id: "E-GRID" },
        actions: [{ action_id: "tool:req-grid-alias:1h", value: "1h" }],
      }),
    }).toString();
    const response = await coordinator.handleAppWebhook(
      new Request("https://gateway.example.com/slack/actions", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
      }),
    );

    expect(response.status).toBe(200);
    expect(forwarded).toEqual([canonical.id]);
  });

  test("Grid: the enterprise fallback is exact — a foreign enterprise id misses", async () => {
    // The fallback must not leak across Grids: an install for E-GRID must NOT be
    // returned when resolving a different enterprise id.
    const appStore = createPostgresAppInstallationStore();
    const secretStore = makeSecretStore();
    const seeded = await upsertSlackInstallByTeam(
      appStore,
      secretStore,
      "org-acme",
      "T-INSTALL",
      { botToken: "xoxb-grid", enterpriseId: "E-GRID" },
    );
    expect(await getSlackInstallByEnterpriseId(appStore, "E-GRID")).toMatchObject(
      { id: seeded.id },
    );
    expect(await getSlackInstallByEnterpriseId(appStore, "E-OTHER")).toBeNull();
  });

  test("Grid: enterprise fallback is null when the enterprise has MULTIPLE installs", async () => {
    // A Grid enterprise can host many workspaces, each with its own install
    // (distinct org/bindings). The enterprise id alone can't say which one a
    // sibling-workspace DM belongs to — resolving to an arbitrary install would
    // cross-tenant misroute. So the fallback must return null when 2+ installs
    // share the enterprise, and the coordinator must NOT forward.
    const forwarded: string[] = [];
    const appStore = createPostgresAppInstallationStore();
    const secretStore = makeSecretStore();
    // Two workspaces of one Grid enterprise, each its own install (same seed org
    // to satisfy the connections-projection FK; the ambiguity is on the shared
    // enterprise id, which is what matters — 2 installs, 1 enterprise).
    await upsertSlackInstallByTeam(appStore, secretStore, "org-acme", "T-AAA", {
      botToken: "xoxb-a",
      enterpriseId: "E-GRID",
    });
    await upsertSlackInstallByTeam(appStore, secretStore, "org-acme", "T-BBB", {
      botToken: "xoxb-b",
      enterpriseId: "E-GRID",
    });
    // Store-level: two installs share E-GRID ⇒ ambiguous ⇒ null.
    expect(await getSlackInstallByEnterpriseId(appStore, "E-GRID")).toBeNull();

    // Coordinator: a DM from a third sibling (T-CCC) must NOT be forwarded to
    // either install.
    const coordinator = new SlackConnectionCoordinator(
      makeDeps({
        listSlackConnections: async () => [],
        getAppInstallationStore: () => appStore,
        getSecretStore: () => secretStore,
        forwardWebhook: mock(async (connectionId: string) => {
          forwarded.push(connectionId);
          return new Response("ok");
        }),
      }),
    );
    // The DM matches no install (T-CCC) and the enterprise is ambiguous, so it
    // falls through the install path. Downstream fallbacks (default connection /
    // OAuth chat) aren't stubbed here and may throw — that's fine; the assertion
    // is that it NEVER forwarded to one of the E-GRID installs.
    await coordinator
      .handleAppWebhook(
        new Request("https://gateway.example.com/slack/events", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            type: "event_callback",
            team_id: "T-CCC",
            enterprise_id: "E-GRID",
            event: { type: "message", channel_type: "im" },
          }),
        }),
      )
      .catch(() => undefined);
    expect(forwarded).toEqual([]);
  });

  test("a stopped BYO connection does not preempt an active OAuth installation", async () => {
    const body = JSON.stringify({ team_id: "T888", type: "event_callback" });
    const forwarded: string[] = [];
    const appStore = createPostgresAppInstallationStore();
    const secretStore = makeSecretStore();
    // An active OAuth install exists for the team.
    const seeded = await upsertSlackInstallByTeam(
      appStore,
      secretStore,
      "org-acme",
      "T888",
			{ botToken: "xoxb-T888" },
    );
    const coordinator = new SlackConnectionCoordinator(
      makeDeps({
        // ...alongside a STOPPED BYO connection for the same team. Routing must
        // reach the install, not 503 on the stopped row.
        listSlackConnections: async () => [
					{
						...createSlackConnection("conn-stopped", { teamId: "T888" }),
						status: "stopped",
					},
        ],
        getAppInstallationStore: () => appStore,
        getSecretStore: () => secretStore,
        forwardWebhook: mock(async (connectionId: string) => {
          forwarded.push(connectionId);
          return new Response("ok");
        }),
			}),
    );

    const response = await coordinator.handleAppWebhook(
      new Request("https://gateway.example.com/slack/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
			}),
    );

    expect(response.status).toBe(200);
    expect(forwarded).toEqual([seeded.id]);
  });

  test("resolveAdapterConfig sources app creds from env (requireOAuth)", async () => {
    process.env.SLACK_SIGNING_SECRET = "env-signing";
    process.env.SLACK_CLIENT_ID = "env-client-id";
    process.env.SLACK_CLIENT_SECRET = "env-client-secret";

    const coordinator = new SlackConnectionCoordinator(makeDeps());
    const config = coordinator.resolveAdapterConfig({ requireOAuth: true });

    expect(config).toMatchObject({
      platform: "slack",
      signingSecret: "env-signing",
      clientId: "env-client-id",
      clientSecret: "env-client-secret",
    });
  });

  test("resolveAdapterConfig throws when Slack env is absent", () => {
    const coordinator = new SlackConnectionCoordinator(makeDeps());
    expect(() => coordinator.resolveAdapterConfig()).toThrow(
			/SLACK_SIGNING_SECRET/,
    );
		expect(() =>
			coordinator.resolveAdapterConfig({ requireOAuth: true }),
		).toThrow(/SLACK_SIGNING_SECRET/);
  });

  test("handleAppWebhook prefers an exact team match", async () => {
    const body = JSON.stringify({ team_id: "T123", type: "event_callback" });
    const coordinator = new SlackConnectionCoordinator(
      makeDeps({
        forwardWebhook: mock(async (connectionId: string, request: Request) => {
          return new Response(`${connectionId}:${await request.text()}`);
        }),
        listSlackConnections: async () => [
          createSlackConnection("conn-team", { teamId: "T123" }),
          createSlackConnection("conn-default"),
        ],
			}),
    );

    const response = await coordinator.handleAppWebhook(
      new Request("https://gateway.example.com/slack/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
			}),
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe(`conn-team:${body}`);
  });

  test("handleAppWebhook routes a matched team without any Slack env (BYO)", async () => {
    // Sanity: env-sourcing in resolveAdapterConfig must not affect routing of a
    // webhook that resolves to a concrete connection — that path uses the
    // connection's own adapter, never resolveAdapterConfig. Env is unset here
    // (beforeEach cleared it) and routing must still succeed.
    const body = JSON.stringify({ team_id: "T777", type: "event_callback" });
    const coordinator = new SlackConnectionCoordinator(
      makeDeps({
        forwardWebhook: mock(async (connectionId: string) => {
          return new Response(connectionId);
        }),
        listSlackConnections: async () => [
          createSlackConnection("conn-byo", { teamId: "T777" }),
        ],
			}),
    );

    const response = await coordinator.handleAppWebhook(
      new Request("https://gateway.example.com/slack/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
			}),
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("conn-byo");
  });

  test("handleAppWebhook falls back to the shared preview Slack connection", async () => {
    const body = JSON.stringify({ type: "url_verification" });
    const coordinator = new SlackConnectionCoordinator(
      makeDeps({
        forwardWebhook: mock(async (connectionId: string, request: Request) => {
          return new Response(`${connectionId}:${await request.text()}`);
        }),
        // The shared/hosted connection is the only safe no-team-match default:
        // the explicit previewMode marker (unique per platform) identifies it.
        listSlackConnections: async () => [
          createSlackConnection(
            "conn-default",
            {},
            {},
						{ allowGroups: true, previewMode: true },
          ),
        ],
			}),
    );

    const response = await coordinator.handleAppWebhook(
      new Request("https://gateway.example.com/slack/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
			}),
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe(`conn-default:${body}`);
  });

  test("getDefaultConnection refuses a non-preview tenant connection without a team match", async () => {
    // A plain tenant connection (no previewMode, no teamId) must never be the
    // no-team-match default — forwarding an unmatched-team webhook to it would
    // cross tenants (its own bot token). The fallback must fail closed.
    const coordinator = new SlackConnectionCoordinator(
      makeDeps({
        listSlackConnections: async () => [
          createSlackConnection("conn-tenant"),
        ],
			}),
    );

    expect(await coordinator.getDefaultConnection()).toBeNull();
  });

  test("getDefaultConnection returns the previewMode connection", async () => {
    const coordinator = new SlackConnectionCoordinator(
      makeDeps({
        listSlackConnections: async () => [
          createSlackConnection("conn-tenant", { teamId: "T1" }),
          createSlackConnection(
            "conn-preview",
            { teamId: "T_HOST" },
            {},
            { allowGroups: true, previewMode: true },
          ),
        ],
			}),
    );

    const def = await coordinator.getDefaultConnection();
    expect(def?.id).toBe("conn-preview");
  });

  test("handleAppWebhook sends a welcome DM for team_join events", async () => {
    const post = mock(async () => undefined);
    const openDM = mock(async () => ({ post }));
    const coordinator = new SlackConnectionCoordinator(
      makeDeps({
        getRunningChat: () => ({ openDM }),
        listSlackConnections: async () => [
          createSlackConnection("conn-team", { teamId: "T123" }),
        ],
			}),
    );

    const response = await coordinator.handleAppWebhook(
      new Request("https://gateway.example.com/slack/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "event_callback",
          team_id: "T123",
          event: {
            type: "team_join",
            user: {
              id: "U123",
              profile: { display_name: "Ada" },
            },
          },
        }),
			}),
    );

    expect(response.status).toBe(200);
    expect(openDM).toHaveBeenCalledWith("U123");
    expect(post).toHaveBeenCalledWith(
			"Welcome to Lobu, Ada. Mention me in a channel or send me a DM to start a thread. Use `/lobu help` to see the built-in commands.",
    );
  });

  describe("maybeSendSlackWorkspaceWelcome (first-agent-bound installer DM)", () => {
    const TEAM = "T-WELCOME";

    /** A SlackWebApi stub that records openDm/postMessage calls. */
    function makeWelcomeWeb() {
      const openDm = mock(async () => "D-WELCOME");
      const postMessage = mock(async () => undefined);
      return {
        openDm,
        postMessage,
        conversationMembers: async () => [],
        conversationInfo: async () => ({ name: null, isPrivate: false }),
        usersInfo: async () => ({ isAdmin: false, isOwner: false }),
        revokeToken: async () => true,
        authTest: async () => ({ teamId: TEAM }),
        exchangeOAuthCode: async () => {
          throw new Error("not used");
        },
      };
    }

    /** A secret store whose get() resolves any ref to the installed bot token. */
    function makeResolvingSecretStore() {
      return {
        get: async () => "xoxb-welcome-token",
        put: async (name: string) => `secret://${encodeURIComponent(name)}`,
        delete: async () => undefined,
        list: async () => [],
      } as unknown as ReturnType<Deps["getSecretStore"]>;
    }

    async function seedActiveInstall(installerUserId: string | null) {
      await getDb()`DELETE FROM app_installations WHERE external_tenant_id = ${TEAM}`;
      const metadata: Record<string, unknown> = {
        external_id: `slackinst-${TEAM}`,
        config: { platform: "slack", botToken: "secret://installations/x/botToken" },
      };
      if (installerUserId) metadata.installer_user_id = installerUserId;
      await getDb()`
        INSERT INTO app_installations
          (organization_id, provider, provider_instance, provider_app_id,
           external_tenant_id, status, metadata)
        VALUES
          ('org-acme', 'slack', 'cloud', 'cloud', ${TEAM}, 'active',
           ${getDb().json(metadata)})
      `;
    }

    afterEach(async () => {
      await getDb()`DELETE FROM app_installations WHERE external_tenant_id = ${TEAM}`;
    });

    test("fires exactly once on the first binding, then never again", async () => {
      await seedActiveInstall("U-INSTALLER");
      const secretStore = makeResolvingSecretStore();

      // First binding → one welcome DM to the installer.
      const web1 = makeWelcomeWeb();
      await maybeSendSlackWorkspaceWelcome({
        teamId: TEAM,
        secretStore,
        web: web1,
      });
      expect(web1.openDm).toHaveBeenCalledTimes(1);
      expect(web1.openDm.mock.calls[0]?.[0]).toBe("xoxb-welcome-token");
      expect(web1.openDm.mock.calls[0]?.[1]).toBe("U-INSTALLER");
      expect(web1.postMessage).toHaveBeenCalledTimes(1);
      expect(web1.postMessage.mock.calls[0]?.[1]).toBe("D-WELCOME");

      // Second binding → the persisted welcome_dm_sent marker is already set, so
      // NO second DM (multi-replica-safe at-most-once).
      const web2 = makeWelcomeWeb();
      await maybeSendSlackWorkspaceWelcome({
        teamId: TEAM,
        secretStore,
        web: web2,
      });
      expect(web2.openDm).not.toHaveBeenCalled();
      expect(web2.postMessage).not.toHaveBeenCalled();
    });

    test("does not send for an unclaimed (non-active) workspace", async () => {
      // A pending (unclaimed) install has installer id but is not active — the
      // three preconditions are not all met, so no DM.
      await getDb()`DELETE FROM app_installations WHERE external_tenant_id = ${TEAM}`;
      await getDb()`
        INSERT INTO app_installations
          (organization_id, provider, provider_instance, provider_app_id,
           external_tenant_id, status, metadata)
        VALUES
          (NULL, 'slack', 'cloud', 'cloud', ${TEAM}, 'pending',
           ${getDb().json({ installer_user_id: "U-INSTALLER" })})
      `;
      const web = makeWelcomeWeb();
      await maybeSendSlackWorkspaceWelcome({
        teamId: TEAM,
        secretStore: makeResolvingSecretStore(),
        web,
      });
      expect(web.openDm).not.toHaveBeenCalled();
      expect(web.postMessage).not.toHaveBeenCalled();
    });

    test("does not send when the install has no recorded installer id", async () => {
      await seedActiveInstall(null);
      const web = makeWelcomeWeb();
      await maybeSendSlackWorkspaceWelcome({
        teamId: TEAM,
        secretStore: makeResolvingSecretStore(),
        web,
      });
      expect(web.openDm).not.toHaveBeenCalled();
      expect(web.postMessage).not.toHaveBeenCalled();
    });
  });
});
