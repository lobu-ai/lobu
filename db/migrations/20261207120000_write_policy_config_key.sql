-- migrate:up
-- lobu:no-quiesce  (additive: a nullable column no running code reads or writes; the scope key changes only for keyed rows, and none exist until lobu apply writes them)

-- A policy declared in lobu.config carries its config key: its identity within
-- the organization. Rules created in the Policies page leave it NULL.
--
-- Cost: ADD COLUMN of a nullable column without a default is a metadata-only
-- change (O(1)). Replacing the function rewrites no rows: existing rows have a
-- NULL config key, so their stored scope_key is unchanged.
ALTER TABLE write_approval_policies ADD COLUMN IF NOT EXISTS config_key text;

-- A keyed rule is addressed by its config key alone. Editing its target, mode
-- or conditions then updates the row in place, and two config keys can never
-- collapse into one row. An unkeyed row keeps the scope key it had.
CREATE OR REPLACE FUNCTION write_approval_policy_scope_key(p write_approval_policies) RETURNS text
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT CASE
  WHEN p.config_key IS NOT NULL THEN 'config:' || p.config_key
  WHEN p.hook = 'operation_quota' THEN 'operation_quota:' || (p.condition #>> '{0,budget_id}')
  ELSE md5(jsonb_strip_nulls(jsonb_build_object(
    'resource_class', p.resource_class,
    'principal_kind', p.principal_kind,
    'principal_id', p.principal_id,
    'operation_key', p.operation_key,
    'connector_key', p.connector_key,
    'connection_id', p.connection_id,
    'operation_category', p.operation_category,
    'target_agent_id', p.target_agent_id,
    'entity_type_slug', p.entity_type_slug,
    'field_path', p.field_path,
    'entity_id', p.entity_id,
    'kind', p.kind,
    'audience', p.audience,
    'condition', p.condition::text,
    'hook', NULLIF(p.hook, 'operation'),
    'tool_patterns', p.tool_patterns
  ))::text) END
$$;

-- migrate:down
DO $$ BEGIN
  IF EXISTS (SELECT FROM write_approval_policies WHERE config_key IS NOT NULL) THEN
    RAISE EXCEPTION 'Remove policies managed in lobu.config before rolling back';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION write_approval_policy_scope_key(p write_approval_policies) RETURNS text
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN p.hook = 'operation_quota' THEN 'operation_quota:' || (p.condition #>> '{0,budget_id}')
  ELSE md5(jsonb_strip_nulls(jsonb_build_object(
    'resource_class', p.resource_class,
    'principal_kind', p.principal_kind,
    'principal_id', p.principal_id,
    'operation_key', p.operation_key,
    'connector_key', p.connector_key,
    'connection_id', p.connection_id,
    'operation_category', p.operation_category,
    'target_agent_id', p.target_agent_id,
    'entity_type_slug', p.entity_type_slug,
    'field_path', p.field_path,
    'entity_id', p.entity_id,
    'kind', p.kind,
    'audience', p.audience,
    'condition', p.condition::text,
    'hook', NULLIF(p.hook, 'operation'),
    'tool_patterns', p.tool_patterns
  ))::text) END
$$;

-- squawk-ignore ban-drop-column -- no keyed rows remain (asserted above)
ALTER TABLE write_approval_policies DROP COLUMN IF EXISTS config_key;
