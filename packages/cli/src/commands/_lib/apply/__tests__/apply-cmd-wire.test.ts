/**
 * End-to-end wire coverage for the "undeclared means unmanaged" rule.
 *
 * Every other apply test stubs `ctx.client`, so it proves what the command
 * *intends* to send. This one drives the whole path — a real `lobu.config.ts`
 * on disk, real config loading, diffing, and `ApplyClient` — and asserts on the
 * JSON that actually leaves the process. Only `fetch` is stubbed.
 *
 * The regression it guards: a feed the config declares without a `schedule`
 * used to reach the wire as `schedule: null`, clearing a cron the config had
 * never been told about.
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import * as context from "../../../../internal/context.js";
import * as credentials from "../../../../internal/credentials.js";
import { applyCommand } from "../apply-cmd.js";

const tempDirs: string[] = [];
const originalWrite = process.stdout.write.bind(process.stdout);

beforeEach(() => {
  spyOn(process.stdout, "write").mockImplementation(() => true);
  spyOn(context, "resolveContext").mockResolvedValue({
    name: "prod",
    url: "https://app.lobu.ai/api/v1",
    source: "config",
  });
  spyOn(credentials, "getToken").mockResolvedValue("tok");
  spyOn(context, "getActiveOrg").mockResolvedValue("acme");
  spyOn(context, "loadContextConfig").mockResolvedValue({
    currentContext: "prod",
    contexts: { prod: { url: "https://app.lobu.ai/api/v1" } },
  });
});

afterEach(() => {
  mock.restore();
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
  process.stdout.write = originalWrite;
});

// Fixtures live next to this test so the config bundle's externalized
// `@lobu/cli/config` import resolves from node_modules.
function mkProject(config: string): string {
  const dir = mkdtempSync(join(import.meta.dir, "wire-fixture-"));
  tempDirs.push(dir);
  writeFileSync(join(dir, "lobu.config.ts"), config);
  mkdirSync(join(dir, "agents", "triage"), { recursive: true });
  return dir;
}

const REMOTE_CONNECTION = {
  id: 42,
  slug: "gmail-main",
  connector_key: "google.gmail",
  name: "gmail-main",
  config: { label: "INBOX" },
};

/** A feed whose cron was set in the UI, not in any config. */
const REMOTE_FEED = {
  id: 367,
  connection_id: 42,
  feed_key: "threads",
  display_name: "threads",
  status: "active",
  schedule: "9,39 * * * *",
  config: { lookback_days: 7 },
};

interface WireCall {
  url: string;
  body: Record<string, unknown>;
}

function makeFetch(
  remoteFeeds = [REMOTE_FEED],
  remoteConnection: typeof REMOTE_CONNECTION & {
    auth_profile_slug?: string;
    app_auth_profile_slug?: string;
    device_worker_id?: string;
  } = REMOTE_CONNECTION,
  remoteEntityTypes: Record<string, unknown>[] = []
) {
  const calls: WireCall[] = [];

  const json = (payload: unknown) =>
    new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

  const fetchStub = async (
    url: string | URL | Request,
    init?: RequestInit
  ): Promise<Response> => {
    const urlStr = String(url);
    const method = (init?.method ?? "GET").toUpperCase();
    let body: Record<string, unknown> = {};
    if (typeof init?.body === "string" && init.body.length > 0) {
      try {
        body = JSON.parse(init.body) as Record<string, unknown>;
      } catch {
        body = {};
      }
    }
    if (method !== "GET") calls.push({ url: urlStr, body });

    if (urlStr.includes("/oauth/userinfo")) {
      return json({
        sub: "u1",
        organizations: [{ id: "org_1", slug: "acme", name: "Acme" }],
      });
    }
    if (urlStr.includes("/manage_catalog")) {
      return json({
        installed: {
          connectors: {
            items: [
              {
                id: "google.gmail",
                name: "Gmail",
                detail: { installed: true, connector_definition_id: 7 },
              },
            ],
          },
        },
      });
    }
    if (urlStr.includes("/manage_feeds")) {
      if (body.action === "list_feeds") {
        const offset = Number(body.offset ?? 0);
        const limit = Number(body.limit ?? 500);
        return json({
          feeds: remoteFeeds.slice(offset, offset + limit),
          has_more: offset + limit < remoteFeeds.length,
        });
      }
      return json({ feed: REMOTE_FEED });
    }
    if (urlStr.includes("/manage_connections")) {
      if (body.action === "update") {
        return json({ connection: remoteConnection });
      }
      return json({ connections: [remoteConnection] });
    }
    if (urlStr.includes("/manage_entity_schema")) {
      return json({
        entity_types: remoteEntityTypes,
        relationship_types: [],
      });
    }
    if (urlStr.includes("/manage_automations"))
      return json({ automations: [] });
    if (urlStr.includes("/manage_auth_profiles")) {
      return json({ auth_profiles: [] });
    }
    if (urlStr.includes("/agents")) return json({ agents: [] });
    return json({ success: true });
  };

  return { fetchStub: fetchStub as typeof fetch, calls };
}

function feedWrites(calls: WireCall[]): Record<string, unknown>[] {
  return calls
    .filter((c) => c.url.includes("/manage_feeds"))
    .map((c) => c.body)
    .filter((b) => b.action === "update_feed" || b.action === "create_feed");
}

function connectionWrites(calls: WireCall[]): Record<string, unknown>[] {
  return calls
    .filter((c) => c.url.includes("/manage_connections"))
    .map((c) => c.body)
    .filter((b) => b.action === "update");
}

function configWithFeed(feedLiteral: string, connectionExtra = ""): string {
  return `import { defineAgent, defineConfig, defineConnection } from "@lobu/cli/config";
export default defineConfig({
  agents: [defineAgent({ id: "triage", name: "Triage", dir: "./agents/triage" })],
  connections: [
    defineConnection({
      slug: "gmail-main",
      connector: "google.gmail",${connectionExtra}
      feeds: [${feedLiteral}],
    }),
  ],
});
`;
}

async function runApply(
  dir: string,
  fetchImpl: typeof fetch,
  only?: "agents" | "memory"
) {
  await applyCommand({
    cwd: dir,
    yes: true,
    url: "https://app.lobu.ai",
    org: "acme",
    fetchImpl,
    ...(only ? { only } : {}),
  });
}

