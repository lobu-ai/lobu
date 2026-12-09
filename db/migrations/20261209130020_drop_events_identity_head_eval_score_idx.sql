-- migrate:up transaction:false
-- lobu:no-quiesce  (drop only: no code reads or writes the eval_score identity namespace)

-- Retires the eval-score head-probe index from 20260807170020, the companion
-- of 20261209130010. Its only reader, writeScoreEvent, was removed with
-- product evals in #3972.
--
-- ONE statement per migration: dbmate sends a transaction:false block as a
-- single simple-query batch, which CONCURRENTLY cannot share.
DROP INDEX CONCURRENTLY IF EXISTS public.idx_events_identity_head_eval_score;

-- migrate:down transaction:false

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_events_identity_head_eval_score
  ON public.events (organization_id, identity_key)
  WHERE superseded_by IS NULL
    AND identity_key IS NOT NULL
    AND identity_ns = 'eval_score';
