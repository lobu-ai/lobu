import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { agentDeleteCommand } from "../../commands/agent";
import {
  providersDeleteCommand,
  providersSetDefaultCommand,
  providersUpdateCommand,
} from "../../commands/providers/manage";
import { ApiClient, listOrganizations, resolveApiClient } from "../api-client";
import * as context from "../context";
import * as credentials from "../credentials";

describe("ApiClient", () => {
  test("request sends correct headers", async () => {
    const fetchMock = mock(async () => {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const client = new ApiClient(
      "https://api.example.com",
      "my-token",
      fetchMock as unknown as typeof fetch
    );
    const result = await client.get("/test");

    expect(result).toEqual({ ok: true });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("https://api.example.com/test");
    expect(init.headers).toMatchObject({
      Authorization: "Bearer my-token",
      Accept: "application/json",
    });
  });

  test("request throws ApiClientError on failure", async () => {
    const fetchMock = mock(async () => {
      return new Response(
        JSON.stringify({ error: "Failed", message: "Error message" }),
        { status: 400 }
      );
    });

    const client = new ApiClient(
      "https://api.example.com",
      "my-token",
      fetchMock as unknown as typeof fetch
    );

    expect(client.get("/fail")).rejects.toThrow(
      "GET /fail failed: Error message"
    );
  });
});

describe("a change the workspace policy holds for approval", () => {
  const realFetch = globalThis.fetch;
  const realToken = process.env.LOBU_API_TOKEN;
  afterEach(() => {
    globalThis.fetch = realFetch;
    if (realToken === undefined) delete process.env.LOBU_API_TOKEN;
    else process.env.LOBU_API_TOKEN = realToken;
    mock.restore();
  });

  const org = { org: "fixture" };
  test.each([
    [
      "providers delete",
      () => providersDeleteCommand("one", { ...org, yes: true }),
    ],
    ["providers set-default", () => providersSetDefaultCommand("one", org)],
    [
      "providers rename",
      () => providersUpdateCommand("one", { ...org, name: "New" }),
    ],
    ["agent delete", () => agentDeleteCommand("one", { ...org, yes: true })],
  ])("%s does not report it as done", async (_name, command) => {
    process.env.LOBU_API_TOKEN = "synthetic-token";
    globalThis.fetch = mock(
      async () =>
        new Response(
          JSON.stringify({ status: "pending_approval", run_id: 123 })
        )
    ) as unknown as typeof fetch;
    const printed = spyOn(console, "log").mockImplementation(() => undefined);
    await expect(command()).rejects.toMatchObject({
      code: "approval_pending",
      message: expect.stringContaining("123"),
    });
    expect(printed).not.toHaveBeenCalled();
  });
});

describe("resolveApiClient", () => {
  beforeEach(() => {
    delete process.env.LOBU_API_TOKEN;
    delete process.env.LOBU_ORG;
  });

  afterEach(() => {
    mock.restore();
  });

  test("resolves the token from the context that owns an overridden API URL", async () => {
    spyOn(context, "resolveContext").mockResolvedValue({
      name: "default",
      url: "https://app.lobu.ai/api/v1",
      source: "default",
    });
    spyOn(context, "findContextByUrl").mockImplementation(async (url) => {
      if (url === "https://custom.lobu.ai/api/v1") {
        return {
          name: "custom",
          url: "https://custom.lobu.ai/api/v1",
          source: "config",
        };
      }
      return undefined;
    });
    spyOn(credentials, "getToken").mockImplementation(async (name) => {
      if (name === "custom") return "custom-token";
      if (name === "default") return "default-token";
      return null;
    });
    spyOn(context, "getActiveOrg").mockResolvedValue("my-org");

    const resolved = await resolveApiClient({
      apiUrl: "https://custom.lobu.ai/api/v1",
    });
    expect(resolved.contextName).toBe("custom");
    expect(resolved.token).toBe("custom-token");
    expect(resolved.apiBaseUrl).toBe("https://custom.lobu.ai");

    await expect(
      resolveApiClient({ apiUrl: "https://unknown.lobu.ai/api/v1" })
    ).rejects.toThrow("Refusing to send stored context credentials");
  });

  test("reads the active org from the resolved context", async () => {
    spyOn(context, "resolveContext").mockResolvedValue({
      name: "prod",
      url: "https://app.lobu.ai/api/v1",
      source: "config",
    });
    spyOn(credentials, "getToken").mockResolvedValue("prod-token");
    const getActiveOrgSpy = spyOn(context, "getActiveOrg").mockImplementation(
      async (ctx) => {
        if (ctx === "prod") return "prod-org";
        return "default-org";
      }
    );

    const resolved = await resolveApiClient({ context: "prod" });

    expect(resolved.orgSlug).toBe("prod-org");
    expect(getActiveOrgSpy).toHaveBeenCalledWith("prod");
  });

  test("says why the workspaces could not be listed, not that none is selected", async () => {
    spyOn(context, "resolveContext").mockResolvedValue({
      name: "prod",
      url: "https://app.lobu.ai/api/v1",
      source: "config",
    });
    spyOn(credentials, "getToken").mockResolvedValue("prod-token");
    spyOn(credentials, "loadCredentials").mockResolvedValue(null);
    spyOn(context, "getActiveOrg").mockResolvedValue(undefined);
    const resolveWith = (status: number, error: string) =>
      resolveApiClient({
        fetchImpl: (async () =>
          Response.json({ error }, { status })) as unknown as typeof fetch,
      });

    await expect(resolveWith(401, "invalid_token")).rejects.toMatchObject({
      status: 401,
      message: expect.stringContaining("lobu login"),
    });
    // The token is valid; it just may not read the workspace list.
    await expect(resolveWith(403, "insufficient_scope")).rejects.toMatchObject({
      status: 403,
      message: expect.stringContaining("--org <slug>"),
    });
  });

  test("listOrganizations refuses unmatched URL overrides with stored credentials", async () => {
    spyOn(context, "resolveContext").mockResolvedValue({
      name: "default",
      url: "https://app.lobu.ai/api/v1",
      source: "default",
    });
    spyOn(context, "findContextByUrl").mockResolvedValue(undefined);
    spyOn(credentials, "getToken").mockResolvedValue("default-token");

    await expect(
      listOrganizations({ apiUrl: "https://unknown.lobu.ai/api/v1" })
    ).rejects.toThrow("Refusing to send stored context credentials");
  });

  test.each([
    "local-session-token",
    "owl_pat_local",
  ])("resolves workspaces via /oauth/userinfo for %s without stored OAuth discovery", async (token) => {
    spyOn(context, "resolveContext").mockResolvedValue({
      name: "local",
      url: "http://127.0.0.1:8795/api/v1",
      source: "config",
    });
    spyOn(context, "getActiveOrg").mockResolvedValue(undefined);
    spyOn(credentials, "getToken").mockResolvedValue(token);
    spyOn(credentials, "loadCredentials").mockResolvedValue({
      accessToken: token,
      localWorkerToken: "owl_pat_local",
    });

    const fetchMock = mock(
      async (input: string | URL | Request, init?: RequestInit) => {
        expect(String(input)).toBe("http://127.0.0.1:8795/oauth/userinfo");
        expect(init?.headers).toMatchObject({
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        });
        return new Response(
          JSON.stringify({
            sub: "user_1",
            email: "dev@example.com",
            organization_slug: "local-personal",
            personal_org_slug: "local-personal",
            organizations: [
              {
                id: "org_1",
                slug: "local-personal",
                name: "Local Personal",
                personal: true,
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    ) as unknown as typeof fetch;

    const orgs = await listOrganizations({
      context: "local",
      fetchImpl: fetchMock,
    });
    expect(orgs).toEqual([
      { slug: "local-personal", name: "Local Personal", personal: true },
    ]);

    const resolved = await resolveApiClient({
      context: "local",
      fetchImpl: fetchMock,
    });
    expect(resolved.orgSlug).toBe("local-personal");
  });
});
