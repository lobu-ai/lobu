# Floo example connector (remote MCP)

Floo lets agents build and run production web apps: hosting, Postgres,
sign-in for people and agents, scheduled jobs, file storage, secrets, and
logs. Its MCP server is live and remote, so there is no connector code to
write or compile in this repo: Lobu proxies the external MCP server as a
connector through the `mcp_url` source of `install_connector` (see
`docs/connector-authoring.md`, "The MCP loop").

- MCP endpoint: `https://api.getfloo.com/mcp` (Streamable HTTP)
- Auth: OAuth, or an `Authorization: Bearer <FLOO_KEY>` header with your
  Floo API key (set it in the `FLOO_KEY` environment variable; never commit
  a real key)
- Docs: https://getfloo.com/docs/guides/mcp

## Install

Ask a Lobu agent to run the `manage_connections` action
`install_connector` with exactly one source, `mcp_url`:

```json
{
  "action": "install_connector",
  "mcp_url": "https://api.getfloo.com/mcp"
}
```

Lobu probes the server directly, no compilation needed, and the install is
org-scoped. Follow the loop in `docs/connector-authoring.md`: install, then
`test` (a live probe of the connection's auth), then read or sync once
before trusting it.

## What you get

Once installed, Floo's tools surface through the connector, including
`list_orgs`, `list_apps`, `create_app`, `plan_deploy`, `list_deploys`,
`get_logs`, and `set_env_var`, plus its sandbox tools: 40 tools in all.
A Lobu agent can, for example, call `list_apps` to see the apps in a Floo
organization, `plan_deploy` before deploying one, and `get_logs` to check
the result, all without leaving Lobu.
