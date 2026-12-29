-- migrate:up
-- lobu:no-quiesce (the column keeps its type and every word it holds today; running code only gains matches)
--
-- `ihale` did not find `İhale`, nor `resume` `Résumé`. Queries are often typed
-- without accents, and the English parser keeps an accented word as written.
-- A text with accents now also stores its words without them, at the lowest
-- weight (D), so a row holding the word as typed ranks first.
--
-- OPERATIONAL COST: catalog-only. Adds an extension, a text search configuration
-- and functions, and takes no lock on events. Rows written from now on are
-- folded; scripts/backfill-folded-search-words.ts fills existing ones, outside a
-- deploy.
--
-- unaccent ships with the standard PostgreSQL contrib modules, as pg_trgm does,
-- and is a trusted extension, so the database owner can create it.
CREATE EXTENSION IF NOT EXISTS unaccent WITH SCHEMA public;

-- The accented words of a text as they would be typed without accents: `İhale` is
-- `Ihale`, `straße` is `strasse`. NULL when the text has none.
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
CREATE OR REPLACE FUNCTION public.fold_accented_words(value text)
RETURNS text LANGUAGE sql STABLE STRICT PARALLEL SAFE AS $$
  SELECT CASE WHEN octet_length(value) > length(value) THEN (
    SELECT translate(string_agg(CASE
        WHEN octet_length(word) > 2046 THEN public.unaccent('public.unaccent'::regdictionary, word)
        ELSE normalize(public.unaccent('public.unaccent'::regdictionary, normalize(word, NFD)), NFC)
      END, ' ' ORDER BY place), '<>', '  ')
    FROM ts_parse('default', value) WITH ORDINALITY words(kind, word, place)
    WHERE octet_length(word) > length(word)
      AND kind NOT IN (SELECT tokid FROM ts_token_type('default') WHERE alias IN ('tag', 'blank'))
  ) END
$$;

-- Reads the words of a text as written and folds each one, for previews.
DROP TEXT SEARCH CONFIGURATION IF EXISTS public.english_unaccent;
CREATE TEXT SEARCH CONFIGURATION public.english_unaccent (COPY = pg_catalog.english);
ALTER TEXT SEARCH CONFIGURATION public.english_unaccent
  ALTER MAPPING FOR word, hword, hword_part, numword, numhword, hword_numpart
  WITH public.unaccent, pg_catalog.english_stem;

-- Adds to a search entry the words its text has only without accents. When they
-- do not fit in the 1 MB a tsvector can hold, folds the opening only, or nothing:
-- the words as written are never given up for them.
CREATE OR REPLACE FUNCTION public.add_folded_search_words(words tsvector, title text, body text)
RETURNS tsvector LANGUAGE plpgsql STABLE PARALLEL SAFE AS $$
DECLARE
  folded text;
  max_chars integer;
BEGIN
  FOREACH max_chars IN ARRAY ARRAY[1000000, 100000] LOOP
    folded := public.fold_accented_words(left(COALESCE(title, '') || ' ' || COALESCE(body, ''), max_chars));
    IF folded IS NULL THEN
      RETURN words;
    END IF;
    BEGIN
      RETURN words || ts_delete(to_tsvector('pg_catalog.english', folded), tsvector_to_array(words));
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
-- Forward-only: recall previews use english_unaccent, and rows already folded stay valid.