describe("apply wire payloads: undeclared fields are never sent", () => {
  test.each([
    ["runtime update", "", "", "update", true],
    [
      "new version inheriting skills",
      ', name: "Renamed"',
      "",
      "create_version",
      true,
    ],
    ["explicit skill clearing", "", ", skills: []", "create_version", true],
    ["fresh create", "", "", "create", false],
  ] as const)("Automation %s preserves omission and sends explicit clearing", async (_label, name, skills, action, exists) => {
    const dir =
      mkProject(`import { defineConfig, defineAgent, defineAutomation } from "@lobu/cli/config";
export default defineConfig({
  agents: [defineAgent({ id: "triage", name: "Triage" })],
  automations: [defineAutomation({ slug: "digest", agent: "triage", prompt: "Summarize arrivals", tags: ["updated"]${name}${skills} })],
});`);
    const { fetchStub } = makeFetch();
    const writes: Record<string, unknown>[] = [];
    let remoteExists = exists;
    const remote = {
      automation_id: "71",
      slug: "digest",
      name: "Digest",
      managed_agent_id: "triage",
      prompt: "Summarize arrivals",
      tags: ["old"],
      skills: exists
        ? [{ name: "rubric", content: "Keep these frozen instructions." }]
        : [],
    };
    const fetchAutomation = (async (url, init) => {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      if (String(url).includes("/automations?")) {
        return Response.json({ automations: remoteExists ? [remote] : [] });
      }
      if (String(url).includes("/manage_automations")) {
        writes.push(body);
        remoteExists = true;
        for (const key of ["tags", "name", "skills"] as const) {
          if (body[key] !== undefined)
            Object.assign(remote, { [key]: body[key] });
        }
        return Response.json({
          action: body.action,
          automation_id: "71",
          version: 2,
          status: "active",
        });
      }
      return fetchStub(url, init);
    }) as typeof fetch;
    await runApply(dir, fetchAutomation);
    expect(writes.map((body) => body.action)).toContain(action);
    expect(writes.filter((body) => body.action === "create")).toHaveLength(
      exists ? 0 : 1
    );
    const versionWrites = writes.filter(
      (body) => body.action === "create_version"
    );
    if (skills) {
      expect(versionWrites).toHaveLength(1);
      expect(versionWrites[0]?.skills).toEqual([]);
    } else {
      expect(versionWrites).toHaveLength(name ? 1 : 0);
      for (const body of writes) expect(body).not.toHaveProperty("skills");
    }
    expect(remote.skills).toEqual(
      skills || !exists
        ? []
        : [{ name: "rubric", content: "Keep these frozen instructions." }]
    );
    writes.length = 0;
    await runApply(dir, fetchAutomation);
    expect(writes).toEqual([]);
  });

  test("re-saves an Automation whose frozen skill copy the library flags outdated or missing", async () => {
    const dir =
      mkProject(`import { defineConfig, defineAgent, defineAutomation } from "@lobu/cli/config";
export default defineConfig({
  agents: [defineAgent({ id: "triage", name: "Triage" })],
  automations: [defineAutomation({ slug: "digest", agent: "triage", name: "Digest", prompt: "Summarize arrivals", skills: ["rubric", "style"] })],
});`);
    const { fetchStub } = makeFetch();
    const writes: Record<string, unknown>[] = [];
    // The server's list flags each frozen copy against the library; a re-save
    // re-freezes the current bodies and clears the flags.
    let flags = [
      { outdated: true, missing: false },
      { outdated: false, missing: false },
    ];
    const fetchAutomation = (async (url, init) => {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      if (String(url).includes("/automations?")) {
        return Response.json({
          automations: [
            {
              automation_id: "71",
              slug: "digest",
              name: "Digest",
              managed_agent_id: "triage",
              prompt: "Summarize arrivals",
              skills: ["rubric", "style"].map((name, i) => ({
                name,
                content: "frozen",
                ...flags[i],
              })),
            },
          ],
        });
      }
      if (String(url).includes("/manage_automations")) {
        writes.push(body);
        flags = flags.map(() => ({ outdated: false, missing: false }));
        return Response.json({
          action: body.action,
          automation_id: "71",
          version: 2,
          status: "active",
        });
      }
      return fetchStub(url, init);
    }) as typeof fetch;
    await runApply(dir, fetchAutomation);
    expect(writes).toEqual([
      expect.objectContaining({
        action: "create_version",
        skills: ["rubric", "style"],
      }),
    ]);
    writes.length = 0;
    await runApply(dir, fetchAutomation);
    expect(writes).toEqual([]);

    flags = [
      { outdated: false, missing: false },
      { outdated: false, missing: true },
    ];
    await runApply(dir, fetchAutomation);
    expect(writes).toEqual([
      expect.objectContaining({
        action: "create_version",
        skills: ["rubric", "style"],
      }),
    ]);
  });

  test("authored connector updates carry the catalog version through the shared source-update action", async () => {
    const dir =
      mkProject(`import { defineConfig, connectorFromFile } from "@lobu/cli/config";
export default defineConfig({ agents: [], connectors: [connectorFromFile("./fixture.connector.ts")] });`);
    writeFileSync(
      join(dir, "fixture.connector.ts"),
      `export default class Fixture {
      definition = { key: "zz.applyfixture", name: "Fixture", version: "2.0.0" };
      async execute() { return { success: true }; }
    }`
    );
    const { fetchStub, calls } = makeFetch();
    let version = "1.0.0";
    const connectorCalls: Record<string, unknown>[] = [];
    const fetchConnector = (async (url, init) => {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      if (String(url).includes("/manage_catalog"))
        return Response.json({
          installed: {
            connectors: {
              items: [
                {
                  id: "zz.applyfixture",
                  name: "Fixture",
                  detail: { installed: true, version },
                },
              ],
            },
          },
        });
      if (
        String(url).includes("/manage_connections") &&
        body.action === "update_connector_source"
      ) {
        connectorCalls.push(body);
        version = "2.0.0";
        return Response.json({
          success: true,
          connector_key: "zz.applyfixture",
          version,
        });
      }
      return fetchStub(url, init);
    }) as typeof fetch;
    await runApply(dir, fetchConnector);
    expect(connectorCalls).toHaveLength(1);
    expect(connectorCalls[0]).toMatchObject({
      connector_key: "zz.applyfixture",
      expected_version: "1.0.0",
      source_code: expect.stringContaining('version: "2.0.0"'),
    });
    expect(calls.some((call) => call.body.action === "install_connector")).toBe(
      false
    );
  });

  test.each([
    [
      "a class",
      `export default class Fixture {
      definition = { key: "zz.applyfixture", name: "Fixture", version: "1.0.0" };
      async execute() { return { success: true }; }
    }`,
    ],
    [
      // No \`definition = {\` literal: only the server's answer reveals the key.
      "defineConnector",
      `import { defineConnector } from "@lobu/connector-sdk";
export default defineConnector({ key: "zz.applyfixture", name: "Fixture", version: "1.0.0" });`,
    ],
  ])("prune uninstalls the last local connector once the config drops it (%s)", async (_label, source) => {
    const config = (connectors: string) =>
      `import { defineConfig, connectorFromFile } from "@lobu/cli/config";
export default defineConfig({ agents: [], prune: true, connectors: [${connectors}] });`;
    const dir = mkProject(
      config(`connectorFromFile("./fixture.connector.ts")`)
    );
    writeFileSync(join(dir, "fixture.connector.ts"), source);
    const { fetchStub } = makeFetch();
    let installed = false;
    let manifest: unknown;
    const fetchConnector = (async (url, init) => {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      if (String(url).includes("/manage_catalog"))
        return Response.json({
          installed: {
            connectors: {
              items: installed
                ? [
                    {
                      id: "zz.applyfixture",
                      name: "Fixture",
                      detail: {
                        installed: true,
                        connector_definition_id: 11,
                        version: "1.0.0",
                      },
                    },
                  ]
                : [],
            },
          },
        });
      if (String(url).endsWith("/deployments/latest"))
        return Response.json({ deployment: manifest ? { manifest } : null });
      if (String(url).endsWith("/deployments")) manifest = body.manifest;
      if (body.action === "install_connector") {
        installed = true;
        return Response.json({
          installed: true,
          connector_key: "zz.applyfixture",
          version: "1.0.0",
        });
      }
      if (body.action === "uninstall_connector") {
        expect(body.connector_key).toBe("zz.applyfixture");
        installed = false;
        return Response.json({ success: true });
      }
      if (String(url).includes("/manage_connections"))
        return Response.json({ connections: [] });
      return fetchStub(url, init);
    }) as typeof fetch;

    await runApply(dir, fetchConnector);
    expect(installed).toBe(true);
    writeFileSync(join(dir, "lobu.config.ts"), config(""));
    await runApply(dir, fetchConnector);
    expect(installed).toBe(false);
  });

  test("a persona edit leaves undeclared model fallbacks unmanaged", async () => {
    const dir = mkProject(configWithFeed(`{ feed: "threads" }`));
    writeFileSync(join(dir, "agents", "triage", "SOUL.md"), "Updated persona");
    const { fetchStub, calls } = makeFetch();
    const fetchExistingAgent = (async (url, init) => {
      if ((init?.method ?? "GET") === "GET") {
        if (String(url).endsWith("/agents")) {
          return Response.json({
            agents: [{ agentId: "triage", name: "Triage" }],
          });
        }
        if (String(url).endsWith("/agents/triage")) {
          return Response.json({
            name: "Triage",
            settings: {
              soulMd: "Old persona",
              models: ["synthetic/primary", "synthetic/fallback"],
            },
          });
        }
      }
      return fetchStub(url, init);
    }) as typeof fetch;
    await runApply(dir, fetchExistingAgent, "agents");
    const writes = calls.filter((call) =>
      call.url.endsWith("/agents/triage/config")
    );
    expect(writes).toHaveLength(1);
    expect(writes[0]?.body).toEqual({ soulMd: "Updated persona" });
  });

  test("explicit empty agent settings clear stored values and reapply without drift", async () => {
    const dir =
      mkProject(`import { defineConfig, defineAgent } from "@lobu/cli/config";
export default defineConfig({ agents: [defineAgent({
  id: "triage", name: "Triage", providers: [], skills: [],
  network: { allowed: [], denied: [] }, nixPackages: [],
})] });`);
    for (const filename of ["SOUL.md", "IDENTITY.md", "USER.md"]) {
      writeFileSync(join(dir, "agents", "triage", filename), " \n");
    }
    const remote: Record<string, unknown> = {
      models: ["synthetic/primary", "synthetic/fallback"],
      networkConfig: {
        allowedDomains: ["example.com"],
        deniedDomains: ["blocked.example.com"],
      },
      nixConfig: { packages: ["ffmpeg"] },
      soulMd: "Old soul",
      identityMd: "Old identity",
      userMd: "Old user",
    };
    const { fetchStub, calls } = makeFetch();
    const fetchExistingAgent = (async (url, init) => {
      const urlString = String(url);
      if ((init?.method ?? "GET") === "GET") {
        if (urlString.endsWith("/agents")) {
          return Response.json({
            agents: [{ agentId: "triage", name: "Triage" }],
          });
        }
        if (urlString.endsWith("/agents/triage"))
          return Response.json({ name: "Triage", settings: remote });
      } else if (urlString.endsWith("/agents/triage/config")) {
        Object.assign(remote, JSON.parse(String(init?.body)));
      }
      return fetchStub(url, init);
    }) as typeof fetch;
    await runApply(dir, fetchExistingAgent, "agents");
    const writes = calls.filter((call) =>
      call.url.endsWith("/agents/triage/config")
    );
    expect(writes.map((write) => write.body)).toEqual([
      {
        models: [],
        networkConfig: { allowedDomains: [], deniedDomains: [] },
        nixConfig: { packages: [] },
        soulMd: "",
        identityMd: "",
        userMd: "",
      },
    ]);
    calls.length = 0;
    await runApply(dir, fetchExistingAgent, "agents");
    expect(
      calls.filter((call) => call.url.endsWith("/agents/triage/config"))
    ).toEqual([]);
  });

  test.each([
    "original-first",
    "duplicate-first",
    "across-pages",
  ])("refuses ambiguous feed matching before any write (%s)", async (order) => {
    const dir = mkProject(
      configWithFeed(
        `{ feed: "threads", config: { lookback_days: 30 } }`,
        `name: "Work Gmail",`
      )
    );
    const duplicate = {
      ...REMOTE_FEED,
      id: 368,
      config: { lookback_days: 90 },
    };
    const feeds =
      order === "duplicate-first"
        ? [duplicate, REMOTE_FEED]
        : [REMOTE_FEED, duplicate];
    if (order === "across-pages") {
      feeds.splice(
        1,
        0,
        ...Array.from({ length: 499 }, (_, i) => ({
          ...REMOTE_FEED,
          id: 1000 + i,
          feed_key: `synthetic-other-feed-${i}`,
        }))
      );
    }
    const { fetchStub, calls } = makeFetch(feeds);
    await expect(runApply(dir, fetchStub)).rejects.toThrow(
      /multiple feeds.*threads.*gmail-main/i
    );
    expect(
      calls.filter(
        (call) =>
          ![
            "list",
            "list_installed",
            "list_feeds",
            "list_auth_profiles",
          ].includes(String(call.body.action))
      )
    ).toEqual([]);
  });

  test("an update triggered by another field never carries an undeclared schedule", async () => {
    // `name` differs from the remote display_name, so an update_feed IS sent —
    // without this the assertion below would pass vacuously.
    const dir = mkProject(
      configWithFeed(`{ feed: "threads", name: "Inbox threads" }`)
    );
    const { fetchStub, calls } = makeFetch();

    await runApply(dir, fetchStub);

    const writes = feedWrites(calls);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      action: "update_feed",
      feed_id: 367,
      display_name: "Inbox threads",
    });
    expect(writes[0]).not.toHaveProperty("schedule");
    expect(writes[0]).not.toHaveProperty("config");
    expect(writes[0]).not.toHaveProperty("replace_config");
  });

  test("a feed that declares nothing the remote lacks sends no write at all", async () => {
    const dir = mkProject(configWithFeed(`{ feed: "threads" }`));
    const { fetchStub, calls } = makeFetch();

    await runApply(dir, fetchStub);

    expect(feedWrites(calls)).toEqual([]);
  });

  test("`schedule: null` is an explicit clear and does reach the wire", async () => {
    const dir = mkProject(
      configWithFeed(`{ feed: "threads", schedule: null }`)
    );
    const { fetchStub, calls } = makeFetch();

    await runApply(dir, fetchStub);

    const writes = feedWrites(calls);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      action: "update_feed",
      feed_id: 367,
      schedule: null,
    });
  });

  test("a declared cron reaches the wire verbatim", async () => {
    const dir = mkProject(
      configWithFeed(`{ feed: "threads", schedule: "*/15 * * * *" }`)
    );
    const { fetchStub, calls } = makeFetch();

    await runApply(dir, fetchStub);

    const writes = feedWrites(calls);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      action: "update_feed",
      feed_id: 367,
      schedule: "*/15 * * * *",
    });
  });

  test("a declared feed config replaces the remote one, and only then", async () => {
    const dir = mkProject(
      configWithFeed(`{ feed: "threads", config: { lookback_days: 30 } }`)
    );
    const { fetchStub, calls } = makeFetch();

    await runApply(dir, fetchStub);

    const writes = feedWrites(calls);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      action: "update_feed",
      config: { lookback_days: 30 },
      replace_config: true,
    });
    expect(writes[0]).not.toHaveProperty("schedule");
  });

  test("a name update preserves undeclared connection settings, auth and device pins", async () => {
    // The remote connection's name is "gmail-main"; declaring a different one
    // forces an update_connection so the assertion is not vacuous.
    const dir = mkProject(
      configWithFeed(`{ feed: "threads" }`, `\n      name: "Gmail (work)",`)
    );
    const { fetchStub, calls } = makeFetch(undefined, {
      ...REMOTE_CONNECTION,
      auth_profile_slug: "saved-account",
      app_auth_profile_slug: "saved-app",
      device_worker_id: "00000000-0000-4000-8000-000000000021",
    });

    await runApply(dir, fetchStub);

    const writes = connectionWrites(calls);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      action: "update",
      connection_id: 42,
      display_name: "Gmail (work)",
    });
    expect(writes[0]).not.toHaveProperty("config");
    expect(writes[0]).not.toHaveProperty("replace_config");
    expect(writes[0]).not.toHaveProperty("auth_profile_slug");
    expect(writes[0]).not.toHaveProperty("app_auth_profile_slug");
    expect(writes[0]).not.toHaveProperty("device_worker_id");
  });
});

