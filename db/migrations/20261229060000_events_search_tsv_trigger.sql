-- migrate:up
-- lobu:no-quiesce (no code writes the column; its type, index and values stay the same)
--
-- PostgreSQL refuses a tsvector over 1 MB. As a generated column, search_tsv
-- turned that into a failed INSERT: one very large text failed its whole sync
-- page, and the feed fetched the same page again on every run. A trigger
-- computes the same value and, when it is refused, indexes the opening of the
-- text instead. payload_text always keeps the full text.
--
-- OPERATIONAL COST: catalog-only, no row scan or rewrite; stored values are
-- kept. ACCESS EXCLUSIVE on events until the transaction commits, bounded by
-- the 5s lock wait. Not timed at production size.
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.events_set_search_tsv()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    NEW.search_tsv :=
      setweight(to_tsvector('pg_catalog.english', COALESCE(NEW.title, '')), 'A') ||
      setweight(to_tsvector('pg_catalog.english', COALESCE(NEW.payload_text, '')), 'B');
  EXCEPTION WHEN program_limit_exceeded THEN
    NEW.search_tsv :=
      setweight(to_tsvector('pg_catalog.english', left(COALESCE(NEW.title, ''), 1000)), 'A') ||
      setweight(to_tsvector('pg_catalog.english', left(COALESCE(NEW.payload_text, ''), 100000)), 'B');
  END;
  RETURN NEW;
END $$;

-- squawk-ignore prefer-robust-stmts -- the runner wraps the file in one transaction
ALTER TABLE public.events ALTER COLUMN search_tsv DROP EXPRESSION IF EXISTS;

DROP TRIGGER IF EXISTS trg_events_set_search_tsv ON public.events;
CREATE TRIGGER trg_events_set_search_tsv
  BEFORE INSERT OR UPDATE OF title, payload_text ON public.events
  FOR EACH ROW EXECUTE FUNCTION public.events_set_search_tsv();

-- migrate:down
-- Forward-only: PostgreSQL cannot make a plain column generated again without
-- rewriting the events table.
