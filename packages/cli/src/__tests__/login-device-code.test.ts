import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

// The artifact smoke runs this same flow against the isolated npm install.
const cli =
  process.env.LOBU_TEST_CLI ?? resolve(import.meta.dir, "../../bin/lobu.js");

describe("device-code login under Node", () => {
  for (const { columns, approvalDelayMs, clientName } of [
    { columns: 0, approvalDelayMs: 0 },
    { columns: 80, approvalDelayMs: 0 },
    { columns: 80, approvalDelayMs: 6 * 60 * 1000 },
    {
      columns: 80,
      approvalDelayMs: 0,
      clientName: "Market pipeline supervisor",
    },
  ]) {
    test(`saves credentials with ${columns} columns, ${approvalDelayMs}ms approval delay and client name ${clientName ?? "(default)"}`, async () => {
      const scratch = await mkdtemp(join(tmpdir(), "lobu-login-"));
      const calls: string[] = [];
      const registeredNames: unknown[] = [];
      let polls = 0;
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          const { origin, pathname } = new URL(request.url);
          calls.push(pathname);
          switch (pathname) {
            case "/.well-known/oauth-authorization-server":
              return Response.json({
                issuer: origin,
                registration_endpoint: `${origin}/register`,
                device_authorization_endpoint: `${origin}/device`,
                token_endpoint: `${origin}/token`,
                userinfo_endpoint: `${origin}/userinfo`,
                grant_types_supported: [
                  "urn:ietf:params:oauth:grant-type:device_code",
                ],
              });
            case "/register":
              registeredNames.push(
                ((await request.json()) as { client_name?: unknown })
                  .client_name
              );
              return Response.json({ client_id: "test-client" });
            case "/device":
              return Response.json({
                device_code: "test-device",
                user_code: "TEST-CODE",
                verification_uri: `${origin}/approve`,
                expires_in: 900,
                interval: 1,
              });
            case "/token":
              polls++;
              return polls < 4
                ? Response.json(
                    { error: "authorization_pending" },
                    { status: 400 }
                  )
                : Response.json({
                    access_token: "test-access",
                    refresh_token: "test-refresh",
                    expires_in: 3600,
                  });
            case "/userinfo":
              return Response.json({
                sub: "test-user",
                email: "test@example.com",
              });
            default:
              return new Response("Not found", { status: 404 });
          }
        },
      });
      try {
        // Match the TTY state of `script ... </dev/null`, including its zero
        // width. Keep Ora, timers, HTTP and credential writes real. Cursor
        // methods are sinks so an infinite redraw cannot flood test output.
        const preload = join(scratch, "terminal.mjs");
        await writeFile(
          preload,
          `for (const stream of [process.stdin, process.stdout, process.stderr]) {
            Object.defineProperty(stream, "isTTY", { value: true });
          }
          process.stderr.columns = ${columns};
          process.stderr.cursorTo = () => true;
          process.stderr.moveCursor = () => true;
          process.stderr.clearLine = () => true;
          process.stdin.setRawMode = () => process.stdin;
          const now = Date.now.bind(Date);
          let elapsed = 0;
          Date.now = () => now() + elapsed;
          const fetch = globalThis.fetch;
          globalThis.fetch = async (...args) => {
            const response = await fetch(...args);
            if (response.url.endsWith('/token') && response.status === 400) {
              elapsed = ${approvalDelayMs};
            }
            return response;
          };
          `
        );
        const child = spawn(
          "node",
          [
            "--import",
            pathToFileURL(preload).href,
            cli,
            "login",
            ...(clientName ? ["--client-name", clientName] : []),
          ],
          {
            stdio: ["ignore", "pipe", "pipe"],
            env: {
              ...process.env,
              HOME: scratch,
              LOBU_API_URL: server.url.origin,
              LOBU_CONTEXT: "lobu",
              TERM: "xterm",
              CI: undefined,
            },
          }
        );
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => {
          stdout += chunk;
        });
        child.stderr.on("data", (chunk) => {
          stderr += chunk;
        });
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          child.kill("SIGKILL");
        }, 30_000);
        const exitCode = await new Promise<number | null>((resolve, reject) => {
          child.on("error", reject);
          child.on("close", resolve);
        }).finally(() => clearTimeout(timer));
        expect({ timedOut, exitCode, calls, stdout, stderr }).toMatchObject({
          timedOut: false,
          exitCode: 0,
          calls: [
            "/.well-known/oauth-authorization-server",
            "/register",
            "/device",
            "/token",
            "/token",
            "/token",
            "/token",
            "/userinfo",
          ],
        });
        expect(registeredNames).toEqual([clientName ?? "Lobu CLI"]);
        expect(stdout + stderr).toContain("Logged in to lobu.");
        expect(stderr).toContain("Waiting for authorization...");
        const saved = JSON.parse(
          await readFile(join(scratch, ".config/lobu/credentials.json"), "utf8")
        );
        expect(saved.contexts.lobu).toMatchObject({
          accessToken: "test-access",
          refreshToken: "test-refresh",
          email: "test@example.com",
          userId: "test-user",
          oauth: { clientId: "test-client" },
        });
      } finally {
        server.stop(true);
        await rm(scratch, { recursive: true, force: true });
      }
    }, 45_000);
  }
});

