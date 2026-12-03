-- migrate:up
-- lobu:no-quiesce -- existing hooks keep their scope keys; quota writers are enabled separately
ALTER TABLE write_approval_policies DROP CONSTRAINT IF EXISTS write_approval_policies_hook_check;
ALTER TABLE write_approval_policies
  -- squawk-ignore prefer-robust-stmts -- transactional migration
  ADD CONSTRAINT write_approval_policies_hook_check CHECK (
    (hook = 'operation' AND tool_patterns IS NULL)
    OR (
      resource_class = 'connector_action'
      AND kind = 'guardrail'
      AND hook IN ('message_in', 'reply_out', 'tool_call')
      AND connector_key IS NULL AND connection_id IS NULL
      AND operation_key IS NULL AND operation_category IS NULL AND audience IS NULL
      AND (tool_patterns IS NULL OR (
        hook = 'tool_call' AND cardinality(tool_patterns) BETWEEN 1 AND 50
        AND array_ndims(tool_patterns) = 1 AND array_position(tool_patterns, NULL) IS NULL
      ))
    )
    OR (hook = 'operation_quota' AND resource_class = 'connector_action' AND kind = 'guardrail'
        AND principal_kind IS NULL AND principal_id IS NULL
        AND connector_key IS NULL AND connection_id IS NULL AND operation_key IS NULL
        AND operation_category IS NULL AND audience IS NULL AND tool_patterns IS NULL
        AND target_agent_id IS NULL AND entity_type_slug IS NULL AND field_path IS NULL AND entity_id IS NULL
        AND CASE WHEN jsonb_typeof(condition) = 'array' THEN
          jsonb_array_length(condition) = 1 AND jsonb_typeof(condition->0) = 'object'
          AND (condition #>> '{0,budget_id}') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        ELSE false END) IS TRUE
  ) NOT VALID;
ALTER TABLE write_approval_policies
  -- squawk-ignore prefer-robust-stmts -- transactional migration
  VALIDATE CONSTRAINT write_approval_policies_hook_check;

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

-- migrate:down
DO $$ BEGIN
  IF EXISTS (SELECT FROM write_approval_policies WHERE hook = 'operation_quota') THEN
    RAISE EXCEPTION 'Remove active usage limits explicitly before rolling back';
  END IF;
END $$;
ALTER TABLE write_approval_policies DROP CONSTRAINT IF EXISTS write_approval_policies_hook_check;
ALTER TABLE write_approval_policies
  -- squawk-ignore prefer-robust-stmts -- transactional migration
  ADD CONSTRAINT write_approval_policies_hook_check CHECK (
    (hook = 'operation' AND tool_patterns IS NULL)
    OR (
      resource_class = 'connector_action'
      AND kind = 'guardrail'
      AND hook IN ('message_in', 'reply_out', 'tool_call')
      AND connector_key IS NULL AND connection_id IS NULL
      AND operation_key IS NULL AND operation_category IS NULL AND audience IS NULL
      AND (tool_patterns IS NULL OR (
        hook = 'tool_call' AND cardinality(tool_patterns) BETWEEN 1 AND 50
        AND array_ndims(tool_patterns) = 1 AND array_position(tool_patterns, NULL) IS NULL
      ))
    )
  ) NOT VALID;
ALTER TABLE write_approval_policies
  -- squawk-ignore prefer-robust-stmts -- transactional migration
  VALIDATE CONSTRAINT write_approval_policies_hook_check;

CREATE OR REPLACE FUNCTION write_approval_policy_scope_key(p write_approval_policies) RETURNS text
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT md5(jsonb_strip_nulls(jsonb_build_object(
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
  ))::text)
$$;
