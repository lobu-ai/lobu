-- migrate:up
-- lobu:no-quiesce  (additive: a NOT NULL column with a constant default; code before this deploy never names it, and its inserts get the default)

-- The connector operations admitted in a conversation, for permission rules
-- that depend on what already happened in it ("after a lookup, block sends").
-- Shape: { "<connector>::<operation>": <id of the first run admitted for it> },
-- at most 128 operation keys. A conversation past the cap gets the reserved key
-- "$truncated": true, which rules treat as having seen every operation.
-- Written only by an admitted run's claim transaction.
--
-- Cost: ADD COLUMN with a constant (non-volatile) default is a metadata-only
-- change on PG 11+ (O(1)): existing rows read the default without a rewrite.
-- It takes a brief ACCESS EXCLUSIVE lock on public.conversations for the
-- catalog update only.
ALTER TABLE public.conversations
  ADD COLUMN IF NOT EXISTS policy_operations jsonb NOT NULL DEFAULT '{}'::jsonb;

-- migrate:down
ALTER TABLE public.conversations DROP COLUMN IF EXISTS policy_operations;
