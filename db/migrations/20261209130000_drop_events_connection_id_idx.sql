-- migrate:up transaction:false
-- lobu:no-quiesce  (drop only: every reader is served by idx_events_connection_origin_id)

-- idx_events_connection_id (connection_id) is a strict prefix of
-- idx_events_connection_origin_id (connection_id, origin_id, created_at DESC)
-- WHERE connection_id IS NOT NULL. Any `connection_id = $1` predicate implies
-- that partial predicate, so the planner can use the wider index for every
-- lookup, including the events_connection_id_fkey ON DELETE SET NULL check.
--
-- Production plans compared with and without the narrow index (2026-12-09):
-- the FK cascade UPDATE, count by connection, and the connection +
-- live-org BitmapAnd all switch to idx_events_connection_origin_id at roughly
-- 10-20% more planner cost. Production already runs without it. Dropping it
-- removes one index write per event insert and update and 167 MB of index.
--
-- ONE statement per migration: dbmate sends a transaction:false block as a
-- single simple-query batch, which CONCURRENTLY cannot share.
DROP INDEX CONCURRENTLY IF EXISTS public.idx_events_connection_id;

-- migrate:down transaction:false

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_events_connection_id
  ON public.events (connection_id);
