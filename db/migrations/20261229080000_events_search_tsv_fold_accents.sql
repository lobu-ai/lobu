-- migrate:up
-- lobu:no-quiesce (the column keeps its type and every word it holds today; running code only gains matches)
--
-- `ihale` did not find `İhale`, nor `resume` `Résumé`. Queries are often typed
-- without accents, and the English parser keeps an accented word as written.
-- A text with accents now also stores its words without them, at the lowest
-- weight (D), so a row holding the word as typed ranks first.
--
-- OPERATIONAL COST: catalog-only. Replaces functions and takes no lock on
-- events. Rows written from now on are folded; scripts/backfill-folded-search-words.ts
-- fills existing ones, outside a deploy.

-- Text without accents: `İ` and `ı` become `I` and `i`, `é` becomes `e`. Letters
-- that only look accented, such as `ł` and `ß`, stay. The marks listed are the
-- ones Unicode uses to build an accented letter; the translate cost grows with
-- the list. NFC puts back together what is not an accent, such as Korean.
CREATE OR REPLACE FUNCTION public.fold_accents(value text)
RETURNS text LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT CASE
    WHEN octet_length(value) = length(value) THEN value
    -- Nothing to fold: skips the translate for curly quotes, Chinese, emoji.
    -- A lowercased `İ` is `i` and a loose dot, which both forms accept.
    WHEN value IS NFC NORMALIZED AND value IS NFD NORMALIZED
      AND strpos(value, U&'\0131') = 0 AND strpos(value, U&'\0307') = 0 THEN value
    ELSE normalize(translate(normalize(value, NFD), U&'\0131'
      '\0300\0301\0302\0303\0304\0306\0307\0308\0309\030a\030b\030c\030f\0311\0313'
      '\0314\031b\0323\0324\0325\0326\0327\0328\032d\032e\0330\0331\0338\0342\0345',
      'i'), NFC)
  END
$$;

CREATE OR REPLACE FUNCTION public.events_set_search_tsv()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  opening text;
  folded text;
  max_chars integer;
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

  -- The words without accents come on top. When they do not fit in the 1 MB a
  -- tsvector can hold, fold the opening only, or nothing: the words as written
  -- above are never given up for them.
  FOREACH max_chars IN ARRAY ARRAY[1000000, 100000] LOOP
    opening := left(COALESCE(NEW.title, '') || ' ' || COALESCE(NEW.payload_text, ''), max_chars);
    folded := public.fold_accents(opening);
    EXIT WHEN folded = opening;
    BEGIN
      NEW.search_tsv := NEW.search_tsv ||
        ts_delete(to_tsvector('pg_catalog.english', folded), tsvector_to_array(NEW.search_tsv));
      EXIT;
    EXCEPTION WHEN program_limit_exceeded THEN
      NULL;
    END;
  END LOOP;
  RETURN NEW;
END $$;

-- migrate:down
-- Forward-only: recall snippets call fold_accents, and rows already folded stay valid.
