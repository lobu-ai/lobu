-- migrate:up
-- lobu:no-quiesce  (no code reads the constraint; joins on events.run_id already treat a missing run like NULL)
--
-- events.run_id records which run produced an event. The foreign key nulled it
-- (ON DELETE SET NULL) whenever the 30-day run cleanup in
-- check-stalled-executions.ts deleted a run, so every event older than about a
-- month lost its provenance. Each of those nulls was also a full non-HOT
-- rewrite of the event row and its 45 indexes: 18% of all WAL in December
-- 2026 (pg_stat_statements), kept in R2 for the 30-day recovery window.
--
-- Without the constraint, run_id keeps the producing run's id after the run row
-- is deleted. Every join from events to runs already matches nothing for that
-- id, exactly as it did for NULL; a run_id filter now still finds the events.
-- Events are written by the server with the run it is executing, so the
-- constraint was not guarding any caller-supplied value.
--
-- OPERATIONAL COST: catalog-only, no row scan or rewrite. ACCESS EXCLUSIVE on
-- events and runs until the transaction commits, bounded by the 5s lock wait.
-- Not timed at production size.
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.events DROP CONSTRAINT IF EXISTS events_run_id_fkey;

-- migrate:down
-- NOT VALID: events kept since the up-migration may name deleted runs.
ALTER TABLE public.events
  ADD CONSTRAINT events_run_id_fkey FOREIGN KEY (run_id) REFERENCES public.runs(id) ON DELETE SET NULL NOT VALID;
