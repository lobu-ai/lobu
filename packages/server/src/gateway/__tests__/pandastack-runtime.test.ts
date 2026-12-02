import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  __testOnly,
  PandaStackClient,
  pandastackGatewayRuntimeProvider,
} from "../runtime/providers/pandastack.js";
import { RuntimeInfrastructureError } from "../runtime/types.js";
import type { RuntimeExecContext } from "../runtime/types.js";

const { execLine, networkPolicyFromDomains, parseExecStream, stableSandboxName } =
  __testOnly;

describe("pandastack networkPolicyFromDomains", () => {
  test("no allow list is no internet, as everywhere in Lobu", () => {
    expect(networkPolicyFromDomains(undefined)).toEqual({ allow_out: [] });
    expect(networkPolicyFromDomains([])).toEqual({ allow_out: [] });
  });

  test("wildcard without denies is everything", () => {
    expect(networkPolicyFromDomains(["*"])).toEqual({ allow_out: ["*"] });
  });

  test("wildcard plus a deny drops the wildcard (fail closed)", () => {
    expect(networkPolicyFromDomains(["*"], ["evil.com"])).toEqual({
      allow_out: [],
    });
    expect(
      networkPolicyFromDomains(["*", "api.example.com"], ["evil.com"])
    ).toEqual({ allow_out: ["api.example.com"], deny_out: ["evil.com"] });
  });

  test("Lobu's .suffix grant becomes *.suffix (subdomains only)", () => {
    expect(
      networkPolicyFromDomains(["*.GitHubUserContent.com", ".npmjs.org", "pypi.org"])
    ).toEqual({
      allow_out: ["*.githubusercontent.com", "*.npmjs.org", "pypi.org"],
    });
  });

  test("a wildcard deny also covers its apex (denylist semantics)", () => {
    expect(
      networkPolicyFromDomains([".example.com"], [".internal.example.com"])
    ).toEqual({
      allow_out: ["*.example.com"],
      deny_out: ["*.internal.example.com", "internal.example.com"],
    });
  });

  test("ports are dropped, regex and garbage entries are dropped", () => {
    expect(
      networkPolicyFromDomains([
        "registry.npmjs.org:443",
        "/.*\\.evil\\.com/",
        "bad host",
        42,
      ])
    ).toEqual({ allow_out: ["registry.npmjs.org"] });
  });

  test("a deny entry that cannot be expressed blocks all egress (fail closed)", () => {
    expect(
      networkPolicyFromDomains([".example.com"], ["/^secret\\.example\\.com$/"])
    ).toEqual({ allow_out: [] });
    expect(networkPolicyFromDomains(["github.com"], ["*"])).toEqual({ allow_out: [] });
    expect(networkPolicyFromDomains(["*"], ["bad host"])).toEqual({ allow_out: [] });
  });

  test("extra gateway-derived hosts are added", () => {
    expect(networkPolicyFromDomains([], [], ["cache.nixos.org"])).toEqual({
      allow_out: ["cache.nixos.org"],
    });
  });
});

describe("pandastack execLine", () => {
  // Run the generated line in a real shell: the quoting is the contract.
  function run(line: string): { stdout: string; status: number | null } {
    const r = spawnSync("/bin/sh", ["-c", line], { encoding: "utf8" });
    return { stdout: r.stdout, status: r.status };
  }

  test("the command keeps its own meaning (precedence, quotes, $vars)", () => {
    const dir = `${process.env.TMPDIR ?? "/tmp"}/lobu ps test 'q'`;
    const out = run(
      execLine(dir, `sleep 0 & pwd; echo "$0|$#"; echo 'it''s' '\`x\`'`)
    );
    expect(out.status).toBe(0);
    const lines = out.stdout.trim().split("\n");
    expect(lines[0]).toEndWith("lobu ps test 'q'");
    expect(lines[1]).toMatch(/bash\|0$/);
    expect(lines[2]).toBe("its `x`");
  });

  test("env values are quoted and bad names are skipped", () => {
    const out = run(
      execLine("/tmp", 'printf "%s\\n" "$TOKEN"; echo "${BAD:-unset}"', {
        TOKEN: "a'b $(whoami) `id`",
        "BAD;rm -rf /": "x",
      })
    );
    expect(out.stdout).toBe("a'b $(whoami) `id`\nunset\n");
  });

  test("the exit code is the command's", () => {
    expect(run(execLine("/tmp", "exit 7")).status).toBe(7);
  });
});

