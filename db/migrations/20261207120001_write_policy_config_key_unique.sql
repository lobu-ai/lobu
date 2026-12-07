-- migrate:up transaction:false
-- lobu:no-quiesce  (additive: a partial index over a column only new code writes)

-- One rule per config key in an organization. The scope key already makes a
-- keyed row unique; this index states the identity directly, so a lookup by
-- config key reads one row.
--
-- Cost: write_approval_policies is bounded policy configuration (thousands of
-- rows at most), and every existing row has a NULL config key, so the partial
-- index starts empty. CONCURRENTLY keeps policy writes flowing while it builds.
DO $heal$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'write_approval_policies_config_key_unique'
      AND NOT i.indisvalid
  ) THEN
    EXECUTE 'DROP INDEX public.write_approval_policies_config_key_unique';
  END IF;
END
$heal$;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS write_approval_policies_config_key_unique
  ON public.write_approval_policies (organization_id, config_key)
  WHERE config_key IS NOT NULL;

-- migrate:down transaction:false

DROP INDEX CONCURRENTLY IF EXISTS public.write_approval_policies_config_key_unique;
