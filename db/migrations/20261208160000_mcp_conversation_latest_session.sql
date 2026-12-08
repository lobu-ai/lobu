-- migrate:up transaction:false
-- lobu:no-quiesce  (old pods match events by key; their session arm just loses its index)

-- An MCP activity's transport_session_ids now holds only its live sessions
-- and the latest one (read by `is_live`). It used to collect every transport
-- session the activity ever used, and a host such as ChatGPT opens a new one
-- for every tool call: one conversation reached 28k ids (1.1 MB), and every
-- call rewrote the whole array, about 8% of all WAL. Events are matched to an
-- activity by key (`mcpActivityFilterSql`, index events_mcp_activity), so
-- the full session list and its index have no reader left.
--
-- OPERATIONAL COST:
-- - The owner backfill scans events once (12 GB, 11.6M rows on prod) and
--   stamps the reserved _lobu_mcp_user_id on author-less events that carry a
--   host conversation id, resolving the owner through the authenticated
--   session list before the trim discards it. Approval cards are owned by
--   their initiator and need no stamp. The unreserved mcp_user_id written
--   since #5418 is caller-forgeable, so it is no longer read. A notification
--   an old pod writes during the rollout carries only that key and leaves its
--   conversation's activity filter; it stays readable unfiltered.
-- - The trim rewrites only rows holding more than one session (a few
--   thousand on prod, ~40 MB of TOAST); vacuum reclaims the dead history.
--   The trimmed history is not restorable.
-- - Events written before writers stamped the host conversation (Nov 2026;
--   10 agent-config change records on prod) leave their conversation's
--   activity filter. They stay readable unfiltered.
-- - DROP INDEX CONCURRENTLY frees ~206 MB on events and one index write per
--   MCP event.

UPDATE public.events e
SET metadata = e.metadata || jsonb_build_object('_lobu_mcp_user_id', owner.user_id)
FROM (
  SELECT DISTINCT ON (ev.id) ev.id, mc.user_id
  FROM public.events ev
  JOIN public.mcp_client_conversations mc
    ON mc.conversation_id = ev.metadata->>'mcp_conversation_id'
   AND mc.transport_session_ids ? (ev.metadata->>'mcp_session_id')
  WHERE NULLIF(ev.metadata->>'mcp_conversation_id', '') IS NOT NULL
    AND ev.created_by IS NULL
    AND NOT (ev.interaction_type = 'approval' AND ev.metadata->'initiator'->>'user_id' IS NOT NULL)
    AND NOT ev.metadata ? '_lobu_mcp_user_id'
  ORDER BY ev.id, mc.user_id
) owner
WHERE e.id = owner.id;

-- Keep the sessions that are still live and the latest one, in call order.
UPDATE public.mcp_client_conversations mc
SET transport_session_ids = (
  SELECT jsonb_agg(kept.session_id ORDER BY kept.ord)
  FROM jsonb_array_elements_text(mc.transport_session_ids)
    WITH ORDINALITY AS kept(session_id, ord)
  WHERE kept.ord = jsonb_array_length(mc.transport_session_ids)
     OR EXISTS (
       SELECT 1 FROM public.mcp_sessions live
       WHERE live.session_id = kept.session_id AND live.expires_at > NOW()
     )
)
WHERE jsonb_array_length(mc.transport_session_ids) > 1;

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