function sse(...events: string[]): ReadableStream<Uint8Array> {
  const text = events.join("");
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      // Split mid-event to exercise buffering.
      const mid = Math.floor(text.length / 2);
      c.enqueue(enc.encode(text.slice(0, mid)));
      c.enqueue(enc.encode(text.slice(mid)));
      c.close();
    },
  });
}

describe("pandastack parseExecStream", () => {
  test("collects output and the exit code", async () => {
    const r = await parseExecStream(
      sse(
        ": keep-alive\n\n",
        'event: stdout\ndata: {"chunk":"hel"}\n\n',
        'event: stdout\ndata: {"chunk":"lo\\n"}\n\n',
        'event: stderr\ndata: {"chunk":"warn\\n"}\n\n',
        'event: exit\ndata: {"exit_code":3}\n\n'
      )
    );
    expect(r).toEqual({ stdout: "hello\n", stderr: "warn\n", exitCode: 3, timedOut: false });
  });

  test("a timeout is the command's result, exit 124", async () => {
    const r = await parseExecStream(
      sse('event: error\ndata: {"error":"timeout after 1s","timed_out":true}\n\n')
    );
    expect(r.timedOut).toBe(true);
    expect(r.exitCode).toBe(124);
  });

  test("output past the cap is dropped with a notice; the exit code still arrives", async () => {
    const max = __testOnly.MAX_STREAM_CHARS;
    const big = "x".repeat(max - 2);
    const r = await parseExecStream(
      sse(
        `event: stdout\ndata: ${JSON.stringify({ chunk: big })}\n\n`,
        'event: stdout\ndata: {"chunk":"abcdef"}\n\n',
        'event: stdout\ndata: {"chunk":"more"}\n\n',
        'event: stderr\ndata: {"chunk":"warn\\n"}\n\n',
        'event: exit\ndata: {"exit_code":0}\n\n'
      )
    );
    expect(r.exitCode).toBe(0);
    expect(r.stdout.startsWith(`${big}ab\n[output truncated`)).toBe(true);
    expect(r.stderr).toBe("warn\n");
  });

  test("a stream cut before exit is an infrastructure error, outcome unknown", async () => {
    try {
      await parseExecStream(sse('event: stdout\ndata: {"chunk":"x"}\n\n'));
      throw new Error("expected a throw");
    } catch (e) {
      expect(e).toBeInstanceOf(RuntimeInfrastructureError);
      expect((e as RuntimeInfrastructureError).outcome).toBe("unknown");
      expect((e as RuntimeInfrastructureError).retryable).toBe(false);
    }
  });
});

// A fake PandaStack API, enough for the provider's calls.
function fakeApi() {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const sandboxes: {
    id: string;
    status: string;
    created_at: string;
    metadata: Record<string, string>;
  }[] = [];
  let n = 0;
  let execStatus = 200;
  let execBody =
    'event: stdout\ndata: {"chunk":"ok\\n"}\n\nevent: exit\ndata: {"exit_code":0}\n\n';
  let createStatus = 201;
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: u.pathname, body });
    const json = (v: unknown, status = 200) =>
      new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
    if (method === "GET" && u.pathname === "/v1/sandboxes") return json(sandboxes);
    if (method === "POST" && u.pathname === "/v1/sandboxes") {
      if (createStatus !== 201) return json({ error: "no capacity" }, createStatus);
      const sb = {
        id: `sb-${++n}`,
        status: "running",
        created_at: `2026-12-02T00:00:0${n}Z`,
        metadata: body.metadata,
      };
      sandboxes.push(sb);
      return json(sb, 201);
    }
    if (method === "PUT" && u.pathname.endsWith("/network")) {
      const id = u.pathname.split("/")[3];
      if (!sandboxes.some((sb) => sb.id === id)) return json({ error: "sandbox not found" }, 404);
      return json(body);
    }
    if (method === "DELETE") return new Response(null, { status: 204 });
    if (method === "POST" && u.pathname.endsWith("/exec/stream")) {
      if (execStatus !== 200) {
        const status = execStatus;
        execStatus = 200; // one failure, then the next sandbox answers
        return json({ error: "sandbox not found" }, status);
      }
      return new Response(execBody, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    return json({ error: "unexpected" }, 500);
  }) as typeof fetch;
  return {
    impl,
    calls,
    sandboxes,
    setExecStatus(s: number) {
      execStatus = s;
    },
    setExecBody(body: string) {
      execBody = body;
    },
    setCreateStatus(s: number) {
      createStatus = s;
    },
  };
}

