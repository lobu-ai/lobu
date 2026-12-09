-- migrate:up transaction:false
-- lobu:no-quiesce  (drop only: no code writes the eval_score identity namespace)

-- Retires the eval-score idempotency index from 20260807170010. Its only
-- writer, the eval scorer, was removed with product evals in #3972, so no
-- event can carry identity_ns = 'eval_score' anymore and the index only costs
-- a predicate check on every events write.
--
-- ONE statement per migration: dbmate sends a transaction:false block as a
-- single simple-query batch, which CONCURRENTLY cannot share.
DROP INDEX CONCURRENTLY IF EXISTS public.idx_events_identity_root_eval_score;

-- migrate:down transaction:false

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_events_identity_root_eval_score
  ON public.events (organization_id, identity_key)
  WHERE supersedes_event_id IS NULL
    AND identity_key IS NOT NULL
    AND identity_ns = 'eval_score';
