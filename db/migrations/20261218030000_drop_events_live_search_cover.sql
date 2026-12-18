-- migrate:up transaction:false
-- lobu:no-quiesce  (drop only: no code names either index; the counted hybrid search they served only gets slower)

-- Retires the two covering indexes from 20261216235300 / 20261216235301.
-- They existed for the exact, counted ranking of a read_knowledge relevance
-- search. A relevance search no longer counts its matches, so nothing plans
-- against them: the remaining searches either rank a bounded candidate pool
-- or rank every match without the covering union.
--
-- Production (2026-12-17): events_live_search_cover is 700 MB with 25 scans
-- in total, none after 02:07Z. Nothing references either index by name.
-- OPERATIONAL COST: DROP INDEX CONCURRENTLY takes SHARE UPDATE EXCLUSIVE and
-- waits for transactions that use the index. No table rewrite, no scan.
-- An interrupted concurrent drop leaves an invalid index; IF EXISTS drops it
-- on retry.
DROP INDEX CONCURRENTLY IF EXISTS public.events_live_search_cover;
DROP INDEX CONCURRENTLY IF EXISTS public.events_live_search_wide;

-- migrate:down transaction:false

DO $heal$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_index
    WHERE indexrelid = to_regclass('public.events_live_search_cover') AND NOT indisvalid
  ) THEN
    EXECUTE 'DROP INDEX public.events_live_search_cover';
  END IF;
END
$heal$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS events_live_search_cover
  ON public.events (organization_id, id)
  INCLUDE (connection_id, entity_ids, interaction_type, semantic_type, occurred_at, created_at)
  WHERE superseded_by IS NULL
    AND (COALESCE(cardinality(entity_ids), 0) <= 64
      AND octet_length(semantic_type) <= 128
      AND octet_length(organization_id) <= 256);

DO $heal$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_index
    WHERE indexrelid = to_regclass('public.events_live_search_wide') AND NOT indisvalid
  ) THEN
    EXECUTE 'DROP INDEX public.events_live_search_wide';
  END IF;
END
$heal$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS events_live_search_wide
  ON public.events (organization_id, id)
  WHERE superseded_by IS NULL
    AND NOT (COALESCE(cardinality(entity_ids), 0) <= 64
      AND octet_length(semantic_type) <= 128
      AND octet_length(organization_id) <= 256);
