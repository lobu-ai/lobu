-- migrate:up transaction:false
-- lobu:no-quiesce  (old pods also match events by key; their session arm just loses its index)

-- An MCP activity's transport_session_ids now holds only its latest session
-- (read by `is_live`). It used to collect every transport session the
-- activity ever used, and a host such as ChatGPT opens a new one for every
-- tool call: one conversation reached 28k ids (1.1 MB), and every call
-- rewrote the whole array, about 8% of all WAL. Events are matched to an
-- activity by key (`mcpActivityFilterSql`, index events_mcp_activity), so
-- the session list and its index have no reader left.
--
-- OPERATIONAL COST:
-- - The trim rewrites only rows holding more than one session (a few
--   thousand on prod, ~40 MB of TOAST); vacuum reclaims the dead history.
--   The trimmed history is not restorable.
-- - Events written before writers stamped the host conversation (Nov 2026;
--   10 agent-config change records on prod) leave their conversation's
--   activity filter. They stay readable unfiltered.
-- - DROP INDEX CONCURRENTLY frees ~206 MB on events and one index write per
--   MCP event.

-- Appended in call order, so the last element is the latest session.
UPDATE public.mcp_client_conversations
SET transport_session_ids = jsonb_build_array(transport_session_ids->-1)
WHERE jsonb_array_length(transport_session_ids) > 1;

DROP INDEX CONCURRENTLY IF EXISTS public.events_mcp_session_activity;

-- migrate:down transaction:false

CREATE INDEX CONCURRENTLY IF NOT EXISTS events_mcp_session_activity
  ON public.events (
    organization_id,
    (metadata->>'mcp_session_id'),
    occurred_at DESC,
    id DESC
  )
  WHERE metadata->>'mcp_session_id' IS NOT NULL;
