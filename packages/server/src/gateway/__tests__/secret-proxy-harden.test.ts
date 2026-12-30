/**
 * Hardened secret-proxy tests — edge cases not covered by secret-proxy.test.ts.
 *
 * Focus areas:
 *  - Unknown placeholder (not in cache) → empty string forwarded, not the literal placeholder.
 *  - Placeholder embedded in a larger token (prefixed API-key style).
 *  - Real secret value that itself looks like a placeholder (no double-swap).
 *  - AgentId binding: placeholder agentId ≠ URL agentId → 403.
 *  - AgentId binding: placeholder not found → 401.
 *  - deleteSecretMappings removes only entries for the target deployment.
 *  - Ingress routing headers (cf-*, x-forwarded-*, via, …) never reach the upstream.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import { createBuiltinSecretRef } from "@lobu/core";
import {
  __resetPlaceholderCacheForTests,
  deleteSecretMappings,
  generatePlaceholder,
  SecretProxy,
  type SecretMapping,
  storeSecretMapping,
} from "../proxy/secret-proxy.js";
import type { SecretStore } from "../secrets/index.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a minimal in-memory SecretStore from a simple Record. */
function makeSecretStore(
  store: Record<string, string>
): SecretStore {
  return {
    async get(ref) {
      return store[ref] ?? null;
    },
  };
}

/**
 * Build a SecretProxy wired with one "mock" provider upstream and a
 * controllable fetch stub. Returns the proxy app + a setter for the stub.
 */
function buildProxy(secretStore: SecretStore) {
  const proxy = new SecretProxy(
    { defaultUpstreamUrl: "https://upstream.example.com" },
    secretStore
  );
  proxy.registerUpstream(
    { slug: "mock", upstreamBaseUrl: "https://mock.api.example.com" },
    "mock-provider"
  );
  return proxy;
}

/** Stub globalThis.fetch for the duration of an async function, then restore. */
async function withFetch(
  stub: typeof globalThis.fetch,
  fn: () => Promise<void>
): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = stub;
  try {
    await fn();
  } finally {
    globalThis.fetch = original;
  }
}

// Always start each test with a clean cache + failure limiter.
beforeEach(() => {
  __resetPlaceholderCacheForTests();
});

// ---------------------------------------------------------------------------
// Unknown placeholder → empty string (literal placeholder never forwarded)
// ---------------------------------------------------------------------------

