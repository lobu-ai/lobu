-- migrate:up transaction:false
-- lobu:no-quiesce  (old pods filter by session id until they drain; that read is rare and still correct, only unindexed)

-- An MCP activity's events are found by their activity key, the host
-- conversation id when the client sent one, else the transport session id
-- (`mcpActivityKeySql`). They used to be found through
-- `mcp_client_conversations.transport_session_ids`, a list of every transport
-- session the activity ever used. A host such as ChatGPT opens a new transport
-- session for every tool call, so one long-lived conversation reached 28k ids
-- (1.1 MB) and every call rewrote the whole array: about 8% of all WAL. The
-- array now holds only the latest session (`is_live`), and reads match events
-- by the key, which every writer already stamps.
--
-- OPERATIONAL COST:
-- - events_mcp_activity: a CONCURRENTLY build scans events (12 GB, 11.6M rows
--   on prod) twice without blocking writes. It replaces
--   events_mcp_session_activity, which only the session-list filter used, so
--   events keeps the same index count.
-- - The trim rewrites only conversation rows that hold more than one session
--   (a few thousand rows, ~40 MB of TOAST), then vacuum reclaims the dead
--   history. A trimmed history is not restorable; no reader needs it.
-- - Events stamped before Nov 2026 with only a session id inside a
--   conversation (10 agent-config change records on prod) fall out of that
--   conversation's activity filter. They stay readable unfiltered.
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

DROP INDEX CONCURRENTLY IF EXISTS public.events_mcp_session_activity;

-- Appended in call order, so the last element is the latest session.
UPDATE public.mcp_client_conversations
SET transport_session_ids = jsonb_build_array(transport_session_ids->-1)
WHERE jsonb_array_length(transport_session_ids) > 1;

-- migrate:down transaction:false

CREATE INDEX CONCURRENTLY IF NOT EXISTS events_mcp_session_activity
  ON public.events (
    organization_id,
    (metadata->>'mcp_session_id'),
    occurred_at DESC,
    id DESC
  )
  WHERE metadata->>'mcp_session_id' IS NOT NULL;

DROP INDEX CONCURRENTLY IF EXISTS public.events_mcp_activity;
