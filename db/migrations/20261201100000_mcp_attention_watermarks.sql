-- migrate:up
-- lobu:no-quiesce  (additive: a new empty table; no code before this deploy reads or writes it)

-- What a user's direct MCP clients were last told is waiting for them in a
-- workspace. A tool result carries a one-line notice only when due external
-- Automation work appears that is not in `due_keys`, or an unread notification
-- was delivered after `notified_through`, so the user's clients are told once
-- per new item, not on every call, and reading or completing items never
-- re-announces what is left. A row exists only once something has been
-- announced. Cost: one empty table; the only locks on existing tables are the
-- brief SHARE ROW EXCLUSIVE the FKs take on "user" and organization.
CREATE TABLE IF NOT EXISTS mcp_attention_watermarks (
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  organization_id text NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  -- The due work last announced: `run:<run id>` for a queued run and
  -- `window:<automation id>:<next_run_at>` for a scheduled window, so a key
  -- never recurs. At most 51 entries.
  due_keys text[] NOT NULL,
  -- Delivery time of the newest unread notification announced; NULL before any.
  notified_through timestamptz,
  CONSTRAINT mcp_attention_watermarks_pkey PRIMARY KEY (user_id, organization_id)
);
-- Serves the organization FK's cascade delete; the primary key serves the user's.
-- squawk-ignore require-concurrent-index-creation -- brand-new empty table
CREATE INDEX IF NOT EXISTS mcp_attention_watermarks_organization
  ON mcp_attention_watermarks (organization_id);

-- migrate:down

DROP TABLE IF EXISTS mcp_attention_watermarks;