describe("apply wire payloads: entity type display fields", () => {
  const config = `import { defineAgent, defineConfig, defineEntityType } from "@lobu/cli/config";
export default defineConfig({
  agents: [defineAgent({ id: "triage", name: "Triage", dir: "./agents/triage" })],
  entities: [defineEntityType({ key: "deal", name: "Deal", icon: "💼" })],
});
`;
  const liveDeal = (icon: string) => ({
    id: 9,
    slug: "deal",
    name: "Deal",
    icon,
    color: "#123456",
    metadata_schema: { type: "object", properties: {} },
    organization_id: "org_1",
  });
  const entityWrites = (calls: WireCall[]) =>
    calls
      .filter((c) => c.url.endsWith("/manage_entity_schema"))
      .map((c) => c.body)
      .filter((b) => b.action === "create" || b.action === "update");

  test("a declared icon that differs from live is sent; the undeclared color is not", async () => {
    const dir = mkProject(config);
    const { fetchStub, calls } = makeFetch([], REMOTE_CONNECTION, [
      liveDeal("📁"),
    ]);
    await runApply(dir, fetchStub, "memory");
    const writes = entityWrites(calls);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ slug: "deal", icon: "💼" });
    expect(writes[0]).not.toHaveProperty("color");
  });

  test("a declared empty color clears the live one", async () => {
    const dir = mkProject(
      config.replace('icon: "💼"', 'icon: "💼", color: ""')
    );
    const { fetchStub, calls } = makeFetch([], REMOTE_CONNECTION, [
      liveDeal("💼"),
    ]);
    await runApply(dir, fetchStub, "memory");
    const writes = entityWrites(calls);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ slug: "deal", color: "" });
  });

  test("a declared icon equal to live sends nothing", async () => {
    const dir = mkProject(config);
    const { fetchStub, calls } = makeFetch([], REMOTE_CONNECTION, [
      liveDeal("💼"),
    ]);
    await runApply(dir, fetchStub, "memory");
    expect(entityWrites(calls)).toEqual([]);
  });
});

