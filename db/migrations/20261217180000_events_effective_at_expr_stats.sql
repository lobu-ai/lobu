-- migrate:up
-- lobu:no-quiesce  (planner statistics object only; no table or column change)

-- Search windows filter on COALESCE(occurred_at, created_at), the key of
-- idx_events_live_org_effective_date. PostgreSQL ignores expression statistics
-- gathered from a PARTIAL index, so the planner estimated every window at the
-- default 0.5% of the org's live rows: on prod a 1-hour and a 365-day window
-- were both estimated at 21,391 rows (actual 758 and 3.55M).
-- A whole-table statistics object on the same expression gives the planner the
-- real distribution. It applies only to the identical expression, so keep it
-- aligned with EFFECTIVE_AT_SQL and the index key.
-- Measured on prod in a rolled-back transaction (PG 18.1, 12.4M events): the
-- ANALYZE below took 2.3s; the 1h / 1d / 7d window estimates became 488 /
-- 26,852 / 213,708 rows (actual 761 / 26,605 / 131,923), and a counted 1-hour
-- search went from 358ms to 11ms. CREATE STATISTICS and ANALYZE take only
-- SHARE UPDATE EXCLUSIVE, so reads and writes keep flowing.
CREATE STATISTICS IF NOT EXISTS public.events_effective_at_expr_stats
  ON ((COALESCE(occurred_at, created_at))) FROM public.events;

ANALYZE public.events (occurred_at, created_at);

-- migrate:down

DROP STATISTICS IF EXISTS public.events_effective_at_expr_stats;
