-- migrate:up
-- lobu:no-quiesce -- additive derived queue and trigger; existing event writers keep the same contract

CREATE TABLE IF NOT EXISTS public.event_embedding_outbox (
  event_id bigint PRIMARY KEY REFERENCES public.events(id) ON DELETE CASCADE,
  organization_id text NOT NULL,
  enqueued_at timestamptz NOT NULL DEFAULT now(),
  -- squawk-ignore prefer-bigint-over-int -- a per-event retry counter that increments at most once per minute
  attempts int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now()
);

-- squawk-ignore require-concurrent-index-creation -- the outbox is empty in this transaction
CREATE INDEX IF NOT EXISTS event_embedding_outbox_organization_due_idx
  ON public.event_embedding_outbox (organization_id, next_attempt_at, enqueued_at, event_id);

CREATE TABLE IF NOT EXISTS public.event_embedding_reconcile (
  embedding_model text PRIMARY KEY,
  cursor_created_at timestamptz,
  cursor_id bigint,
  completed_at timestamptz
);

CREATE OR REPLACE FUNCTION public.sync_event_embedding_outbox()
  RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog
AS $$
BEGIN
  IF NEW.superseded_by IS NOT NULL THEN
    IF TG_OP = 'UPDATE' THEN
      DELETE FROM public.event_embedding_outbox WHERE event_id = NEW.id;
    END IF;
  ELSIF TG_OP = 'INSERT' AND NEW.organization_id IS NOT NULL AND NEW.payload_text <> '' THEN
    INSERT INTO public.event_embedding_outbox (event_id, organization_id)
    VALUES (NEW.id, NEW.organization_id)
    ON CONFLICT (event_id) DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER trg_sync_event_embedding_outbox
  AFTER INSERT OR UPDATE OF superseded_by ON public.events
  FOR EACH ROW EXECUTE FUNCTION public.sync_event_embedding_outbox();

-- migrate:down

DROP TRIGGER IF EXISTS trg_sync_event_embedding_outbox ON public.events;
DROP FUNCTION IF EXISTS public.sync_event_embedding_outbox();
-- squawk-ignore ban-drop-table -- derived cursors and pending work can be regenerated
DROP TABLE IF EXISTS public.event_embedding_reconcile;
-- squawk-ignore ban-drop-table -- the previous dispatcher derives pending work from events and embeddings
DROP TABLE IF EXISTS public.event_embedding_outbox;