describe("apply wire payloads: backing.recordKey", () => {
  const sql = "SELECT id, name FROM places";
  const config = (recordKey: string | undefined, prune = false) => {
    const key =
      recordKey === undefined
        ? ""
        : `, recordKey: ${JSON.stringify(recordKey)}`;
    return `import { defineAgent, defineConfig, defineEntityType } from "@lobu/cli/config";
export default defineConfig({
  ${prune ? "prune: true," : ""}
  agents: [defineAgent({ id: "triage", name: "Triage", dir: "./agents/triage" })],
  entities: [defineEntityType({
    key: "place",
    name: "Place",
    backing: { sql: ${JSON.stringify(sql)}, connection: "warehouse"${key} },
  })],
});
`;
  };
  const livePlace = (key?: string) => ({
    id: 4,
    slug: "place",
    name: "Place",
    organization_id: "org_1",
    backing_sql: sql,
    backing_source: "warehouse",
    metadata_schema: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
      "x-other": true,
      ...(key ? { "x-lobu-record-key": key } : {}),
    },
  });
  const entityWrites = (calls: WireCall[]) =>
    calls
      .filter((c) => c.url.includes("/manage_entity_schema"))
      .map((c) => c.body)
      .filter((b) => b.action === "create" || b.action === "update");

  test("create sends the record key and backing in one call", async () => {
    const dir = mkProject(config("id"));
    const { fetchStub, calls } = makeFetch();
    await runApply(dir, fetchStub, "memory");
    const writes = entityWrites(calls);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      action: "create",
      slug: "place",
      backing: { sql, connection: "warehouse" },
      metadata_schema: { "x-lobu-record-key": "id", type: "object" },
    });
  });

  test("an update sets the key and keeps live properties and other extensions", async () => {
    const dir = mkProject(config("id"));
    const { fetchStub, calls } = makeFetch([], REMOTE_CONNECTION, [
      livePlace("slug"),
    ]);
    await runApply(dir, fetchStub, "memory");
    const writes = entityWrites(calls);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      action: "update",
      metadata_schema: {
        "x-lobu-record-key": "id",
        "x-other": true,
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
      },
      backing: { sql, connection: "warehouse" },
    });
  });

  test("a key that already matches sends nothing", async () => {
    const dir = mkProject(config("id"));
    const { fetchStub, calls } = makeFetch([], REMOTE_CONNECTION, [
      livePlace("id"),
    ]);
    await runApply(dir, fetchStub, "memory");
    expect(entityWrites(calls)).toEqual([]);
  });

  test("omitting the key under prune does not clear a live key", async () => {
    const dir = mkProject(
      config(undefined, true).replace('name: "Place"', 'name: "Places"')
    );
    const { fetchStub, calls } = makeFetch([], REMOTE_CONNECTION, [
      livePlace("id"),
    ]);
    await runApply(dir, fetchStub, "memory");
    const writes = entityWrites(calls);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      action: "update",
      name: "Places",
      metadata_schema: { "x-lobu-record-key": "id", "x-other": true },
    });
  });

  test("a name change that does not rebuild the schema leaves the live key untouched", async () => {
    const dir = mkProject(
      config(undefined).replace('name: "Place"', 'name: "Places"')
    );
    const { fetchStub, calls } = makeFetch([], REMOTE_CONNECTION, [
      livePlace("id"),
    ]);
    await runApply(dir, fetchStub, "memory");
    const writes = entityWrites(calls);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ action: "update", name: "Places" });
    expect(writes[0]).not.toHaveProperty("metadata_schema");
  });
});