const ctx: RuntimeExecContext = {
  organizationId: "org-1",
  agentId: "agent-1",
  conversationId: "conv-1",
  workspaceDir: "/srv/workspaces/agent-1/conv-1",
  credentials: { values: { apiKey: "ps_test" }, source: "byo" },
  command: "echo hi",
  cwd: undefined,
  allowedDomains: ["github.com"],
  deniedDomains: undefined,
};

describe("pandastack sandboxForRequest", () => {
  afterEach(() => __testOnly.reset());

  test("creates once, then reuses; the network rule rides on the create", async () => {
    const api = fakeApi();
    const client = new PandaStackClient("k", "https://ps.test", api.impl);
    const policy = networkPolicyFromDomains(ctx.allowedDomains);
    const id1 = await __testOnly.sandboxForRequest(client, ctx, policy);
    // Created with the rule: no PUT.
    expect(api.calls.some((c) => c.method === "PUT")).toBe(false);
    const id2 = await __testOnly.sandboxForRequest(client, ctx, policy);
    expect(id1).toBe(id2);
    const creates = api.calls.filter((c) => c.method === "POST" && c.path === "/v1/sandboxes");
    expect(creates).toHaveLength(1);
    const createBody = creates[0]?.body as Record<string, any>;
    expect(createBody.network).toEqual({ allow_out: ["github.com"] });
    expect(createBody.persistent).toBe(true);
    expect(createBody.metadata["lobu.sandbox"]).toBe(stableSandboxName(ctx));
  });

  test("a reused sandbox gets its rule again, even when unchanged (another replica may have changed it)", async () => {
    const api = fakeApi();
    const client = new PandaStackClient("k", "https://ps.test", api.impl);
    const policy = { allow_out: ["github.com"] };
    await __testOnly.sandboxForRequest(client, ctx, policy);
    await __testOnly.sandboxForRequest(client, ctx, policy);
    await __testOnly.sandboxForRequest(client, ctx, policy);
    const puts = api.calls.filter((c) => c.method === "PUT");
    expect(puts).toHaveLength(2);
    expect(puts[1]?.body).toEqual(policy);
  });

  test("a changed allow list is PUT to the existing sandbox", async () => {
    const api = fakeApi();
    const client = new PandaStackClient("k", "https://ps.test", api.impl);
    await __testOnly.sandboxForRequest(client, ctx, { allow_out: ["github.com"] });
    await __testOnly.sandboxForRequest(client, ctx, { allow_out: [] });
    const puts = api.calls.filter((c) => c.method === "PUT");
    expect(puts).toHaveLength(1);
    expect(puts[0]?.body).toEqual({ allow_out: [] });
  });

  test("another replica's sandbox is found by name, not duplicated", async () => {
    const api = fakeApi();
    api.sandboxes.push({
      id: "theirs",
      status: "hibernated",
      created_at: "2026-12-01T00:00:00Z",
      metadata: { "lobu.sandbox": stableSandboxName(ctx) },
    });
    const client = new PandaStackClient("k", "https://ps.test", api.impl);
    const id = await __testOnly.sandboxForRequest(client, ctx, { allow_out: ["github.com"] });
    expect(id).toBe("theirs");
    expect(api.calls.some((c) => c.method === "POST")).toBe(false);
    // Not created by us, so its rule is unknown: it is set.
    expect(api.calls.filter((c) => c.method === "PUT")).toHaveLength(1);
  });

  test("a create race keeps the older sandbox and deletes ours", async () => {
    const api = fakeApi();
    const client = new PandaStackClient("k", "https://ps.test", api.impl);
    // The other replica's create lands between our list and our create.
    const realImpl = api.impl;
    let injected = false;
    const racing = (async (url: string | URL | Request, init?: RequestInit) => {
      if (!injected && init?.method === "POST" && new URL(String(url)).pathname === "/v1/sandboxes") {
        injected = true;
        api.sandboxes.push({
          id: "older",
          status: "running",
          created_at: "2026-12-01T00:00:00Z",
          metadata: { "lobu.sandbox": stableSandboxName(ctx) },
        });
      }
      return realImpl(url, init);
    }) as typeof fetch;
    const raced = new PandaStackClient("k", "https://ps.test", racing);
    const id = await __testOnly.sandboxForRequest(raced, ctx, { allow_out: [] });
    expect(id).toBe("older");
    expect(api.calls.some((c) => c.method === "DELETE" && c.path === "/v1/sandboxes/sb-1")).toBe(true);
    void client;
  });
});

