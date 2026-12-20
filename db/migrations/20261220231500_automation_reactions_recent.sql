-- migrate:up transaction:false
-- lobu:no-quiesce (additive index only, existing readers remain compatible)

-- Serve the next Automation window in newest-first order, including ties,
-- while still filtering each candidate through the run visibility checks.
-- OPERATIONAL COST: two concurrent scans of automation_reactions and one
-- index entry per reaction. No table rewrite.
-- Recover an invalid index left by an interrupted concurrent build.
DO $heal$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_index
    WHERE indexrelid = to_regclass('public.idx_automation_reactions_recent') AND NOT indisvalid
  ) THEN
    EXECUTE 'DROP INDEX public.idx_automation_reactions_recent';
  END IF;
END
$heal$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_automation_reactions_recent
  ON public.automation_reactions (organization_id, automation_id, created_at DESC, id DESC);

-- migrate:down transaction:false

DROP INDEX CONCURRENTLY IF EXISTS public.idx_automation_reactions_recent;
