-- migrate:up
-- lobu:no-quiesce  (additive: code before this deploy never names the column; its inserts take the default and its SELECT * ignores the extra field)

-- Existing sessions and sessions created by old replicas keep HTTP 200
-- until reinitialization. Activity extends the one-hour idle timeout.
-- No backfill or index is needed.
--
-- The constant default requires no table rewrite. Wait up to 5s to acquire
-- ACCESS EXCLUSIVE and hold it until commit. Not timed at production size.
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.mcp_sessions
  ADD COLUMN IF NOT EXISTS tool_level_auth boolean NOT NULL DEFAULT true;

COMMENT ON COLUMN public.mcp_sessions.tool_level_auth IS
  'Whether an OAuth scope denial on this session stays a tool-level challenge (HTTP 200). Set once at initialize; only FALSE allows an HTTP 403 challenge';

-- migrate:down
ALTER TABLE public.mcp_sessions
  DROP COLUMN IF EXISTS tool_level_auth;
