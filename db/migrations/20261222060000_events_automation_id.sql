-- migrate:up transaction:false
-- lobu:no-quiesce (additive index only, existing readers remain compatible)

-- Deleting an Automation clears events.automation_id through its foreign key.
-- Without this index that lookup reads the whole events table for each one.
-- OPERATIONAL COST: two concurrent scans of events. Under 1% of rows have a
-- value and enter the index. No table rewrite.
-- Recover an invalid index left by an interrupted concurrent build.
DO $heal$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_index
    WHERE indexrelid = to_regclass('public.idx_events_automation_id') AND NOT indisvalid
  ) THEN
    EXECUTE 'DROP INDEX public.idx_events_automation_id';
  END IF;
END
$heal$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_events_automation_id
  ON public.events (automation_id)
  WHERE automation_id IS NOT NULL;

-- migrate:down transaction:false

DROP INDEX CONCURRENTLY IF EXISTS public.idx_events_automation_id;
