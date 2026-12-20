-- migrate:up transaction:false
-- lobu:no-quiesce (additive index only, existing readers remain compatible)

-- Keep the newest live corrections for each Automation in feedback order.
-- Match readAutomationFeedback's length bound so arbitrary event metadata
-- cannot produce an oversized B-tree key. Numeric Automation IDs fit in it.
-- OPERATIONAL COST: two concurrent scans of events. Only matching rows
-- enter the index. No table rewrite.
-- Recover an invalid index left by an interrupted concurrent build.
DO $heal$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_index
    WHERE indexrelid = to_regclass('public.idx_events_automation_corrections_recent') AND NOT indisvalid
  ) THEN
    EXECUTE 'DROP INDEX public.idx_events_automation_corrections_recent';
  END IF;
END
$heal$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_events_automation_corrections_recent
  ON public.events (organization_id, (metadata->>'automation_id'), created_at DESC, id DESC)
  WHERE semantic_type = 'correction'
    AND superseded_by IS NULL
    AND length(metadata->>'automation_id') <= 20;

-- migrate:down transaction:false

DROP INDEX CONCURRENTLY IF EXISTS public.idx_events_automation_corrections_recent;