describe("pandastack provider exec", () => {
  afterEach(() => __testOnly.reset());

  test("a missing API key fails before anything runs", async () => {
    try {
      await pandastackGatewayRuntimeProvider.exec({
        ...ctx,
        credentials: { values: {}, source: "system" },
      });
      throw new Error("expected a throw");
    } catch (e) {
      expect(e).toBeInstanceOf(RuntimeInfrastructureError);
      expect((e as RuntimeInfrastructureError).outcome).toBe("not_started");
    }
  });

  function useFake(api: ReturnType<typeof fakeApi>) {
    __testOnly.setClientFactory(
      (key) => new PandaStackClient(key, "https://ps.test", api.impl)
    );
  }

  test("runs the command and returns its output", async () => {
    const api = fakeApi();
    useFake(api);
    const r = await pandastackGatewayRuntimeProvider.exec(ctx);
    expect(r.stdout).toBe("ok\n");
    expect(r.exitCode).toBe(0);
    expect(r.meta?.id).toBe("sb-1");
  });

  test("an exec 404 drops the cached id and looks the sandbox up again, once", async () => {
    const api = fakeApi();
    useFake(api);
    await pandastackGatewayRuntimeProvider.exec(ctx);
    api.setExecStatus(404);
    const r = await pandastackGatewayRuntimeProvider.exec(ctx);
    expect(r.exitCode).toBe(0);
    expect(r.meta?.id).toBe("sb-1");
    // The retry listed the account's sandboxes instead of trusting the cache.
    expect(api.calls.filter((c) => c.method === "GET")).toHaveLength(3);
  });

  test("a cached sandbox deleted since the last command is created again, not stuck", async () => {
    const api = fakeApi();
    useFake(api);
    await pandastackGatewayRuntimeProvider.exec(ctx);
    api.sandboxes.splice(0); // reaped or deleted: the network PUT answers 404
    const r = await pandastackGatewayRuntimeProvider.exec(ctx);
    expect(r.exitCode).toBe(0);
    expect(r.meta?.id).toBe("sb-2");
    const again = await pandastackGatewayRuntimeProvider.exec(ctx);
    expect(again.meta?.id).toBe("sb-2");
    const creates = api.calls.filter((c) => c.method === "POST" && c.path === "/v1/sandboxes");
    expect(creates).toHaveLength(2);
  });

  test("a timeout returns exit 124 and says so on stderr", async () => {
    const api = fakeApi();
    api.setExecBody('event: error\ndata: {"error":"timeout after 3s","timed_out":true}\n\n');
    useFake(api);
    const r = await pandastackGatewayRuntimeProvider.exec({ ...ctx, timeoutMs: 3000 });
    expect(r.exitCode).toBe(124);
    expect(r.stderr).toContain("Command timed out after 3s and was stopped.");
  });

  test("a failed create is not_started", async () => {
    const api = fakeApi();
    api.setCreateStatus(503);
    useFake(api);
    try {
      await pandastackGatewayRuntimeProvider.exec(ctx);
      throw new Error("expected a throw");
    } catch (e) {
      expect(e).toBeInstanceOf(RuntimeInfrastructureError);
      expect((e as RuntimeInfrastructureError).outcome).toBe("not_started");
    }
  });

  test("a stream that breaks mid-command is unknown (it may have run)", async () => {
    const api = fakeApi();
    api.setExecBody('event: stdout\ndata: {"chunk":"partial"}\n\n');
    useFake(api);
    try {
      await pandastackGatewayRuntimeProvider.exec(ctx);
      throw new Error("expected a throw");
    } catch (e) {
      expect(e).toBeInstanceOf(RuntimeInfrastructureError);
      expect((e as RuntimeInfrastructureError).outcome).toBe("unknown");
    }
  });

  test("declares one secret credential field", () => {
    expect(pandastackGatewayRuntimeProvider.id).toBe("pandastack");
    expect(pandastackGatewayRuntimeProvider.credentialFields).toEqual([
      {
        key: "apiKey",
        systemEnvVar: "PANDASTACK_API_KEY",
        required: true,
        secret: true,
        label: "API key",
      },
    ]);
  });
});
