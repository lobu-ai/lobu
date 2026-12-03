-- migrate:up
-- lobu:no-quiesce -- empty lookup for opt-in history, no backfill
CREATE TABLE IF NOT EXISTS public.operation_quota_decisions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id text NOT NULL REFERENCES public.organization(id) ON DELETE CASCADE,
  budget_id uuid NOT NULL,
  run_id bigint NOT NULL REFERENCES public.runs(id) ON DELETE CASCADE,
  outcome text NOT NULL CHECK (outcome IN ('admitted','over','refused')),
  decided_at timestamptz NOT NULL,
  UNIQUE (run_id, budget_id)
);
-- squawk-ignore require-concurrent-index-creation -- new table in the same transaction
CREATE INDEX IF NOT EXISTS operation_quota_decisions_rule_page_idx
  ON public.operation_quota_decisions (organization_id, budget_id, id DESC);
-- squawk-ignore require-concurrent-index-creation -- new table in the same transaction
CREATE INDEX IF NOT EXISTS operation_quota_decisions_expiry_idx ON public.operation_quota_decisions (decided_at, id);

-- migrate:down
DO $$ BEGIN
  IF EXISTS (SELECT FROM public.operation_quota_decisions)
    OR EXISTS (SELECT FROM public.write_approval_policies WHERE hook = 'operation_quota') THEN
    RAISE EXCEPTION 'Resolve active limits and retained call history before rolling back';
  END IF;
END $$;
-- squawk-ignore ban-drop-table -- guard above protects retained decisions
DROP TABLE IF EXISTS public.operation_quota_decisions;
