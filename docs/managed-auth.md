# Managed auth — a local install using a cloud-held OAuth grant

A local Lobu install cannot complete a Google (or most provider) OAuth flow on
its own. The connector connect flow redirects to `<base>/connect/oauth/callback`,
and that URI is not registered on the provider's OAuth client for any localhost
port — only the hosted origin is. The handshake dies at
`Error 400: redirect_uri_mismatch`.

**Managed auth is the supported answer, and it needs no connector code.** The
grant lives in a cloud lender org whose redirect *is* registered; the local
instance fetches a short-lived access token for it at runtime and runs the
connector locally against local Postgres.

Do not reach for a Google Cloud Console redirect edit, a service-account
impersonation, or a hand-minted token before checking whether the connector is
offered as managed.

## The two halves

### 1. Get the grant (once, in the cloud)

`manage_connections action: connect_managed` — SDK `connections.connectManaged`
— runs the ordinary connect flow inside the lender org that publishes the
connector plus an active `oauth_app` profile. The caller does not join the
lender: they own the resulting connection (`created_by`), and owning it is the
whole authorization. That connection is a *consent-only grant holder*: it
carries the OAuth grant and has no feeds, so the cloud never syncs the user's
data. Consent lands on `/connect/managed/result`, which shows the
`managedBy` value for the grant; calling `connect_managed` again with the same
arguments reports its status and slug.

`client.organizations.list` reports which connectors an org offers
(`credential_mode: managed`, `connect_method: connections.connectManaged`).
A connector gains managed auth by being added to a lender's offer — there is
no `managedBy` declaration in connector source.

Only the public workspaces named in the server's `LOBU_MANAGED_AUTH_ORGS`
(comma-separated slugs; prod sets `lobu-cloud`) make offers. Any other public
workspace with its own OAuth app is an ordinary workspace: its connections are
not consent-only and can sync. With the setting unset, no workspace offers
managed auth.

A lender stays public so anyone can read its offers and connector catalog, but
it is not a workspace people use: nobody can join it through `/join` or receive
a workspace token for it without already being a member, and the app's
workspace picker leaves it out for non-members. Consent-only grants are private
connections, so each is visible only to its owner.

### 2. Use it (every run, locally)

The local connection opts in through its **config**, not through the connector:

```ts
defineConnection({
  slug: "gmail",
  connector: "google.gmail",
  managedBy: { org: "lobu-cloud", connectionSlug: "gmail-abc123" },
  feeds: [...],
})
```

`connectionSlug` names the exact caller-owned cloud grant: it is the `slug`
`connect_managed` returns and the value the consent result page shows. It is
optional only so older single-grant configs
keep working: with it omitted, one matching grant resolves normally and more
than one is refused as 409 `ambiguous_connection` rather than guessed at.
Omit `credentialMode`: `managedBy` alone is sufficient. Nothing derives the
field — `packages/cli/src/commands/_lib/apply/map-config.ts` (the
`credentialMode`/`managedBy` consistency checks) only rejects the inconsistent
pairs: `"managed"` without `managedBy`, and `"byo"` or `"hosted"` with it.

At execution, `resolveManagedByForConnection` reads `config.managedBy` and
`fetchManagedConnectionToken` POSTs to the cloud's `/oauth/connection-token`,
receiving only `{ access_token, expires_at }`. The connector then runs locally.

## The security shape (do not "fix" these)

- **The bearer token and the cloud base URL come only from the local install's
  own login** (`resolveCloudCredential`: `~/.config/lobu/credentials.json`,
  falling back to `LOBU_CLOUD_PAT` + `LOBU_CLOUD_URL` for headless/CI). The
  connection config supplies only `org` and the optional `connectionSlug` —
  never the base URL or the token. A connection-controlled URL would let a
  malicious config exfiltrate the cloud credential.
- The login token must carry the **`connections:token`** scope. It is granted on
  the device-code login path or an explicitly minted PAT, never the auth-code
  path.
- Resolution is **fail-soft**: a failed token fetch returns null credentials and
  the connection surfaces an auth error, rather than throwing.

## Why your token fetch 404s

`/oauth/connection-token` returns the same not-found shape unless **all three**
hold, so it never leaks which one failed:

1. the org (id or slug) is a lender named in the server's `LOBU_MANAGED_AUTH_ORGS`,
2. the connection is the caller's own (`created_by`),
3. it is a consent-only grant holder (`config.consent_only = 'true'`).

Membership of the lender org is not required to fetch the token: owning the
grant is the authorization. Removing a user from the lender therefore does not
revoke their token access; delete or disable the connection to do that. A grant in your
own personal workspace cannot be delegated to a local install, by design — the
endpoint exists only to delegate managed grant holders, never to export
ordinary connection tokens. An org that does not exist answers with the same
404, so org existence cannot be probed.

The other failure shapes, so a 404 is not your only suspect:

- **403 `insufficient_scope`** — the login token lacks `connections:token`.
- **409 `ambiguous_connection`** — no `connectionSlug` and more than one active
  managed connection matched.
- **502 `no_token`** — the grant resolved but holds no access token.

## If the connector is not offered as managed

Then there is no managed path, and adding one is a product decision (it publishes
the connector to every signed-in user through a lender named in `LOBU_MANAGED_AUTH_ORGS`, under Lobu's OAuth client,
with whatever verification tier its scopes demand). For local development
against such a connector, register the local callback on the provider's client
instead:

```
PUBLIC_GATEWAY_URL=http://localhost:3000 PORT=3000 make dev
```

`resolveBaseUrl` prefers `PUBLIC_GATEWAY_URL` over the request Host, so this
pins the redirect to a URI you can register once
(`http://localhost:3000/connect/oauth/callback`).

To test whether a redirect URI is registered, read the **Location header** of the
authorize request, not the body — a mismatch 302s to
`accounts.google.com/signin/oauth/error` with a base64 `authError` that decodes
to `redirect_uri_mismatch`. Body-grepping finds nothing and silently reports
every URI as valid, so always include a known-bad negative control.

## Proving a change

`scripts/managed-e2e.sh` boots two real `lobu run` instances — a cloud one
holding the grant and a local one holding none — and exercises
cloud-auth/local-data over real HTTP. Use it rather than hand-wiring a token.

There is no mock OAuth server: the cloud grant is seeded straight into the
cloud instance's embedded Postgres as an `oauth_app` profile plus an
`oauth_account` row with a non-expiring access token. The two mocks are a
mock LLM provider (`scripts/agent-turn-e2e/mock-openai.mjs`, needed because
both instances apply a project declaring an agent) and a mock data API
(`scripts/managed-e2e/mock-data-api.mjs`, which 401s on anything but the exact
managed bearer — that is what proves the token actually travelled).

## Key files

| Concern | File |
|---|---|
| Cloud endpoint (lender + owner + consent-only gated) | `packages/server/src/connect/connection-token-route.ts` |
| Local credential resolver (refresh + writeback) | `packages/server/src/connect/cloud-credential.ts` |
| `managedBy` branch at execution | `packages/server/src/utils/execution-context.ts` |
| `connect_managed` handler | `packages/server/src/tools/admin/manage_connections/handlers/connect-managed.ts` |
| Which orgs offer what | `packages/server/src/workspace/managed-auth-discovery.ts` |
| Declaration surface | `packages/cli/src/config/define.ts` (`ManagedBy`, `credentialMode`) |
