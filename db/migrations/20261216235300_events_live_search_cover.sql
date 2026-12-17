-- migrate:up transaction:false
-- lobu:no-quiesce (additive index only, old readers remain compatible)

-- Read live event visibility and ranking fields without fetching bodies.
-- Bound the key and included values so long labels and large entity arrays
-- cannot exceed the btree tuple limit. The companion index covers the rest.
-- OPERATIONAL COST: two concurrent scans of events. No table rewrite.
-- Local PostgreSQL 18: 11.10s, 489 MB on 12.4M synthetic rows (6.6M live,
-- 1,320 wide). Unlogged 916 MB heap without bodies, versus ~13 GB in
-- production. Production I/O, WAL and concurrent traffic can add time.
-- An interrupted concurrent build can leave an invalid index. Heal on retry.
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

-- migrate:down transaction:false

DROP INDEX CONCURRENTLY IF EXISTS public.events_live_search_cover;
