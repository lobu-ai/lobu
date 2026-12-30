-- migrate:up transaction:false
-- lobu:no-quiesce (additive concurrent index, old readers remain compatible)

-- Both 30-second sweeps must find abandoned private payloads of any age.
-- Keep the fixed predicates in sweepAbandonedDeviceFeedReadRuns and
-- sweepAbandonedDeviceQueryResults aligned with this index. Cleared native
-- and browser reads remain candidates until run retention removes them.
--
-- PostgreSQL 18 locally: 276 ms to build concurrently over 980,000 synthetic
-- runs, 64 KiB with 1,960 matching rows. Production I/O and traffic may vary.

-- An interrupted concurrent build can leave an invalid namesake.
DO $heal$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_index
    WHERE indexrelid = to_regclass('public.idx_runs_transient_reads') AND NOT indisvalid
  ) THEN
    EXECUTE 'DROP INDEX public.idx_runs_transient_reads';
  END IF;
END
$heal$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_runs_transient_reads
  ON public.runs (id)
  WHERE run_type = 'action'
    AND (action_key = '__lobu_feed_read'
      OR run_metadata->>'source_feed_read' = 'true'
      OR (run_metadata->>'temporary_device_query_result' = 'true' AND action_output IS NOT NULL));

-- migrate:down transaction:false

DROP INDEX CONCURRENTLY IF EXISTS public.idx_runs_transient_reads;
