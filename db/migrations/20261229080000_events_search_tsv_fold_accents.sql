-- migrate:up
-- lobu:no-quiesce (the column keeps its type and every word it holds today; running code only gains matches)
--
-- `ihale` did not find `İhale`, nor `resume` `Résumé`. Queries are often typed
-- without accents, and the English parser keeps an accented word as written.
-- A text with accents now also stores its words without them, at the lowest
-- weight (D), so a row holding the word as typed ranks first.
--
-- OPERATIONAL COST: catalog-only. Adds an extension and functions,
-- and takes no lock on events. Rows written from now on are
-- folded; scripts/backfill-folded-search-words.ts fills existing ones, outside a
-- deploy.
--
-- unaccent ships with the standard PostgreSQL contrib modules, as pg_trgm does,
-- and is a trusted extension, so the database owner can create it.
CREATE EXTENSION IF NOT EXISTS unaccent WITH SCHEMA public;

-- The accented words of a text, each with what it is without accents: `İhale` is
-- `Ihale`, `straße` is `strasse`. The search entry and the preview of a match both
-- read this, so a word found by its folded form is found again in the text.
--
-- The text is split into words first. Folded as a whole, `Gönderen/Alıcı` would
-- become ASCII and be read as one file path. The words of a tag stay out, as they
-- do for the text itself, and unaccent turns `«` into `<<`, so the brackets it
-- adds become spaces before the result is parsed.
-- The unaccent rules know some letters only as a base letter and a separate
-- accent (NFD), such as `й`. NFC puts back together what is not an accent, such
-- as Korean. Normalizing takes the square of a run of accents (80,000 took 12s),
-- so a word over 2046 bytes, which a tsvector cannot hold anyway, is only
-- unaccented.
CREATE OR REPLACE FUNCTION public.accented_words(value text)
RETURNS TABLE (place bigint, word text, folded text) LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT parsed.place, parsed.word, translate(CASE
      WHEN octet_length(parsed.word) > 2046 THEN public.unaccent('public.unaccent'::regdictionary, parsed.word)
      ELSE normalize(public.unaccent('public.unaccent'::regdictionary, normalize(parsed.word, NFD)), NFC)
    END, '<>', '  ')
  FROM ts_parse('default', value) WITH ORDINALITY parsed(kind, word, place)
  WHERE octet_length(value) > length(value)
    AND octet_length(parsed.word) > length(parsed.word)
    AND parsed.kind NOT IN (SELECT tokid FROM ts_token_type('default') WHERE alias IN ('tag', 'blank'))
$$;

-- Adds to a search entry the words its text has only without accents. When they
-- do not fit in the 1 MB a tsvector can hold, folds the opening only, or nothing:
-- the words as written are never given up for them.
CREATE OR REPLACE FUNCTION public.add_folded_search_words(words tsvector, title text, body text)
RETURNS tsvector LANGUAGE plpgsql STABLE PARALLEL SAFE AS $$
DECLARE
  opening text;
  folded_words text;
  max_chars integer;
BEGIN
  FOREACH max_chars IN ARRAY ARRAY[1000000, 100000] LOOP
    opening := left(COALESCE(title, '') || ' ' || COALESCE(body, ''), max_chars);
    folded_words := (SELECT string_agg(a.folded, ' ' ORDER BY a.place) FROM public.accented_words(opening) a);
    IF folded_words IS NULL THEN
      RETURN words;
    END IF;
    BEGIN
      RETURN words || ts_delete(to_tsvector('pg_catalog.english', folded_words), tsvector_to_array(words));
    EXCEPTION WHEN program_limit_exceeded THEN
      NULL;
    END;
  END LOOP;
  RETURN words;
END $$;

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
  NEW.search_tsv := public.add_folded_search_words(NEW.search_tsv, NEW.title, NEW.payload_text);
  RETURN NEW;
END $$;

-- migrate:down
-- Forward-only: recall previews read accented_words, and rows already folded stay valid.