describe("apply --only scopes provider keys to the agents family", () => {
  function configWithProviderKey(withEntity: boolean): string {
    return `import { defineAgent, defineConfig, defineEntityType } from "@lobu/cli/config";
export default defineConfig({
  agents: [
    defineAgent({
      id: "triage",
      name: "Triage",
      dir: "./agents/triage",
      providers: [{ id: "synthetic-provider", model: "synthetic-model", key: "synthetic-key" }],
    }),
  ],
  entities: [${withEntity ? `defineEntityType({ key: "synthetic_thing" })` : ""}],
});
`;
  }

  function providerWrites(calls: WireCall[]): WireCall[] {
    return calls.filter((c) => c.url.includes("/inference-providers"));
  }

  test.each([
    ["an all-noop plan", false],
    ["a plan with memory work", true],
  ])("`--only memory` never pushes a provider key (%s)", async (_label, withEntity) => {
    const dir = mkProject(configWithProviderKey(withEntity));
    const { fetchStub, calls } = makeFetch([]);
    await runApply(dir, fetchStub, "memory");
    expect(providerWrites(calls)).toEqual([]);
    const entityCreates = calls
      .filter((c) => c.url.endsWith("/manage_entity_schema"))
      .map((c) => c.body)
      .filter((body) => body.action === "create");
    expect(entityCreates).toEqual(
      withEntity
        ? [
            expect.objectContaining({
              schema_type: "entity_type",
              slug: "synthetic-thing",
            }),
          ]
        : []
    );
  });

  test.each([
    ["--only agents", "agents" as const],
    ["a full apply", undefined],
  ])("%s still pushes the declared provider key", async (_label, only) => {
    const dir = mkProject(configWithProviderKey(false));
    const { fetchStub, calls } = makeFetch([]);
    await runApply(dir, fetchStub, only);
    expect(providerWrites(calls)).toEqual([
      {
        url: "https://app.lobu.ai/api/acme/agents/inference-providers/synthetic-provider/key",
        body: { value: "synthetic-key" },
      },
    ]);
  });

  test.each([
    ["--only agents", "agents" as const],
    ["a full apply", undefined],
  ])("%s still rotates a key on an all-noop plan", async (_label, only) => {
    const dir = mkProject(configWithProviderKey(false));
    const { fetchStub, calls } = makeFetch([]);
    const fetchExistingAgent = (async (url, init) => {
      if (init?.method === "GET") {
        if (String(url).endsWith("/agents")) {
          return Response.json({
            agents: [{ agentId: "triage", name: "Triage" }],
          });
        }
        if (String(url).endsWith("/agents/triage")) {
          return Response.json({
            name: "Triage",
            settings: {
              models: ["synthetic-provider/synthetic-model"],
            },
          });
        }
      }
      return fetchStub(url, init);
    }) as typeof fetch;
    await runApply(dir, fetchExistingAgent, only);
    expect(providerWrites(calls)).toEqual([
      {
        url: "https://app.lobu.ai/api/acme/agents/inference-providers/synthetic-provider/key",
        body: { value: "synthetic-key" },
      },
    ]);
    expect(
      calls.find((c) => c.url.endsWith("/deployments"))?.body.counts
    ).toMatchObject({ create: 0, update: 0, delete: 0 });
  });

  test("a system type write merges the live event kinds instead of replacing them", async () => {
    const dir =
      mkProject(`import { defineConfig, defineEntityType } from "@lobu/cli/config";
export default defineConfig({
  agents: [],
  entities: [
    defineEntityType({
      key: "$member",
      eventKinds: { "product.issue": { description: "Report a bug." } },
    }),
  ],
});`);
    // The list also returns other orgs' `$member` rows. This one has no org id
    // (a public row) and comes FIRST, so a slug-only re-read would merge it and
    // drop the owning org's kinds.
    const foreignMember = {
      id: 99,
      slug: "$member",
      name: "Member",
      event_kinds: { fact: { description: "Foreign fact." } },
    };
    const remoteMember = {
      id: 4,
      slug: "$member",
      name: "Member",
      organization_id: "org_1",
      event_kinds: {
        fact: { description: "A fact." },
        observation: { description: "Platform observation." },
      },
    };
    const { fetchStub, calls } = makeFetch([], REMOTE_CONNECTION, [
      foreignMember,
      remoteMember,
    ]);
    await runApply(dir, fetchStub);
    const write = calls.find(
      (c) =>
        c.url.includes("/manage_entity_schema") &&
        c.body.schema_type === "entity_type" &&
        c.body.slug === "$member" &&
        (c.body.action === "update" || c.body.action === "create")
    );
    expect(write?.body.event_kinds).toEqual({
      fact: { description: "A fact." },
      observation: { description: "Platform observation." },
      "product.issue": { description: "Report a bug." },
    });
  });
});

