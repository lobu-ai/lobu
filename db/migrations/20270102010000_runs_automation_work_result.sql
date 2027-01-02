-- migrate:up transaction:false
-- lobu:no-quiesce (additive concurrent index, compatible with existing readers)

-- Match buildLatestAutomationRunJoinSql. Index successes as well as blocks:
-- a newer success clears an older block. Waiting and unrelated outputs do
-- neither. The build scans existing runs but stores no result text.
DO $heal$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_index
    WHERE indexrelid = to_regclass('public.idx_runs_automation_work_result')
      AND indrelid = 'public.runs'::regclass AND NOT indisvalid
  ) THEN
    EXECUTE 'DROP INDEX public.idx_runs_automation_work_result';
  END IF;
END
$heal$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_runs_automation_work_result
  ON public.runs (automation_id, id DESC)
  WHERE run_type = 'automation' AND status = 'completed'
    AND action_output #>> '{$automation_health,status}' IN ('blocked', 'healthy');

-- migrate:down transaction:false

DROP INDEX CONCURRENTLY IF EXISTS public.idx_runs_automation_work_result;
