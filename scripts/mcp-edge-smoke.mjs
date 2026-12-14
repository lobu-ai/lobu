/** Read-only wire checks. A CDN denial is not an MCP authentication challenge.
 * Only the default production target expands to the other public entry points.
 * A candidate image or a custom deployment must never probe unrelated hosts.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

const app = "https://app.lobu.ai";
const base = new URL(process.argv[2]).href.replace(/\/$/, "");
const apex = "https://lobu.ai";
const api = "https://api.lobu.ai";
const production = base === app;
// A nonexistent slug exercises routing without signing in or assuming that a
// real workspace is private (public workspaces can initialize anonymously).
const slug = `edge-smoke-${randomBytes(10).toString("hex")}`;
const workspace = `https://${slug}.lobu.ai`;
const origins = production ? [app, apex, api, workspace] : [base];
// Same HTTP stack, different client headers. Cloudflare can allow curl while
// blocking Python before the gateway even sees a request.
const agents = production
  ? ["Python-urllib/3.10", "curl/7.81.0", "node"]
  : ["node"];
const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: {} };

async function probe(origin, agent) {
  async function check(path, body, status, verify) {
    const url = origin + path;
    const headers = { "user-agent": agent };
    if (path.startsWith("/mcp"))
      headers.accept = "application/json, text/event-stream";
    if (body) headers["content-type"] = "application/json";
    try {
      const response = await fetch(url, {
        method: body ? "POST" : "GET",
        headers,
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      });
      const text = await response.text();
      assert.equal(
        response.status,
        status,
        `HTTP ${response.status}, expected ${status} (ray ${response.headers.get("cf-ray") ?? "-"})`
      );
      verify(response.headers, text);
    } catch (error) {
      console.error(`FAIL ${agent} ${url} — ${error.message}`);
      process.exitCode = 1;
    }
  }

  // An embedded gateway listening on 127.0.0.1 can advertise localhost.
  // Keep production audiences exact, including scheme, host and path.
  const resources = [origin];
  if (new URL(origin).hostname === "127.0.0.1")
    resources.push(origin.replace("127.0.0.1", "localhost"));
  const issuers = [app, apex, api, workspace].includes(origin)
    ? [app]
    : resources;
  const metadata = "/.well-known/oauth-protected-resource";
  const invalidRequest = (_, text) =>
    assert.equal(JSON.parse(text).error, "invalid_request");
  for (const path of ["/mcp", `/mcp/${slug}`]) {
    if (origin === workspace || path !== "/mcp") {
      await check(path, initialize, 404, invalidRequest);
    } else {
      await check(path, initialize, 401, (headers) => {
        const challenge = headers.get("www-authenticate") ?? "";
        assert.match(challenge, /^Bearer /i);
        assert.ok(
          resources.some((host) =>
            challenge.includes(`resource_metadata="${host}${metadata}${path}"`)
          ),
          "wrong or missing resource metadata challenge"
        );
      });
    }
    await check(metadata + path, undefined, 200, (_, text) => {
      const data = JSON.parse(text);
      assert.ok(
        resources.some((host) => data.resource === host + path),
        "incorrect MCP resource"
      );
      assert.ok(
        Array.isArray(data.authorization_servers) &&
          issuers.some((issuer) => data.authorization_servers.includes(issuer)),
        "missing authorization server"
      );
    });
  }

  // The gateway also mounts /mcp/:slug/. GET is how agents probe the
  // endpoint before starting a new device authorization.
  await check(`/mcp/${slug}/`, undefined, 404, invalidRequest);

  await check(
    "/.well-known/oauth-authorization-server",
    undefined,
    200,
    (_, text) => {
      const data = JSON.parse(text);
      assert.equal(data.issuer, origin === apex ? app : origin);
      assert.equal(data.token_endpoint, `${data.issuer}/oauth/token`);
    }
  );
  await check("/auth.md", undefined, 200, (headers, text) => {
    assert.match(headers.get("content-type") ?? "", /^text\/markdown\b/i);
    assert.ok(text.trim());
  });
  // The apex advertises app as the issuer and doesn't proxy token requests.
  // Empty bodies lack the required client_id/grant_type and cannot issue codes.
  if (origin !== apex) {
    await check("/oauth/device_authorization", {}, 400, invalidRequest);
    await check("/oauth/token", {}, 400, invalidRequest);
  }
}

for (const agent of agents) {
  await Promise.all(origins.map((origin) => probe(origin, agent)));
}
if (!process.exitCode)
  console.log(
    `MCP and OAuth passed on ${origins.length} host(s) with ${agents.length} client profile(s)`
  );