describe("apply policies declared in lobu.config", () => {
  const POLICIES = `[
    { key: "search-budget", kind: "usage_limit", targets: [{ operation: "parallel::search" }, { operation: "exa::search" }],
      maxCalls: 30, window: { calendar: "day", timezone: "Europe/London" }, per: "pooled", onExceed: "block", keepCallHistory: false },
    { key: "ask-before-export", kind: "rule", connector: "hubspot", operation: "export_contacts", mode: "ask", note: "Exports need a human." },
    { key: "no-secrets-out", kind: "message_rule", hook: "reply_out", mode: "block", when: [{ scan: "secrets", field: "" }] },
    { key: "ask-delete-types", kind: "schema_rule", action: "delete_type", mode: "ask" },
  ]`;
  const config = (extra = "", policies = POLICIES) =>
    `import { defineAgent, defineConfig, policyFromFile } from "@lobu/cli/config";
export default defineConfig({
  agents: [defineAgent({ id: "triage", name: "Triage", dir: "./agents/triage" })],${extra}
  policies: ${policies},
});
`;
  const revision = (c: string) => c.repeat(64);
  // Set in the Policies page: apply sends these back exactly as stored.
  const PAGE_RULE = { id: 5, operation_category: "read", effect: "approval" };
  const PAGE_LIMIT = {
    budget_id: "0b6a1c1e-7d33-4c84-9a51-3f2c55d1e0aa",
    max_calls: 5,
    per: "pooled",
    keep_call_history: false,
    targets: [{ operation_key: "exa::search" }],
    window: { kind: "fixed", seconds: 900 },
    on_exceed: "deny",
  };
  // Applied from this config before, no longer declared.
  const OLD_RULE = {
    id: 9,
    operation_category: "write",
    effect: "deny",
    kind: "guardrail",
    config_key: "old-rule",
  };
  const KEYED_BUDGET = "3f0d2b8e-5a41-5c7e-8b19-6e2a4c0d9f13";

  function policyFetch(
    policyStatus = 200,
    connections: Record<string, unknown>[] = [REMOTE_CONNECTION],
    providers: Record<string, unknown>[] = []
  ) {
    const { fetchStub, calls } = makeFetch([]);
    const writes: Array<{ method: string; url: string; body: unknown }> = [];
    // Each write's dry run, which apply sends first and the server never stores.
    const dryRuns: Array<{ method: string; url: string; body: unknown }> = [];
    const collections: Record<string, unknown> = {
      "": { revision: revision("a"), rules: [PAGE_RULE, OLD_RULE] },
      "?principal_kind=agent": { revision: revision("g"), rules: [] },
      "?principal_kind=app": { revision: revision("b"), rules: [] },
      "?hook=message_in": { revision: revision("c"), rules: [] },
      "?hook=reply_out": {
        revision: revision("d"),
        rules: [
          {
            id: 12,
            effect: "deny",
            hook: "reply_out",
            kind: "guardrail",
            when: [{ scan: "secrets", field: "" }],
            config_key: "no-secrets-out",
          },
        ],
      },
      "?hook=tool_call": { revision: revision("e"), rules: [] },
      "?hook=operation_quota": {
        revision: revision("f"),
        rules: [
          PAGE_LIMIT,
          {
            ...PAGE_LIMIT,
            budget_id: KEYED_BUDGET,
            max_calls: 10,
            config_key: "search-budget",
          },
        ],
        usage: {},
      },
    };
    const stub = (async (url, init) => {
      const target = new URL(String(url));
      const method = (init?.method ?? "GET").toUpperCase();
      if (!target.pathname.includes("/write-permissions")) {
        if (
          method === "GET" &&
          target.pathname.endsWith("/agents/inference-providers")
        ) {
          return Response.json({ providers });
        }
        if (target.pathname.endsWith("/manage_connections")) {
          const body = JSON.parse(String(init?.body));
          if (body.action === "list") {
            const offset = Number(body.offset ?? 0);
            const limit = Number(body.limit ?? 50);
            return Response.json({
              connections: connections.slice(offset, offset + limit),
              total: connections.length,
              limit,
              offset,
            });
          }
        }
        return fetchStub(url, init);
      }
      if (method !== "GET" && target.searchParams.get("dry_run") === "1") {
        const body =
          typeof init?.body === "string" ? JSON.parse(init.body) : null;
        target.searchParams.delete("dry_run");
        dryRuns.push({ method, url: target.pathname + target.search, body });
        expect(writes).toEqual([]);
        return Response.json({ dry_run: true, ok: true });
      }
      if (method !== "GET") {
        const body =
          typeof init?.body === "string" ? JSON.parse(init.body) : null;
        writes.push({ method, url: target.pathname + target.search, body });
        // A replaced collection reads back as written, under a new revision.
        if (target.pathname.endsWith("/connector-actions")) {
          collections[target.search] = {
            revision: revision("z"),
            rules: body.rules,
          };
        }
        return Response.json({ deleted: true });
      }
      if (policyStatus !== 200) {
        return Response.json(
          {
            error: "forbidden",
            message:
              "Use an owner/admin web session or an explicitly granted policies:write token.",
          },
          { status: policyStatus }
        );
      }
      if (target.pathname.endsWith("/connector-actions")) {
        return Response.json(collections[target.search]);
      }
      return Response.json({
        floor: [],
        agent: [
          {
            id: 3,
            resource_class: "entity_schema",
            principal_kind: null,
            effects: { create_type: "approval" },
          },
        ],
      });
    }) as typeof fetch;
    return { stub, writes, dryRuns, calls, collections };
  }

  const NEW_RULE = {
    connector_key: "hubspot",
    operation_key: "hubspot::export_contacts",
    effect: "approval",
    note: "Exports need a human.",
    config_key: "ask-before-export",
  };
  const NEW_LIMIT = {
    max_calls: 30,
    per: "pooled",
    keep_call_history: false,
    targets: [
      { operation_key: "exa::search" },
      { operation_key: "parallel::search" },
    ],
    window: { kind: "calendar", unit: "day", timezone: "Europe/London" },
    on_exceed: "deny",
    config_key: "search-budget",
  };

  test.each([
    [
      "workspace actions",
      "",
      { kind: "rule", category: "write" },
      { operation_category: "write" },
    ],
    [
      "outgoing messages",
      "?hook=reply_out",
      { kind: "message_rule", hook: "reply_out" },
      { hook: "reply_out" },
    ],
  ] as const)("distinguishes classifier models when checking page collisions for %s", async (_label, query, entry, scope) => {
    const condition = { classify: "topic", field: "/body", is: ["payment"] };
    const pageRule = {
      id: 23,
      ...scope,
      effect: "deny",
      kind: "guardrail",
      when: [{ ...condition, model: "synthetic/first" }],
    };
    // A schema entry is declared first, so a refusal proves nothing was written.
    const declared = (model?: string, extra = "") =>
      config(
        extra,
        JSON.stringify([
          {
            key: "ask-delete-types",
            kind: "schema_rule",
            action: "delete_type",
            mode: "ask",
          },
          {
            key: "no-payments",
            ...entry,
            mode: "block",
            when: [model ? { ...condition, model } : condition],
          },
        ])
      );
    const remote = (
      storedModel?: string,
      providers: Record<string, unknown>[] = []
    ) => {
      const result = policyFetch(200, [REMOTE_CONNECTION], providers);
      result.collections[query] = {
        revision: revision("a"),
        rules: [
          pageRule,
          // Applied before, pinned to the workspace default of the day.
          ...(storedModel
            ? [
                {
                  ...pageRule,
                  id: 24,
                  config_key: "no-payments",
                  when: [{ ...condition, model: storedModel }],
                },
              ]
            : []),
        ],
      };
      return result;
    };
    const keyed = (model: string) => ({
      ...scope,
      effect: "deny",
      kind: "guardrail",
      config_key: "no-payments",
      when: [{ ...condition, model }],
    });
    // An explicit different model is a different rule.
    const different = remote();
    await runApply(mkProject(declared("synthetic/second")), different.stub);
    expect(different.writes).toContainEqual({
      method: "PUT",
      url: `/api/acme/write-permissions/connector-actions${query}`,
      body: {
        revision: revision("a"),
        rules: [pageRule, keyed("synthetic/second")],
      },
    });
    // The same model is the page's rule.
    const same = remote();
    await expect(
      runApply(mkProject(declared("synthetic/first")), same.stub)
    ).rejects.toThrow("already covers the same actions");
    expect(same.writes).toEqual([]);
    // No model: the server would use the workspace default, which may be the
    // page's model, so apply stops before writing the schema entry, whatever
    // the providers say: none flagged as default (a legacy workspace), or a
    // provider this same apply changes.
    const provider = {
      id: 1,
      slug: "synthetic",
      kind: "openai",
      displayName: null,
      capabilities: { text: { model: "second" } },
      hasCustomUpstream: false,
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
      isDefault: false,
    };
    for (const [providers, extra] of [
      [[], ""],
      [[provider], ""],
      [
        [{ ...provider, isDefault: true }],
        `\n  providers: [{ slug: "synthetic", kind: "openai", key: "literal-test-key", capabilities: { text: { model: "first" } } }],`,
      ],
    ] as const) {
      const omitted = remote(undefined, [...providers]);
      await expect(
        runApply(mkProject(declared(undefined, extra)), omitted.stub)
      ).rejects.toThrow("Rule 'no-payments' overlaps the page rule '");
      expect(omitted.writes).toEqual([]);
      expect(
        omitted.calls.filter((call) => call.url.includes("inference-providers"))
      ).toEqual([]);
    }
    // No model, but the rule was pinned to another model when first applied: it keeps that pin.
    const pinned = remote("synthetic/second");
    await runApply(mkProject(declared()), pinned.stub);
    expect(pinned.writes.map((write) => write.url)).toEqual([
      "/api/acme/write-permissions",
    ]);
  });

  test.each([
    [
      "workspace actions",
      "",
      { kind: "rule", category: "write" },
      { operation_category: "write" },
    ],
    [
      "outgoing messages",
      "?hook=reply_out",
      { kind: "message_rule", hook: "reply_out" },
      { hook: "reply_out" },
    ],
  ] as const)("pairs repeated classifier conditions by model before writing anything for %s", async (_label, query, entry, scope) => {
    const condition = { classify: "topic", field: "/body", is: ["payment"] };
    const when = (...models: Array<string | null>) =>
      models.map((model) => (model ? { ...condition, model } : condition));
    for (const [declared, page, collides] of [
      [["A", null], ["A", "B"], true],
      [["A", "B"], ["A", "C"], false],
      [[null, null], ["A", "B"], true],
      [["A"], ["B"], false],
    ] as const) {
      const fetch = policyFetch();
      fetch.collections[query] = {
        revision: revision("a"),
        rules: [
          {
            id: 23,
            ...scope,
            effect: "deny",
            kind: "guardrail",
            when: when(...page),
          },
        ],
      };
      const dir = mkProject(
        config(
          "",
          JSON.stringify([
            {
              key: "ask-delete-types",
              kind: "schema_rule",
              action: "delete_type",
              mode: "ask",
            },
            {
              key: "no-payments",
              ...entry,
              mode: "block",
              when: when(...declared),
            },
          ])
        )
      );
      const label = `${declared.join(",")} vs ${page.join(",")}`;
      if (collides) {
        await expect(runApply(dir, fetch.stub), label).rejects.toThrow(
          "Rule 'no-payments' overlaps the page rule"
        );
        expect(fetch.writes, label).toEqual([]);
      } else {
        await runApply(dir, fetch.stub);
        expect(
          fetch.writes.map((write) => write.url),
          label
        ).toContain(`/api/acme/write-permissions/connector-actions${query}`);
      }
    }
  });

  test("upserts keyed entries through their collections and echoes the page's rules unchanged", async () => {
    const dir = mkProject(config());
    const { stub, writes, dryRuns } = policyFetch();
    await runApply(dir, stub);
    // Every write was first sent as a dry run, before any real write (the stub checks the order).
    expect(dryRuns).toEqual(writes);
    // One write per touched collection, in no particular order; nothing for the unchanged reply rule.
    expect(writes).toHaveLength(3);
    expect(writes).toEqual(
      expect.arrayContaining([
        {
          method: "PUT",
          url: "/api/acme/write-permissions/connector-actions",
          body: {
            revision: revision("a"),
            rules: [PAGE_RULE, OLD_RULE, NEW_RULE],
          },
        },
        {
          method: "PUT",
          url: "/api/acme/write-permissions/connector-actions?hook=operation_quota",
          body: { revision: revision("f"), rules: [PAGE_LIMIT, NEW_LIMIT] },
        },
        {
          method: "PUT",
          url: "/api/acme/write-permissions",
          body: {
            resource_class: "entity_schema",
            effects: { delete_type: "approval" },
            config_key: "ask-delete-types",
          },
        },
      ])
    );
  });

  test("writes mode auto as the Auto effect with typed conditions, and refuses mode allow before any write", async () => {
    const declared = (mode: string) => `[
    { key: "auto-contact-reads", kind: "rule", connector: "hubspot", operation: "get_contact", mode: "${mode}",
      when: [{ field: "/id", op: "exists" }, { scan: "pii", field: "/note" }, { classify: "topic", field: "/note", is: ["sales"], model: "synthetic/first" }] },
    { key: "auto-update-types", kind: "schema_rule", action: "update_type", mode: "${mode}" },
  ]`;
    const applied = policyFetch();
    await runApply(mkProject(config("", declared("auto"))), applied.stub);
    expect(applied.writes).toEqual(
      expect.arrayContaining([
        {
          method: "PUT",
          url: "/api/acme/write-permissions/connector-actions",
          body: {
            revision: revision("a"),
            rules: [
              PAGE_RULE,
              OLD_RULE,
              {
                connector_key: "hubspot",
                operation_key: "hubspot::get_contact",
                effect: "auto",
                when: [
                  { field: "/id", op: "exists" },
                  { scan: "pii", field: "/note" },
                  {
                    classify: "topic",
                    field: "/note",
                    is: ["sales"],
                    model: "synthetic/first",
                  },
                ],
                config_key: "auto-contact-reads",
              },
            ],
          },
        },
        {
          method: "PUT",
          url: "/api/acme/write-permissions",
          body: {
            resource_class: "entity_schema",
            effects: { update_type: "auto" },
            config_key: "auto-update-types",
          },
        },
      ])
    );
    const refused = policyFetch();
    await expect(
      runApply(mkProject(config("", declared("allow"))), refused.stub)
    ).rejects.toThrow(
      'Policy "auto-contact-reads": mode must be one of auto, ask, check, log, block.'
    );
    expect(refused.writes).toEqual([]);
    expect(refused.dryRuns).toEqual([]);
  });

  test("plans creates, updates, noops and drift without writing", async () => {
    const dir = mkProject(config());
    const { stub, writes } = policyFetch();
    const printed: string[] = [];
    spyOn(process.stdout, "write").mockImplementation((chunk) => {
      printed.push(String(chunk));
      return true;
    });
    await applyCommand({
      cwd: dir,
      dryRun: true,
      url: "https://app.lobu.ai",
      org: "acme",
      fetchImpl: stub,
    });
    const plan = stripVTControlCharacters(printed.join(""));
    expect(plan).toContain("policies:");
    expect(plan).toContain("+ policy ask-before-export");
    expect(plan).toContain("~ policy search-budget");
    expect(plan).toContain("= policy no-secrets-out");
    expect(plan).toContain("+ policy ask-delete-types");
    expect(plan).toContain("? policy old-rule (drift — ignored, not deleted)");
    expect(writes).toEqual([]);
  });

  test("prune deletes only keyed entries no longer declared", async () => {
    const dir = mkProject(config("\n  prune: true,"));
    const { stub, writes } = policyFetch();
    await runApply(dir, stub);
    const workspace = writes.filter(
      (write) => write.url === "/api/acme/write-permissions/connector-actions"
    );
    // Departures first, against the planned revision; then arrivals on a fresh read.
    expect(workspace).toEqual([
      {
        method: "PUT",
        url: workspace[0]?.url,
        body: { revision: revision("a"), rules: [PAGE_RULE] },
      },
      {
        method: "PUT",
        url: workspace[0]?.url,
        body: { revision: revision("z"), rules: [PAGE_RULE, NEW_RULE] },
      },
    ]);
    expect(writes.map((write) => write.url)).not.toContain(
      "/api/acme/write-permissions/connector-actions?hook=reply_out"
    );
  });

  test("writes a rule for every agent, and a usage limit on a connection named by slug", async () => {
    const declared = (connection: string) => `[
    { key: "agents-ask", kind: "rule", appliesTo: "agents", category: "write", mode: "ask" },
    { key: "gmail-budget", kind: "usage_limit", targets: [{ operation: "google.gmail::send", connection: "${connection}" }],
      maxCalls: 5, window: { seconds: 3600 } },
  ]`;
    const dir = mkProject(config("", declared("gmail-main")));
    const { stub, writes } = policyFetch();
    await runApply(dir, stub);
    expect(writes).toEqual(
      expect.arrayContaining([
        {
          method: "PUT",
          url: "/api/acme/write-permissions/connector-actions?principal_kind=agent",
          body: {
            revision: revision("g"),
            rules: [
              {
                operation_category: "write",
                effect: "approval",
                kind: "guardrail",
                config_key: "agents-ask",
              },
            ],
          },
        },
        {
          method: "PUT",
          url: "/api/acme/write-permissions/connector-actions?hook=operation_quota",
          body: {
            revision: revision("f"),
            rules: [
              PAGE_LIMIT,
              {
                ...PAGE_LIMIT,
                budget_id: KEYED_BUDGET,
                max_calls: 10,
                config_key: "search-budget",
              },
              {
                max_calls: 5,
                per: "pooled",
                keep_call_history: false,
                targets: [
                  { operation_key: "google.gmail::send", connection_id: 42 },
                ],
                window: { kind: "fixed", seconds: 3600 },
                on_exceed: "deny",
                config_key: "gmail-budget",
              },
            ],
          },
        },
      ])
    );

    // An unknown slug stops apply before it writes anything.
    const missing = policyFetch();
    await expect(
      runApply(mkProject(config("", declared("gmail-other"))), missing.stub)
    ).rejects.toThrow(
      'Policy "gmail-budget": target connection "gmail-other" is not a connection in this workspace.'
    );
    expect(missing.writes).toEqual([]);
    expect(
      missing.calls.filter((call) => call.url.endsWith("/agents"))
    ).toEqual([]);
  });

  test.each([
    ["managed chat", 0, "managed", "slack-main", "slack::send_message"],
    ["later data page", 500, null, "connection-501", "google.gmail::send"],
    ["later managed page", 500, "managed", "slack-main", "slack::send_message"],
    ["BYO chat", 0, "byo", "agentconn-chat-main", "slack::send_message"],
  ] as const)("resolves usage limits and custom policies against %s connections", async (_label, preceding, credentialMode, storedSlug, operation) => {
    const slug = credentialMode === "byo" ? "chat-main" : storedSlug;
    const dir = mkProject(
      config(
        "",
        `[
      { key: "connection-budget", kind: "usage_limit", targets: [{ operation: "${operation}", connection: "${slug}" }],
        maxCalls: 5, window: { seconds: 3600 } },
      { key: "connection-policy", kind: "custom", targets: [{ operation: "${operation}", connection: "${slug}" }],
        source: policyFromFile("./policy.ts") },
    ]`
      )
    );
    writeFileSync(join(dir, "policy.ts"), "export default () => null;\n");
    const connections = [
      ...Array.from({ length: preceding }, (_, i) => ({
        ...REMOTE_CONNECTION,
        id: i + 1,
        slug: `connection-${i + 1}`,
        credential_mode: "managed",
      })),
      {
        ...REMOTE_CONNECTION,
        id: 501,
        slug: storedSlug,
        connector_key: operation.split("::")[0],
        credential_mode: credentialMode,
        status: "active",
      },
    ];
    const { stub, writes } = policyFetch(200, connections);
    await runApply(dir, stub);
    expect(writes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          method: "PUT",
          url: "/api/acme/write-permissions/connector-actions?hook=operation_quota",
          body: expect.objectContaining({
            rules: expect.arrayContaining([
              expect.objectContaining({
                config_key: "connection-budget",
                targets: [{ operation_key: operation, connection_id: 501 }],
              }),
              expect.objectContaining({
                config_key: "connection-policy",
                policy: "custom",
                targets: [{ operation_key: operation, connection_id: 501 }],
              }),
            ]),
          }),
        }),
      ])
    );
  });

  test("a token without policies:write fails before anything changes", async () => {
    const dir = mkProject(config());
    const { stub, writes } = policyFetch(403);
    await expect(runApply(dir, stub)).rejects.toThrow(
      "POST /api/<workspace>/tokens"
    );
    expect(writes).toEqual([]);
  });
});