describe("OAuth client registration across logins", () => {
  // Mirrors the Lobu issuer: registration is open (RFC 7591) and the device
  // authorization endpoint answers an unknown client_id with 400
  // `invalid_client` (`authenticateClient` in server/src/auth/oauth/provider.ts).
  async function withIssuer(
    run: (issuer: {
      lobu: (...args: string[]) => Promise<void>;
      loginFails: (...args: string[]) => Promise<void>;
      nextGrant: (result: "deny" | "cancel" | "reuse") => void;
      activeTokens: Set<string>;
      registeredNames: string[];
      deviceClientIds: string[];
      forget: (clientId: string) => void;
      /** Answer the next `count` discoveries together, so those logins overlap. */
      holdDiscovery: (count: number) => void;
      configFile: (name: string) => string;
    }) => Promise<void>,
    {
      // Hold registration answers until this many have arrived, so the logins
      // that sent them save at the same moment.
      registerBarrier = 1,
      registrationDelayMs = 0,
      // How long each `invalid_client` answer waits, in arrival order.
      rejectionDelaysMs = [],
    }: {
      registerBarrier?: number;
      registrationDelayMs?: number;
      rejectionDelaysMs?: number[];
    } = {}
  ) {
    const scratch = await mkdtemp(join(tmpdir(), "lobu-login-reuse-"));
    const registeredNames: string[] = [];
    const deviceClientIds: string[] = [];
    const activeTokens = new Set<string>();
    let grant = 0;
    let next: "deny" | "cancel" | "reuse" | undefined;
    let cancelLogin: (() => void) | undefined;
    const known = new Set<string>();
    let rejections = 0;
    let discoveryHold:
      | { remaining: number; release: () => void; all: Promise<void> }
      | undefined;
    let releaseRegistrations: () => void = () => undefined;
    const registrationsArrived = new Promise<void>((resolve) => {
      releaseRegistrations = resolve;
    });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const { origin, pathname } = new URL(request.url);
        switch (pathname) {
          case "/.well-known/oauth-authorization-server":
            if (discoveryHold) {
              const hold = discoveryHold;
              if (--hold.remaining === 0) {
                discoveryHold = undefined;
                hold.release();
              }
              await hold.all;
            }
            return Response.json({
              issuer: origin,
              registration_endpoint: `${origin}/register`,
              device_authorization_endpoint: `${origin}/device`,
              token_endpoint: `${origin}/token`,
              revocation_endpoint: `${origin}/revoke`,
              userinfo_endpoint: `${origin}/userinfo`,
              grant_types_supported: [
                "urn:ietf:params:oauth:grant-type:device_code",
              ],
            });
          case "/register": {
            const body = (await request.json()) as { client_name: string };
            registeredNames.push(body.client_name);
            const clientId = `client-${registeredNames.length}`;
            known.add(clientId);
            if (registeredNames.length >= registerBarrier) {
              releaseRegistrations();
            }
            await registrationsArrived;
            await delay(registrationDelayMs);
            return Response.json(
              { client_id: clientId, client_secret: `secret-${clientId}` },
              { status: 201 }
            );
          }
          case "/device": {
            const { client_id } = (await request.json()) as {
              client_id: string;
            };
            deviceClientIds.push(client_id);
            if (!known.has(client_id)) {
              await delay(rejectionDelaysMs[rejections++] ?? 0);
              return Response.json(
                {
                  error: "invalid_client",
                  error_description: "Unknown client_id",
                },
                { status: 400 }
              );
            }
            return Response.json({
              device_code: "test-device",
              user_code: "TEST-CODE",
              verification_uri: `${origin}/approve`,
              expires_in: 900,
              interval: 1,
            });
          }
          case "/token": {
            const outcome = next;
            next = undefined;
            if (outcome === "deny") {
              return Response.json({ error: "access_denied" }, { status: 400 });
            }
            if (outcome === "cancel") {
              // The supervisor cancels while the exchange is in flight.
              cancelLogin?.();
              await delay(100);
            }
            if (outcome !== "reuse") grant++;
            const access = `access-${grant}`;
            const refresh = `refresh-${grant}`;
            activeTokens.add(access);
            activeTokens.add(refresh);
            return Response.json({
              access_token: access,
              refresh_token: refresh,
              expires_in: 3600,
            });
          }
          case "/revoke": {
            const { token } = (await request.json()) as { token: string };
            activeTokens.delete(token);
            return new Response(null, { status: 200 });
          }
          case "/userinfo":
            return Response.json({
              sub: "test-user",
              email: "test@example.com",
            });
          default:
            return new Response("Not found", { status: 404 });
        }
      },
    });
    const invoke = async (expectedExit: number, ...args: string[]) => {
      const child = spawn("node", [cli, ...args], {
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          HOME: scratch,
          LOBU_API_URL: server.url.origin,
          LOBU_CONTEXT: "lobu",
          LOBU_API_TOKEN: "",
          CI: undefined,
        },
      });
      if (next === "cancel") cancelLogin = () => child.kill("SIGTERM");
      let output = "";
      child.stdout.on("data", (chunk) => {
        output += chunk;
      });
      child.stderr.on("data", (chunk) => {
        output += chunk;
      });
      const exitCode = await new Promise<number | null>((done, reject) => {
        child.on("error", reject);
        child.on("close", done);
      });
      expect({ args, exitCode, output }).toMatchObject({
        exitCode: expectedExit,
      });
    };
    try {
      await run({
        lobu: (...args) => invoke(0, ...args),
        loginFails: (...args) => invoke(1, "login", "--force", ...args),
        nextGrant: (result) => {
          next = result;
        },
        activeTokens,
        registeredNames,
        deviceClientIds,
        forget: (clientId) => known.delete(clientId),
        holdDiscovery: (count) => {
          let release: () => void = () => undefined;
          const all = new Promise<void>((resolve) => {
            release = resolve;
          });
          discoveryHold = { remaining: count, release, all };
        },
        configFile: (name) => join(scratch, ".config/lobu", name),
      });
    } finally {
      server.stop(true);
      await rm(scratch, { recursive: true, force: true });
    }
  }

  async function savedClientId(configFile: (name: string) => string) {
    const saved = JSON.parse(
      await readFile(configFile("credentials.json"), "utf8")
    );
    return saved.contexts.lobu.oauth.clientId as string;
  }

  test("forced login keeps the working grant on denial or invalid input and retires it only on replacement", async () => {
    await withIssuer(
      async ({ lobu, loginFails, nextGrant, activeTokens, configFile }) => {
        const saved = async () =>
          JSON.parse(await readFile(configFile("credentials.json"), "utf8"))
            .contexts.lobu;
        await lobu("login");
        const original = await saved();
        const firstGrant = new Set([
          original.accessToken,
          original.refreshToken,
        ]);
        nextGrant("deny");
        await loginFails();
        expect(await saved()).toEqual(original);
        expect(activeTokens).toEqual(firstGrant);
        await loginFails("--token", " ");
        expect(await saved()).toEqual(original);
        expect(activeTokens).toEqual(firstGrant);

        nextGrant("reuse");
        await lobu("login", "--force");
        expect(activeTokens).toEqual(firstGrant);
        await lobu("login", "--force");
        const replacement = await saved();
        expect(replacement.accessToken).not.toBe(original.accessToken);
        expect(activeTokens).toEqual(
          new Set([replacement.accessToken, replacement.refreshToken])
        );
        await lobu("login", "--force", "--token", "synthetic-pat");
        expect((await saved()).accessToken).toBe("synthetic-pat");
        expect(activeTokens.size).toBe(0);
      }
    );
  }, 45_000);

  test("cancelling a forced login during the exchange preserves the previous session", async () => {
    await withIssuer(
      async ({ lobu, loginFails, nextGrant, activeTokens, configFile }) => {
        await lobu("login");
        const file = configFile("credentials.json");
        const before = await readFile(file, "utf8");
        const { accessToken, refreshToken } = JSON.parse(before).contexts.lobu;
        nextGrant("cancel");
        await loginFails("--wait-for-approval");
        expect(await readFile(file, "utf8")).toBe(before);
        expect(activeTokens).toEqual(new Set([accessToken, refreshToken]));
      }
    );
  }, 30_000);

  test("a logout between two logins keeps one registration", async () => {
    await withIssuer(async ({ lobu, registeredNames, configFile }) => {
      await lobu("login");
      await lobu("logout");
      await expect(readFile(configFile("credentials.json"))).rejects.toThrow();
      await lobu("login");

      expect(registeredNames).toEqual(["Lobu CLI"]);
      expect(await savedClientId(configFile)).toBe("client-1");
      // The kept registration carries a client secret, so it is as private as
      // the credentials file.
      const saved = await readdir(configFile("oauth-clients"));
      expect(saved).toHaveLength(1);
      expect(
        (await stat(join(configFile("oauth-clients"), saved[0]))).mode & 0o777
      ).toBe(0o600);
    });
  }, 45_000);

  test("a registration the issuer no longer knows is replaced exactly once", async () => {
    await withIssuer(
      async ({
        lobu,
        registeredNames,
        deviceClientIds,
        forget,
        configFile,
      }) => {
        await lobu("login");
        forget("client-1");
        await lobu("login", "--force");

        expect(registeredNames).toEqual(["Lobu CLI", "Lobu CLI"]);
        expect(deviceClientIds).toEqual(["client-1", "client-1", "client-2"]);
        expect(await savedClientId(configFile)).toBe("client-2");

        // The replacement is what later logins reuse.
        await lobu("logout");
        await lobu("login");
        expect(registeredNames).toHaveLength(2);
        expect(await savedClientId(configFile)).toBe("client-2");
      }
    );
  }, 60_000);

  test("each client name keeps its own registration", async () => {
    await withIssuer(async ({ lobu, registeredNames, configFile }) => {
      await lobu("login");
      await lobu(
        "login",
        "--force",
        "--client-name",
        "Market pipeline supervisor"
      );
      expect(await savedClientId(configFile)).toBe("client-2");
      await lobu("login", "--force");

      expect(registeredNames).toEqual([
        "Lobu CLI",
        "Market pipeline supervisor",
      ]);
      expect(await savedClientId(configFile)).toBe("client-1");
    });
  }, 60_000);

  test("concurrent logins under different client names keep every registration", async () => {
    const names = [
      "Lobu CLI",
      "Market pipeline supervisor",
      "Nightly digest",
      "Inbox triage",
    ];
    await withIssuer(
      async ({ lobu, registeredNames }) => {
        await Promise.all(
          names.map((name) => lobu("login", "--force", "--client-name", name))
        );
        expect([...registeredNames].sort()).toEqual([...names].sort());

        for (const name of names) {
          await lobu("login", "--force", "--client-name", name);
        }
        expect(registeredNames).toHaveLength(names.length);
      },
      { registerBarrier: names.length }
    );
  }, 90_000);

  test("concurrent logins under one client name register once", async () => {
    await withIssuer(
      async ({ lobu, registeredNames, deviceClientIds, holdDiscovery }) => {
        holdDiscovery(2);
        await Promise.all([
          lobu("login", "--context", "first"),
          lobu("login", "--context", "second"),
        ]);

        expect(registeredNames).toEqual(["Lobu CLI"]);
        expect(deviceClientIds).toEqual(["client-1", "client-1"]);
      },
      { registrationDelayMs: 500 }
    );
  }, 45_000);

  test("a late rejection keeps the replacement another login saved", async () => {
    await withIssuer(
      async ({
        lobu,
        registeredNames,
        deviceClientIds,
        forget,
        holdDiscovery,
        configFile,
      }) => {
        await lobu("login");
        forget("client-1");
        holdDiscovery(2);
        await Promise.all([
          lobu("login", "--context", "first"),
          lobu("login", "--context", "second"),
        ]);

        // Both offered client-1 before either rejection arrived. The first
        // rejection registered client-2; the late one found it saved and used
        // it instead of registering again.
        expect(registeredNames).toEqual(["Lobu CLI", "Lobu CLI"]);
        expect([...deviceClientIds].sort()).toEqual([
          "client-1",
          "client-1",
          "client-1",
          "client-2",
          "client-2",
        ]);
        const dir = configFile("oauth-clients");
        const files = await readdir(dir);
        expect(files).toHaveLength(1);
        expect(
          JSON.parse(await readFile(join(dir, files[0]), "utf8")).clientId
        ).toBe("client-2");
      },
      { rejectionDelaysMs: [500, 1500] }
    );
  }, 45_000);
});
