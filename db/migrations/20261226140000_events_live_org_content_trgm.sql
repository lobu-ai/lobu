-- migrate:up transaction:false
-- lobu:no-quiesce (additive index only, existing readers remain compatible)

-- Literal text search inside one workspace. The older trigram index has no
-- workspace in its key, so a phrase of two common words reads the rows of every
-- workspace that may hold it, superseded ones included.
--
-- OPERATIONAL COST: two concurrent scans of events. Writes continue, and no
-- table rewrite. Local PostgreSQL 18, four shared cores, 512 MB
-- maintenance_work_mem: 3m27s and 948 MB on 2.4M synthetic rows (1.4M live,
-- 1.8 GB of live text). Inserts then cost about 0.4 ms more per row there.
-- Real I/O, WAL and concurrent traffic can add time.
--
-- btree_gin lets a GIN index hold the text workspace id. It ships with the
-- standard PostgreSQL contrib modules, as pg_trgm does, and is a trusted
-- extension, so the database owner can create it without superuser rights.
CREATE EXTENSION IF NOT EXISTS btree_gin WITH SCHEMA public;

-- Recover an invalid index left by an interrupted concurrent build.
DO $heal$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_index
    WHERE indexrelid = to_regclass('public.idx_events_live_org_content_trgm') AND NOT indisvalid
  ) THEN
    EXECUTE 'DROP INDEX public.idx_events_live_org_content_trgm';
  END IF;
END
$heal$;

-- The migration role can have a statement limit shorter than the build. This
-- one stays under the 30 minutes the upgrade job allows by default.
SET statement_timeout = '25min';

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_events_live_org_content_trgm
  ON public.events USING gin (organization_id, payload_text public.gin_trgm_ops)
  WHERE superseded_by IS NULL;

RESET statement_timeout;

-- migrate:down transaction:false

-- The extension stays: other objects may use it, and unused it costs nothing.
DROP INDEX CONCURRENTLY IF EXISTS public.idx_events_live_org_content_trgm;
