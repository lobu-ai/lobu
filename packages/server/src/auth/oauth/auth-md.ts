/**
 * The auth.md agent-registration document (https://auth.md style).
 *
 * Served as Markdown at GET /auth.md. It tells an agent how to register on a
 * user's behalf against this Lobu deployment. We implement only the
 * "user_claimed" flow (the user approves a device code, optionally reaching it
 * through an emailed sign-in link) on top of the standard OAuth device-code
 * grant — there is no ID-JAG "agent_verified" flow.
 *
 * The document is generated from the deployment's base URL so the endpoint
 * examples are correct for self-hosted installs, not just lobu.ai.
 */
export function buildAuthMd(baseUrl: string): string {
  return `# auth.md

This document tells an agent how to register on a user's behalf against this
Lobu deployment. Resource server and authorization server are the same origin:
\`${baseUrl}\`.

We support one registration flow today: **user_claimed** — the agent shows the
user a short code and the user approves it while signed in to Lobu (optionally
reaching the approval screen through an emailed sign-in link). There is no
agent-attested (ID-JAG) zero-touch flow; do not attempt one.

## Discover

- Protected Resource Metadata: \`GET ${baseUrl}/.well-known/oauth-protected-resource\`
  (also surfaced via the \`WWW-Authenticate\` header on a 401).
- Authorization Server Metadata: \`GET ${baseUrl}/.well-known/oauth-authorization-server\`.
  The \`agent_auth\` block lists the endpoints and \`flows_supported\` for agent
  registration.

## Register (user_claimed)

1. Register a client (RFC 7591):
   \`\`\`http
   POST ${baseUrl}/oauth/register
   Content-Type: application/json

   { "client_name": "<your agent>", "grant_types": ["urn:ietf:params:oauth:grant-type:device_code", "refresh_token"], "token_endpoint_auth_method": "client_secret_post" }
   \`\`\`
   Response includes \`client_id\`, \`client_secret\`, and
   \`client_secret_expires_at\` (one year after registration).

   Register with \`client_secret_post\` when you can store a secret durably.
   Send \`client_secret\` on every call to \`${baseUrl}/oauth/token\`; it is
   required and checked each time. Send it in the request body, or as HTTP
   Basic credentials if you registered with \`client_secret_basic\`. Your
   refresh token then stays the same across refreshes. If you cannot store a
   secret, register with \`"token_endpoint_auth_method": "none"\` (the
   default) instead; you are then a public client and your refresh token
   rotates on every refresh. Any other method is rejected with
   \`invalid_client_metadata\`.

2. Start a device authorization (RFC 8628):
   \`\`\`http
   POST ${baseUrl}/oauth/device_authorization
   Content-Type: application/json

   { "client_id": "<client_id>", "scope": "mcp:read mcp:write", "resource": "${baseUrl}/mcp" }
   \`\`\`
   A confidential client may include \`client_secret\` here too; a wrong one
   is rejected with \`invalid_client\`.
   \`resource\` (RFC 8707) is required for MCP device grants and binds the
   token's audience to that exact MCP endpoint. If you already know which
   workspace the user means, use \`${baseUrl}/mcp/<workspace-slug>\`; the grant
   is then limited to that workspace. Otherwise use \`${baseUrl}/mcp\` and the
   user chooses which workspaces to grant when approving. Never guess a
   workspace from a hostname: a workspace subdomain's \`/mcp\` is that
   workspace's endpoint, so use it only when the user means that workspace.

   Response:
   \`\`\`json
   { "device_code": "<device_code>", "user_code": "WDJB-MJHT", "verification_uri": "${baseUrl}/oauth/device", "verification_uri_complete": "${baseUrl}/oauth/device?user_code=WDJB-MJHT", "expires_in": 900, "interval": 5 }
   \`\`\`
   \`device_code\` is your secret for polling; never show it to anyone. The
   request expires after \`expires_in\` seconds; poll no faster than
   \`interval\` seconds.

   **Always show the user the \`user_code\` and \`verification_uri\`**, e.g.
   "Open ${baseUrl}/oauth/device and enter WDJB-MJHT." They can approve on any
   device where they are signed in to Lobu (the page asks them to sign in
   first if needed). You may also share \`verification_uri_complete\`, which
   pre-fills the code. Neither URL carries a sign-in secret: a link preview
   cannot use it up, and approving still requires the user's own session.

3. Optionally, also email the user a link to the approval screen. This is in
   addition to showing the code, never instead of it:
   \`\`\`http
   POST ${baseUrl}/oauth/device/email
   Content-Type: application/json

   { "user_code": "<user_code>", "email": "<user email>" }
   \`\`\`
   Returns \`202\` while the \`user_code\` is still pending and unclaimed; once
   someone has opened its consent screen the code is bound to them and this
   returns \`invalid_grant\`. The response never reveals whether the email
   already has an account. Lobu emails the user a sign-in link that signs them
   in (creating the account on first use) and lands them on the approval screen
   for this request.

   Never forward, paste, or relay that emailed sign-in link into a chat or any
   other channel. It is a personal, single-use sign-in link meant only for the
   recipient's inbox; anyone who opens it can use it up or sign in as the
   recipient. Share the \`user_code\` and \`verification_uri\` instead.

4. Poll the token endpoint until the user approves:
   \`\`\`http
   POST ${baseUrl}/oauth/token
   Content-Type: application/json

   { "grant_type": "urn:ietf:params:oauth:grant-type:device_code", "device_code": "<device_code>", "client_id": "<client_id>", "client_secret": "<client_secret>", "resource": "${baseUrl}/mcp" }
   \`\`\`
   Omit \`client_secret\` only if you registered with \`none\`.
   The \`resource\` must repeat the exact value sent to
   \`/oauth/device_authorization\`; a mismatch is rejected.
   While pending you get \`{ "error": "authorization_pending" }\` (back off on
   \`slow_down\`). On approval you get \`access_token\` (+ \`refresh_token\`),
   scoped to what the user granted.

## Use the credential

Send \`Authorization: Bearer <access_token>\` to the MCP endpoint you named in
\`resource\`. The token is bound to that endpoint; REST API routes reject it.
Except on a workspace subdomain, a token for \`/mcp\` also works on
\`/mcp/<workspace-slug>\` on the same host for each workspace the user granted.
A token for one workspace works only there.
Access tokens last 24 hours; use the refresh token to get a new one.

### Talk MCP

The endpoint you named in \`resource\` speaks MCP over HTTP (JSON-RPC 2.0).
Every call is a POST to that exact URL with \`Authorization: Bearer
<access_token>\`, \`Content-Type: application/json\`, and \`Accept:
application/json, text/event-stream\`.

Your first call must be \`initialize\`:

\`\`\`http
POST ${baseUrl}/mcp

{ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "<your agent>", "version": "<version>" } } }
\`\`\`

The response carries a \`Mcp-Session-Id\` header; send it on every later
call. Read \`result.instructions\` before anything else: it lists the
workspaces this grant covers, the current tool guide, and anything waiting
for you. Then send \`{ "jsonrpc": "2.0", "method":
"notifications/initialized" }\` and discover tools with \`tools/list\`.
Calling any other method first is rejected with \`Server not initialized\`.

## Your first call

Verify the setup end to end before telling the user it worked:

1. \`tools/list\` — you should see \`search_memory\`, \`search_sdk\`,
   \`query_sdk\`, \`query_sql\`, \`run_sdk\`, \`open_view\`,
   \`get_approval\`.
2. List the user's connected sources:

   \`\`\`json
   { "jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": { "name": "query_sdk", "arguments": { "title": "List sources", "script": "export default async (ctx, client) => { const r = await client.connections.list(); return r.connections.map(c => ({ id: c.id, connector: c.connector_key, status: c.status })); }" } } }
   \`\`\`

   \`query_sdk\` scripts are TypeScript with \`export default async (ctx,
   client) => { ... }\`. Where \`client\` runs depends on your grant. A
   token authorized against \`${baseUrl}/mcp/<workspace-slug>\` (or a
   workspace subdomain) is bound to that workspace; call
   \`client.connections.list()\` directly as above, and do not call
   \`client.org\` — it is rejected on a scoped token. The same holds when you
   call \`/mcp/<workspace-slug>\` with a bare \`/mcp\` token. A token authorized
   against the bare \`${baseUrl}/mcp\` and used there with one granted workspace also runs
   there directly; with several granted workspaces it must select one first:
   \`const ws = await client.org('<granted-workspace-slug>')\`, then
   \`ws.connections.list()\`. \`initialize\`'s instructions list the
   granted workspaces.
3. If there are no sources yet, ask the user which one to connect and send
   them to \`${baseUrl}/<workspace>/connectors\` to add it — browser
   sign-ins happen there, not in chat. Then re-run step 2 to confirm it
   shows up.

Setup verification ends at that read-only listing; do not run operations
just to prove the setup works. When the user asks for a task that needs a
source, discover what it can do with \`operations.listAvailable\` and run
the operation through \`operations.execute\` in \`run_sdk\`, copying
\`operation_key\` exactly.

Argument names differ per tool, and the error message lists the valid ones:
\`query_sdk\` / \`run_sdk\` take \`script\` + \`title\`,
\`search_sdk\` takes \`query\`, \`query_sql\` takes \`sql\` +
\`title\`, \`open_view\` takes \`key\` (+ \`workspace\`),
\`search_memory\` takes \`query\` (+ optional \`workspace\`). Name a
workspace only from the grant list in \`instructions\`; a workspace you did
not grant is rejected with \`CrossOrgAccessDenied\` and a \`fix.url\`
your human opens to grant it — pass that link to them.


With \`client_secret_post\`, every refresh returns the same \`refresh_token\` and
a new \`access_token\`. Each refresh extends the refresh token's life: it
expires only after 90 days without a refresh for a device-flow grant (30 days
for other grants). Keep \`client_id\`, \`client_secret\`, \`refresh_token\`,
and \`resource\`; the refresh token does not change.

With \`none\` (public client), every refresh returns a new \`refresh_token\` and
revokes the one you sent, so always store the newest one.

Persist \`client_id\`, \`client_secret\`, \`access_token\`,
\`refresh_token\`, \`resource\`, and an absolute \`expires_at\` computed when the
token response arrives in secure storage that survives process restarts. Do not
keep the credential only in memory, a temporary filesystem, or an ephemeral job
container. If your runtime cannot retain it,
tell the user before starting instead of asking for repeated approvals.

Do not call \`${baseUrl}/oauth/revoke\` when a task or session ends. Revoke only
when the user asks to disconnect; revoking at the end of each task forces the
user to approve again every time.

A public client must serialize refreshes for each stored credential. Reload it
before refreshing, then atomically replace both tokens after a successful
response. If refresh returns \`invalid_grant\`, reload once in case another
process already refreshed; if it is still invalid, start a new device flow.

Refresh with the standard \`refresh_token\` grant at \`${baseUrl}/oauth/token\`.

For a resource-bound MCP credential, include the exact \`resource\` from device
authorization again; omitting it is rejected as \`invalid_grant\`:

\`\`\`http
POST ${baseUrl}/oauth/token
Content-Type: application/json

{ "grant_type": "refresh_token", "refresh_token": "<current refresh_token>", "client_id": "<client_id>", "client_secret": "<client_secret>", "resource": "<exact resource from device authorization>" }
\`\`\`

For the standard MCP endpoint, that value is \`${baseUrl}/mcp\`.

A Cloudflare 403 with code \`1010\` / \`browser_signature_banned\` is an edge block,
not an app OAuth error. Keep the saved credential and surface the block; do not
start a new device flow, bypass the security check, or retry in a loop.

An app HTTP 400 JSON response from \`${baseUrl}/oauth/token\` is different:
\`invalid_grant\` means the grant or refresh token is no longer valid;
\`invalid_client\` means the client credentials are invalid, for example a
\`client_secret\` that expired one year after registration. For
\`invalid_grant\`, reload once, then reauthorize if it is still invalid. For
\`invalid_client\`, reload once, then register a new client and start a new
device flow.

## Errors

| error | where | meaning |
| --- | --- | --- |
| \`authorization_pending\` | token poll | user has not approved yet; keep polling |
| \`slow_down\` | token poll | poll less often |
| \`expired_token\` | token poll | the device_code expired; start over |
| \`invalid_grant\` | device/email, token | invalid code or grant; refresh also uses it for a revoked, rotated, or expired token or missing original \`resource\` |
| \`invalid_client\` | token | invalid client credentials; reload, then register a new client and start a new device flow |
| \`invalid_token\` ("bound to a different MCP resource") | REST routes | you called a REST route; the credential works only on the \`resource\` MCP endpoint, over JSON-RPC |
| \`-32000 Server not initialized\` | MCP | call \`initialize\` first, then keep the \`Mcp-Session-Id\` header on every later call |
| \`CrossOrgAccessDenied\` | tool call | the grant does not cover that workspace; give your human the error's \`fix.url\` to grant it |
| \`Invalid arguments ... valid arguments are\` | tool call | retry with the listed names; they differ per tool (\`script\` not \`code\`, \`query\` not \`sql\` on \`search_sdk\`) |
| \`Connection not found\` | SDK call | use a \`connection_id\` from \`client.connections.list()\` in a granted workspace |
| Cloudflare 403 / \`1010\` | edge | \`browser_signature_banned\`; keep the saved credential and surface the edge block |
| \`access_denied\` | token poll | the user denied the request |
`;
}
