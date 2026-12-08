-- migrate:up transaction:false
-- lobu:no-quiesce  (adds an index only; old pods keep their session-id read)

-- An MCP activity's events are found by their activity key, the host
-- conversation id when the client sent one, else the transport session id
-- (`mcpActivityFilterSql`), as well as by the activity's transport sessions.
-- A host such as ChatGPT opens a new transport session for every tool call,
-- so one long-lived conversation reached 28k session ids (1.1 MB) and every
-- call rewrote the whole list: about 8% of all WAL. The key arm lets a later
-- change keep only the latest session once every reader matches by key.
--
-- OPERATIONAL COST:
-- - A CONCURRENTLY build scans events (12 GB, 11.6M rows on prod) twice
--   without blocking writes. events_mcp_session_activity stays until the
--   session arm is retired.
DO $heal$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'events_mcp_activity'
      AND NOT i.indisvalid
  ) THEN
    EXECUTE 'DROP INDEX public.events_mcp_activity';
  END IF;
END
$heal$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS events_mcp_activity
  ON public.events (
    organization_id,
    (COALESCE(NULLIF(metadata->>'mcp_conversation_id', ''), NULLIF(metadata->>'mcp_session_id', ''))),
    occurred_at DESC,
    id DESC
  )
  WHERE COALESCE(NULLIF(metadata->>'mcp_conversation_id', ''), NULLIF(metadata->>'mcp_session_id', '')) IS NOT NULL;

-- migrate:down transaction:false

DROP INDEX CONCURRENTLY IF EXISTS public.events_mcp_activity;