describe("secret-proxy swap — unknown placeholder", () => {
  test("request with an unknown placeholder gets empty auth forwarded upstream, not the placeholder string", async () => {
    const secretStore = makeSecretStore({});
    const proxy = buildProxy(secretStore);

    let forwardedAuth: string | null = null;
    await withFetch(async (_input, init) => {
      forwardedAuth =
        (init?.headers as Record<string, string>)?.authorization ?? null;
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }, async () => {
      // No mapping stored → unknown placeholder.
      const bogusPlaceholder = "lobu_secret_00000000-0000-0000-0000-000000000000";
      await proxy.getApp().request("/v1/completions", {
        method: "POST",
        headers: {
          authorization: `Bearer ${bogusPlaceholder}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ prompt: "hi" }),
      });
    });

    // The literal placeholder must NOT be forwarded upstream.
    expect(forwardedAuth).not.toContain("lobu_secret_");
    // Fail-closed: empty string auth, not null (we set an authorization header).
    expect(forwardedAuth).toBe("Bearer ");
  });
});

// ---------------------------------------------------------------------------
// Placeholder embedded in a larger token (e.g. sk-ant-oat01-lobu_secret_<uuid>)
// ---------------------------------------------------------------------------

describe("secret-proxy swap — placeholder inside a prefixed token", () => {
  test("resolves real secret when placeholder is suffix of a larger token string", async () => {
    const secretRef = createBuiltinSecretRef("agents/a/api-key");
    const realKey = "sk-real-resolved-key";
    const secretStore = makeSecretStore({ [secretRef]: realKey });

    const uuid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const mapping: SecretMapping = {
      agentId: "agent-a",
      envVarName: "API_KEY",
      secretRef,
      deploymentName: "deploy-a",
    };
    storeSecretMapping(uuid, mapping);

    const proxy = buildProxy(secretStore);
    let forwardedAuth: string | null = null;

    await withFetch(async (_input, init) => {
      forwardedAuth =
        (init?.headers as Record<string, string>)?.authorization ?? null;
      return new Response("{}", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }, async () => {
      // Prefixed placeholder: the proxy extracts the UUID suffix.
      const prefixedToken = `sk-ant-oat01-lobu_secret_${uuid}`;
      await proxy.getApp().request("/v1/completions", {
        method: "POST",
        headers: {
          authorization: `Bearer ${prefixedToken}`,
          "content-type": "application/json",
        },
        body: "{}",
      });
    });

    // Real key must be in the forwarded Authorization header.
    expect(forwardedAuth).toBe(`Bearer ${realKey}`);
  });
});

// ---------------------------------------------------------------------------
// Real secret that looks like a placeholder (no double-swap)
// ---------------------------------------------------------------------------

describe("secret-proxy swap — secret value that looks like a placeholder", () => {
  test("a real secret whose value contains the placeholder prefix is returned verbatim", async () => {
    // The secret VALUE itself starts with `lobu_secret_` — once resolved it
    // should be forwarded as-is; the proxy must not try to re-resolve it.
    const secretRef = createBuiltinSecretRef("agents/b/weird-key");
    const weirdKey = "lobu_secret_this-is-an-actual-key-value";
    const secretStore = makeSecretStore({ [secretRef]: weirdKey });

    const uuid = "ffffffff-0000-0000-0000-000000000001";
    storeSecretMapping(uuid, {
      agentId: "agent-b",
      envVarName: "WEIRD_KEY",
      secretRef,
      deploymentName: "deploy-b",
    });

    const proxy = buildProxy(secretStore);
    let forwardedAuth: string | null = null;

    await withFetch(async (_input, init) => {
      forwardedAuth =
        (init?.headers as Record<string, string>)?.authorization ?? null;
      return new Response("{}", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }, async () => {
      await proxy.getApp().request("/v1/completions", {
        method: "POST",
        headers: {
          authorization: `Bearer lobu_secret_${uuid}`,
          "content-type": "application/json",
        },
        body: "{}",
      });
    });

    // The weird key value is forwarded verbatim — no second swap.
    expect(forwardedAuth).toBe(`Bearer ${weirdKey}`);
  });
});

// ---------------------------------------------------------------------------
// AgentId binding — placeholder resolves to wrong agent → 403
// ---------------------------------------------------------------------------

describe("secret-proxy agentId binding", () => {
  test("403 when placeholder belongs to a different agent than the URL segment", async () => {
    const secretRef = createBuiltinSecretRef("agents/agent-a/key");
    const secretStore = makeSecretStore({ [secretRef]: "real-key" });
    const proxy = buildProxy(secretStore);

    const uuid = "cccccccc-0000-0000-0000-000000000001";
    storeSecretMapping(uuid, {
      agentId: "agent-a",          // bound to agent-a
      envVarName: "KEY",
      secretRef,
      deploymentName: "deploy-a",
    });

    const res = await proxy.getApp().request(
      "/api/proxy/mock/a/agent-b/v1/chat/completions",  // URL claims agent-b
      {
        method: "POST",
        headers: {
          authorization: `Bearer lobu_secret_${uuid}`,  // token bound to agent-a
          "content-type": "application/json",
        },
        body: "{}",
      }
    );
    expect(res.status).toBe(403);
  });

  test("401 when placeholder in auth header is not found in cache", async () => {
    const secretStore = makeSecretStore({});
    const proxy = buildProxy(secretStore);

    // No mapping stored for this UUID.
    const res = await proxy.getApp().request(
      "/api/proxy/mock/a/agent-x/v1/chat/completions",
      {
        method: "POST",
        headers: {
          authorization: "Bearer lobu_secret_99999999-0000-0000-0000-000000000000",
          "content-type": "application/json",
        },
        body: "{}",
      }
    );
    expect(res.status).toBe(401);
  });

  test("200 when placeholder agentId matches URL agentId", async () => {
    const secretRef = createBuiltinSecretRef("agents/agent-ok/key");
    const secretStore = makeSecretStore({ [secretRef]: "real-key" });

    const proxy = new SecretProxy(
      { defaultUpstreamUrl: "https://upstream.example.com" },
      secretStore
    );
    proxy.registerUpstream(
      { slug: "mock", upstreamBaseUrl: "https://mock.api.example.com" },
      "mock-provider"
    );

    const uuid = "dddddddd-0000-0000-0000-000000000001";
    storeSecretMapping(uuid, {
      agentId: "agent-ok",
      envVarName: "KEY",
      secretRef,
      deploymentName: "deploy-ok",
    });

    // Provide a credential so the proxy doesn't return 401 from credential lookup.
    proxy.setAuthProfilesManager({
      getBestProfile: async () => ({
        id: "p1",
        provider: "mock-provider",
        credential: "real-key",
        authType: "api-key",
        label: "p1",
        createdAt: Date.now(),
      }),
      ensureFreshCredential: async (profile: { credential?: string }) =>
        profile.credential,
    } as any);

    let status = 0;
    await withFetch(async () => {
      return new Response("{}", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }, async () => {
      const res = await proxy.getApp().request(
        "/api/proxy/mock/a/agent-ok/v1/chat/completions",
        {
          method: "POST",
          headers: {
            authorization: `Bearer lobu_secret_${uuid}`,
            "content-type": "application/json",
          },
          body: "{}",
        }
      );
      status = res.status;
    });
    expect(status).toBe(200);
  });

  // Provider credentials require a verifiable caller even on a static route.
  test("rejects a non-placeholder, non-verifying bearer before egress", async () => {
    const secretRef = createBuiltinSecretRef("agents/agent-ok/key");
    const secretStore = makeSecretStore({ [secretRef]: "real-key" });

    const proxy = new SecretProxy(
      { defaultUpstreamUrl: "https://upstream.example.com" },
      secretStore
    );
    proxy.registerUpstream(
      { slug: "mock", upstreamBaseUrl: "https://mock.api.example.com" },
      "mock-provider"
    );

    // Credential present so the provider path doesn't 401 from credential lookup.
    proxy.setAuthProfilesManager({
      getBestProfile: async () => ({
        id: "p1",
        provider: "mock-provider",
        credential: "real-key",
        authType: "api-key",
        label: "p1",
        createdAt: Date.now(),
      }),
      ensureFreshCredential: async (profile: { credential?: string }) =>
        profile.credential,
    } as any);

    let status = 0;
    await withFetch(
      async () =>
        new Response("{}", {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      async () => {
        const res = await proxy.getApp().request(
          "/api/proxy/mock/a/agent-ok/v1/chat/completions",
          {
            method: "POST",
            headers: {
              // Non-placeholder bearer that is NOT a decodable worker token.
              authorization: "Bearer not-a-verifiable-worker-token",
              "content-type": "application/json",
            },
            body: "{}",
          }
        );
        status = res.status;
      }
    );
    expect(status).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// deleteSecretMappings — only removes entries for the target deployment
// ---------------------------------------------------------------------------

describe("deleteSecretMappings", () => {
  test("removes only mappings pinned to the specified deployment", () => {
    const refA = createBuiltinSecretRef("agents/a/key");
    const refB = createBuiltinSecretRef("agents/b/key");

    storeSecretMapping("uuid-a", {
      agentId: "agent-a",
      envVarName: "KEY",
      secretRef: refA,
      deploymentName: "deploy-a",
    });
    storeSecretMapping("uuid-b", {
      agentId: "agent-b",
      envVarName: "KEY",
      secretRef: refB,
      deploymentName: "deploy-b",
    });

    expect(deleteSecretMappings("deploy-a")).toBe(1);
  });

  test("returns 0 when no mappings exist for the deployment", () => {
    const removed = deleteSecretMappings("nonexistent-deploy");
    expect(removed).toBe(0);
  });

  test("can remove multiple mappings from the same deployment", () => {
    const ref1 = createBuiltinSecretRef("agents/a/key1");
    const ref2 = createBuiltinSecretRef("agents/a/key2");
    const ref3 = createBuiltinSecretRef("agents/c/key3");

    storeSecretMapping("uuid-1", {
      agentId: "agent-a",
      envVarName: "KEY1",
      secretRef: ref1,
      deploymentName: "shared-deploy",
    });
    storeSecretMapping("uuid-2", {
      agentId: "agent-a",
      envVarName: "KEY2",
      secretRef: ref2,
      deploymentName: "shared-deploy",
    });
    storeSecretMapping("uuid-3", {
      agentId: "agent-c",
      envVarName: "KEY3",
      secretRef: ref3,
      deploymentName: "other-deploy",
    });

    const removed = deleteSecretMappings("shared-deploy");
    expect(removed).toBe(2);

    // other-deploy entry is untouched.
    const removedOther = deleteSecretMappings("other-deploy");
    expect(removedOther).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// x-api-key header is also swapped (not only Authorization)
// ---------------------------------------------------------------------------

describe("secret-proxy swap — x-api-key header", () => {
  test("placeholder in x-api-key header is resolved to real secret", async () => {
    const secretRef = createBuiltinSecretRef("agents/xk/api-key");
    const realKey = "xk-real-api-key";
    const secretStore = makeSecretStore({ [secretRef]: realKey });

    const uuid = "12345678-0000-0000-0000-000000000001";
    storeSecretMapping(uuid, {
      agentId: "agent-xk",
      envVarName: "API_KEY",
      secretRef,
      deploymentName: "deploy-xk",
    });

    const proxy = buildProxy(secretStore);
    let forwardedApiKey: string | null = null;

    await withFetch(async (_input, init) => {
      forwardedApiKey =
        (init?.headers as Record<string, string>)?.["x-api-key"] ?? null;
      return new Response("{}", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }, async () => {
      await proxy.getApp().request("/v1/completions", {
        method: "POST",
        headers: {
          "x-api-key": `lobu_secret_${uuid}`,
          "content-type": "application/json",
        },
        body: "{}",
      });
    });

    expect(forwardedApiKey).toBe(realKey);
  });

  test("unknown placeholder in x-api-key gets empty string, not the literal placeholder", async () => {
    const secretStore = makeSecretStore({});
    const proxy = buildProxy(secretStore);
    let forwardedApiKey: string | null = null;

    await withFetch(async (_input, init) => {
      forwardedApiKey =
        (init?.headers as Record<string, string>)?.["x-api-key"] ?? null;
      return new Response("{}", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }, async () => {
      await proxy.getApp().request("/v1/completions", {
        method: "GET",
        headers: {
          "x-api-key": "lobu_secret_00000000-dead-beef-0000-000000000000",
        },
      });
    });

    // Must not leak the placeholder string to the upstream.
    expect(forwardedApiKey).not.toContain("lobu_secret_");
    expect(forwardedApiKey).toBe("");
  });
});

// ---------------------------------------------------------------------------
// generatePlaceholder roundtrip — store + resolve via swap
// ---------------------------------------------------------------------------

describe("generatePlaceholder → resolve via proxy", () => {
  test("a freshly generated placeholder resolves to the registered secret value", async () => {
    const secretRef = createBuiltinSecretRef("agents/gen/key");
    const secretValue = "generated-real-value";
    const secretStore = makeSecretStore({ [secretRef]: secretValue });

    const placeholder = generatePlaceholder(
      "agent-gen",
      "GEN_KEY",
      secretRef,
      "deploy-gen"
    );
    expect(placeholder).toStartWith("lobu_secret_");

    const proxy = buildProxy(secretStore);
    let forwardedAuth: string | null = null;

    await withFetch(async (_input, init) => {
      forwardedAuth =
        (init?.headers as Record<string, string>)?.authorization ?? null;
      return new Response("{}", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }, async () => {
      await proxy.getApp().request("/v1/completions", {
        method: "POST",
        headers: {
          authorization: `Bearer ${placeholder}`,
          "content-type": "application/json",
        },
        body: "{}",
      });
    });

    expect(forwardedAuth).toBe(`Bearer ${secretValue}`);
  });
});

// ---------------------------------------------------------------------------
// Header forwarding — hop-by-hop + content-length must be stripped (#1176)
// ---------------------------------------------------------------------------
//
// The proxy re-sends the body via fetch, which recomputes content-length.
// Forwarding the inbound content-length breaks when a foreign undici global
// dispatcher (pi-ai's http-proxy side-effect: `setGlobalDispatcher(new
// EnvHttpProxyAgent())`) is installed and the dispatching npm undici is
// >= 7.27: it throws `InvalidArgumentError: invalid content-length header`
// before any network I/O, turning EVERY agent LLM call into a 500.
// `expect` / `keep-alive` / `upgrade` are hop-by-hop headers undici
// hard-rejects the same way.

describe("secret-proxy forward — header stripping (#1176)", () => {
  test("content-length and hop-by-hop headers are NOT forwarded; regular headers are", async () => {
    const secretStore = makeSecretStore({});
    const proxy = buildProxy(secretStore);

    let forwarded: Record<string, string> | null = null;
    await withFetch(async (_input, init) => {
      forwarded = (init?.headers as Record<string, string>) ?? null;
      return new Response("{}", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }, async () => {
      const res = await proxy.getApp().request("/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: "Bearer some-token",
          "content-type": "application/json",
          "content-length": "5",
          expect: "100-continue",
          "keep-alive": "timeout=5",
          upgrade: "h2c",
          connection: "keep-alive",
          "transfer-encoding": "chunked",
          host: "worker.internal",
          "x-custom-header": "kept",
        },
        body: "hello",
      });
      expect(res.status).toBe(200);
    });

    expect(forwarded).not.toBeNull();
    const keys = Object.keys(forwarded ?? {}).map((k) => k.toLowerCase());
    // Stripped: stale/hop-by-hop values that break or poison the egress fetch.
    expect(keys).not.toContain("content-length");
    expect(keys).not.toContain("expect");
    expect(keys).not.toContain("keep-alive");
    expect(keys).not.toContain("upgrade");
    expect(keys).not.toContain("connection");
    expect(keys).not.toContain("transfer-encoding");
    expect(keys).not.toContain("host");
    // Kept: regular request headers still reach the upstream.
    expect(forwarded?.["content-type"]).toBe("application/json");
    expect(forwarded?.["x-custom-header"]).toBe("kept");
  });

  // Ingress routing metadata describes the hop into Lobu. Relaying it upstream
  // makes ChatGPT answer with an HTML 403 before the request reaches the Codex
  // API, so every `cf-*` / `x-forwarded-*` / forwarding header is dropped while
  // provider protocol headers survive untouched.
  test("ingress routing headers are stripped; provider protocol headers survive", async () => {
    const proxy = buildProxy(makeSecretStore({}));
    const ingressHeaders = {
      "CF-Connecting-IP": "192.0.2.10",
      "cf-visitor": '{"scheme":"https"}',
      "cf-ray": "synthetic-ray",
      "cf-ipcountry": "XX",
      "cf-worker": "edge.example.com",
      "cdn-loop": "cloudflare; loops=1",
      forwarded: "for=192.0.2.10;proto=https",
      "x-forwarded-for": "192.0.2.10",
      "x-forwarded-host": "gateway.example.com",
      "x-forwarded-proto": "https",
      "x-forwarded-port": "443",
      "x-forwarded-server": "gateway-test",
      "x-real-ip": "192.0.2.10",
      "true-client-ip": "192.0.2.10",
      via: "1.1 gateway.example.com",
    };
    const providerHeaders = {
      "content-type": "application/json",
      accept: "text/event-stream",
      "openai-beta": "responses=experimental",
      "anthropic-version": "2023-06-01",
      "chatgpt-account-id": "synthetic-account",
      "x-client-request-id": "synthetic-request",
      session_id: "synthetic-session",
    };

    let forwarded: Record<string, string> | null = null;
    await withFetch(async (_input, init) => {
      forwarded = (init?.headers as Record<string, string>) ?? null;
      return new Response("{}", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }, async () => {
      const res = await proxy.getApp().request("/v1/chat/completions", {
        method: "POST",
        headers: { ...ingressHeaders, ...providerHeaders },
        body: "{}",
      });
      expect(res.status).toBe(200);
    });

    expect(forwarded).not.toBeNull();
    const keys = Object.keys(forwarded ?? {}).map((k) => k.toLowerCase());
    for (const name of Object.keys(ingressHeaders)) {
      expect(keys).not.toContain(name.toLowerCase());
    }
    for (const [name, value] of Object.entries(providerHeaders)) {
      expect(forwarded?.[name]).toBe(value);
    }
  });
});
