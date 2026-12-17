-- migrate:up transaction:false
-- lobu:no-quiesce (additive index only, old readers remain compatible)

-- Retain the rare live rows outside events_live_search_cover using a
-- key-only index. Visibility for these rows still reads the heap.
-- OPERATIONAL COST: two concurrent scans of events. No table rewrite.
-- Local PostgreSQL 18: 0.64s, 64 kB on 12.4M synthetic rows (6.6M live,
-- 1,320 wide). Unlogged 916 MB heap without bodies, versus ~13 GB in
-- production. Production I/O, WAL and concurrent traffic can add time.
-- An interrupted concurrent build can leave an invalid index. Heal on retry.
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

-- migrate:down transaction:false

DROP INDEX CONCURRENTLY IF EXISTS public.events_live_search_wide;
