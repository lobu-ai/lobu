-- migrate:up
-- lobu:no-quiesce  (additive: a nullable column old pods never name; a failure an old pod records during the rollout can sit beside an earlier code until the feed's next write by new code)

-- The typed code of the failure `last_error` describes, when the failing side
-- could tell one from structure: a ToolErrorCode the worker reported with the
-- sync's completion, or the code of a dependency-unavailable marker. NULL when
-- the failure carried no code, and whenever `last_error` is NULL. Every writer
-- of `last_error` writes this column in the same statement.
--
-- Cost: ADD COLUMN of a nullable column without a default is a metadata-only
-- change (O(1)). No backfill: a NULL code reads as "no typed reason".
ALTER TABLE feeds ADD COLUMN IF NOT EXISTS last_error_code text;

-- migrate:down
-- squawk-ignore ban-drop-column -- the column is derived failure metadata; dropping it loses only the typed code of each feed's latest failure
ALTER TABLE feeds DROP COLUMN IF EXISTS last_error_code;
