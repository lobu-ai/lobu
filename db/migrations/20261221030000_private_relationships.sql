-- squawk-ignore-file prefer-robust-stmts
-- migrate:up
-- lobu:no-quiesce  The existing app can still write local/public links. No private
-- link creation ships in this rollout. Deploy these readers on every replica
-- before enabling private writes, and keep this release as the rollback floor.
SET LOCAL lock_timeout = '5s';

-- The member role cannot read another workspace's entities, even for a public
-- catalog. Expose just a boolean, bound to the same owner as the role policy.
CREATE FUNCTION public.lobu_member_sql_relationship_visible(integer) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.entity_relationships r
    JOIN public.entities f ON f.id = r.from_entity_id AND f.deleted_at IS NULL
    JOIN public.entities t ON t.id = r.to_entity_id AND t.deleted_at IS NULL
    JOIN public.entity_types ft ON ft.id = f.entity_type_id AND ft.deleted_at IS NULL
    JOIN public.entity_types tt ON tt.id = t.entity_type_id AND tt.deleted_at IS NULL
    JOIN public.entity_relationship_types rt ON rt.id = r.relationship_type_id AND rt.deleted_at IS NULL
    JOIN public.organization o ON o.id = t.organization_id
    JOIN public.organization vocab ON vocab.id = rt.organization_id
    WHERE r.id = $1 AND r.organization_id = current_setting('lobu.member_sql_org', true)
      AND r.deleted_at IS NULL AND r.metadata #>> '{_lobu_claims,manual,private_target}' IS NULL
      AND f.organization_id = r.organization_id
      AND (o.id = r.organization_id OR (o.visibility = 'public' AND tt.slug <> '$member'))
      AND (vocab.id = r.organization_id OR vocab.visibility = 'public')
      AND o.metadata::jsonb->>'deletion_requested_at' IS NULL
      AND vocab.metadata::jsonb->>'deletion_requested_at' IS NULL
  )
$$;
REVOKE ALL ON FUNCTION public.lobu_member_sql_relationship_visible(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.lobu_member_sql_relationship_visible(integer) TO lobu_member_sql;
ALTER POLICY member_sql_scope ON public.entity_relationships USING (
  organization_id = current_setting('lobu.member_sql_org', true)
  AND public.lobu_member_sql_relationship_visible(id)
);

CREATE OR REPLACE FUNCTION lobu_guard_source_relationships() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE rt entity_relationship_types; source_type entity_types; type_id bigint;
  peer text := NEW.metadata #>> '{_lobu_claims,manual,private_target}';
  retained_type_rehome boolean := false;
BEGIN
  -- A private claim stays private, including after publication and on its tombstone.
  IF TG_OP = 'UPDATE' AND peer IS DISTINCT FROM OLD.metadata #>> '{_lobu_claims,manual,private_target}' THEN
    RAISE EXCEPTION 'Relationship privacy is immutable';
  END IF;
  IF peer IS NOT NULL THEN
    IF peer = NEW.organization_id OR (TG_OP = 'INSERT' AND
       peer IS DISTINCT FROM current_setting('lobu.private_relationship_target', true))
       OR (TG_OP = 'UPDATE' AND OLD.organization_id IS DISTINCT FROM NEW.organization_id)
       OR (NEW.metadata->'_lobu_claims') - 'manual' <> '{}'::jsonb THEN
      RAISE EXCEPTION 'Private relationships require a dedicated manual claim';
    END IF;
    -- Purge may move a borrowed type to its local replacement. The owner
    -- stays fixed, and even tombstones must keep an ordinary type.
    SELECT * INTO rt FROM entity_relationship_types WHERE id = NEW.relationship_type_id FOR SHARE;
    IF NOT FOUND OR rt.purpose IS NOT NULL OR rt.slug = 'member_of' THEN
      RAISE EXCEPTION 'Private relationships require an ordinary relationship type';
    END IF;
    -- Retiring an endpoint retains its edges. Moving an existing live
    -- edge from borrowed vocabulary to the same local slug must still work;
    -- privacy, owner and endpoint immutability are enforced independently.
    IF TG_OP = 'UPDATE' AND OLD.deleted_at IS NULL
       AND NEW.relationship_type_id IS DISTINCT FROM OLD.relationship_type_id
       AND NEW.metadata IS NOT DISTINCT FROM OLD.metadata
       AND rt.organization_id = NEW.organization_id THEN
      SELECT EXISTS (
        SELECT 1 FROM entity_relationship_types previous
        WHERE previous.id = OLD.relationship_type_id
          AND previous.organization_id <> NEW.organization_id AND previous.slug = rt.slug
      ) INTO retained_type_rehome;
    END IF;
    IF NEW.deleted_at IS NULL AND (rt.deleted_at IS NOT NULL OR (NOT retained_type_rehome AND NOT EXISTS (
      SELECT 1 FROM entity_types ft, entity_types tt
      WHERE ft.id = COALESCE(NEW.from_entity_type_id, (
          SELECT entity_type_id FROM entities WHERE id = NEW.from_entity_id
            AND organization_id = NEW.organization_id AND deleted_at IS NULL))
        AND tt.id = COALESCE(NEW.to_entity_type_id, (
          SELECT entity_type_id FROM entities WHERE id = NEW.to_entity_id
            AND organization_id = peer AND deleted_at IS NULL))
        AND (NEW.from_entity_id IS NOT NULL OR ft.organization_id = NEW.organization_id)
        AND (NEW.to_entity_id IS NOT NULL OR tt.organization_id = peer)
        AND ft.deleted_at IS NULL AND tt.deleted_at IS NULL
        AND left(ft.slug, 1) <> '$' AND left(tt.slug, 1) <> '$'
      FOR SHARE OF ft, tt
    ))) THEN
      RAISE EXCEPTION 'Private relationships require ordinary endpoints and type';
    END IF;
  ELSIF TG_OP = 'INSERT' AND NEW.to_entity_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM entities e JOIN organization o ON o.id = e.organization_id
    WHERE e.id = NEW.to_entity_id AND o.id <> NEW.organization_id AND o.visibility <> 'public'
  ) THEN
    RAISE EXCEPTION 'A private target requires an authorized manual relationship';
  END IF;
  IF TG_OP = 'UPDATE' AND (peer IS NOT NULL OR OLD.from_entity_type_id IS NOT NULL OR OLD.to_entity_type_id IS NOT NULL) AND
     (NEW.from_entity_id, NEW.from_entity_type_id, NEW.from_source_key, NEW.to_entity_id, NEW.to_entity_type_id, NEW.to_source_key)
     IS DISTINCT FROM
     (OLD.from_entity_id, OLD.from_entity_type_id, OLD.from_source_key, OLD.to_entity_id, OLD.to_entity_type_id, OLD.to_source_key) THEN
    RAISE EXCEPTION 'Source relationship endpoints are immutable; unlink and create a new relationship';
  END IF;
  IF NEW.from_entity_type_id IS NULL AND NEW.to_entity_type_id IS NULL THEN RETURN NEW; END IF;
  IF peer IS NULL THEN
    SELECT * INTO rt FROM entity_relationship_types WHERE id = NEW.relationship_type_id FOR SHARE;
  END IF;
  IF rt.purpose IN ('authorization', 'identity') OR rt.slug = 'member_of' THEN
    RAISE EXCEPTION 'Authorization and identity associations require stored endpoints';
  END IF;
  -- Withdrawals and vocabulary moves do not need a live source.
  IF NEW.deleted_at IS NOT NULL OR retained_type_rehome THEN RETURN NEW; END IF;
  FOR type_id IN SELECT DISTINCT id FROM unnest(ARRAY[NEW.from_entity_type_id, NEW.to_entity_type_id]) AS ids(id)
    WHERE id IS NOT NULL ORDER BY id LOOP
    SELECT * INTO source_type FROM entity_types WHERE id = type_id FOR SHARE;
    IF source_type.deleted_at IS NOT NULL OR source_type.backing_sql IS NULL
       OR source_type.metadata_schema->>'x-lobu-record-key' IS NULL THEN
      RAISE EXCEPTION 'Source endpoints require a live workspace type with a declared stable record key';
    END IF;
    -- The authoring side is always local. The target may name a type owned by
    -- a public workspace or the authorized peer. Live reads still apply.
    IF source_type.organization_id IS DISTINCT FROM NEW.organization_id
       AND (NEW.from_entity_type_id = type_id OR (source_type.organization_id IS DISTINCT FROM peer AND NOT EXISTS (
         SELECT 1 FROM organization WHERE id = source_type.organization_id AND visibility = 'public'
       ))) THEN
      RAISE EXCEPTION 'Source relationship requires a local source and a local or public target';
    END IF;
  END LOOP;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION lobu_guard_source_relationship_type() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE blocking_ids bigint[];
BEGIN
  IF (NEW.purpose IN ('authorization', 'identity') OR NEW.slug = 'member_of')
     AND EXISTS (SELECT 1 FROM entity_relationships WHERE relationship_type_id = OLD.id
       AND metadata #>> '{_lobu_claims,manual,private_target}' IS NOT NULL) THEN
    RAISE EXCEPTION 'An ordinary relationship type is required by existing claims'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'entity_relationship_types_source_endpoint_purpose';
  END IF;
  IF (NEW.purpose IN ('authorization', 'identity') OR NEW.slug = 'member_of')
     AND EXISTS (SELECT 1 FROM entity_relationships WHERE relationship_type_id = OLD.id
       AND deleted_at IS NULL AND (from_entity_type_id IS NOT NULL OR to_entity_type_id IS NOT NULL)) THEN
    SELECT array_agg(id) INTO blocking_ids FROM (
      SELECT id FROM entity_relationships WHERE relationship_type_id = OLD.id AND organization_id = OLD.organization_id
        AND deleted_at IS NULL AND (from_entity_type_id IS NOT NULL OR to_entity_type_id IS NOT NULL) ORDER BY id LIMIT 25
    ) AS blockers;
    IF blocking_ids IS NULL THEN
      RAISE EXCEPTION 'Source relationships in other workspaces use this relationship type, so it cannot become an authorization or identity association'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'entity_relationship_types_source_endpoint_purpose';
    END IF;
    RAISE EXCEPTION 'Source relationships cannot become authorization or identity associations; unlink relationship IDs % then retry (at most 25 shown)', blocking_ids
      USING ERRCODE = 'check_violation', CONSTRAINT = 'entity_relationship_types_source_endpoint_purpose';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION lobu_guard_source_type_contract() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE blocking_ids bigint[];
BEGIN
  -- The publisher's own live edges block deletion and every contract change.
  IF (NEW.deleted_at, NEW.backing_sql, NEW.backing_source, NEW.metadata_schema->>'x-lobu-record-key')
     IS DISTINCT FROM (OLD.deleted_at, OLD.backing_sql, OLD.backing_source, OLD.metadata_schema->>'x-lobu-record-key') THEN
    SELECT array_agg(id) INTO blocking_ids FROM (
      SELECT id FROM entity_relationships WHERE organization_id = OLD.organization_id AND deleted_at IS NULL
        AND (from_entity_type_id = OLD.id OR to_entity_type_id = OLD.id) ORDER BY id LIMIT 25
    ) AS blockers;
    IF EXISTS (SELECT FROM entity_relationships WHERE id = ANY(blocking_ids)
               AND metadata #>> '{_lobu_claims,manual,private_target}' IS NOT NULL) THEN
      RAISE EXCEPTION 'Source record contract has live relationships; unlink before changing the contract'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'entity_types_source_relationship_contract';
    END IF;
    IF blocking_ids IS NOT NULL THEN
      RAISE EXCEPTION 'Source record contract has live relationships; unlink relationship IDs % then retry changing backing, key, or deleting the type (at most 25 shown)', blocking_ids
        USING ERRCODE = 'check_violation', CONSTRAINT = 'entity_types_source_relationship_contract';
    END IF;
  END IF;
  -- Other workspaces' edges never veto deletion or a backing edit: a retired
  -- type withholds them. The key column is what every stored key means, so it
  -- cannot change in place while any workspace holds a live edge; a new type
  -- (new ID) replaces it instead. Other workspaces' relationship IDs stay private.
  IF NEW.metadata_schema->>'x-lobu-record-key' IS DISTINCT FROM OLD.metadata_schema->>'x-lobu-record-key'
     AND (EXISTS (SELECT 1 FROM entity_relationships WHERE to_entity_type_id = OLD.id AND deleted_at IS NULL)
       OR EXISTS (SELECT 1 FROM entity_relationships WHERE from_entity_type_id = OLD.id AND deleted_at IS NULL)) THEN
    RAISE EXCEPTION 'Other workspaces link to records by this key; delete this type and create a new one to change its record key'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'entity_types_source_relationship_contract';
  END IF;
  RETURN NEW;
END $$;

-- migrate:down
SET LOCAL lock_timeout = '5s';
LOCK TABLE public.entity_relationships IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT FROM public.entity_relationships WHERE metadata #>> '{_lobu_claims,manual,private_target}' IS NOT NULL) THEN
    RAISE EXCEPTION 'Cannot restore old readers while private relationship history remains';
  END IF;
END $$;
ALTER POLICY member_sql_scope ON public.entity_relationships USING (
  organization_id = current_setting('lobu.member_sql_org', true)
);
DROP FUNCTION public.lobu_member_sql_relationship_visible(integer);

CREATE OR REPLACE FUNCTION lobu_guard_source_relationships() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE rt entity_relationship_types; source_type entity_types; type_id bigint;
BEGIN
  IF TG_OP = 'UPDATE' AND (OLD.from_entity_type_id IS NOT NULL OR OLD.to_entity_type_id IS NOT NULL) AND
     (NEW.from_entity_id, NEW.from_entity_type_id, NEW.from_source_key, NEW.to_entity_id, NEW.to_entity_type_id, NEW.to_source_key)
     IS DISTINCT FROM
     (OLD.from_entity_id, OLD.from_entity_type_id, OLD.from_source_key, OLD.to_entity_id, OLD.to_entity_type_id, OLD.to_source_key) THEN
    RAISE EXCEPTION 'Source relationship endpoints are immutable; unlink and create a new relationship';
  END IF;
  IF NEW.from_entity_type_id IS NULL AND NEW.to_entity_type_id IS NULL THEN RETURN NEW; END IF;
  SELECT * INTO rt FROM entity_relationship_types WHERE id = NEW.relationship_type_id FOR SHARE;
  IF rt.purpose IN ('authorization', 'identity') OR rt.slug = 'member_of' THEN
    RAISE EXCEPTION 'Authorization and identity associations require stored endpoints';
  END IF;
  -- Withdrawals remain possible after a source disconnect or disappearance.
  IF NEW.deleted_at IS NOT NULL THEN RETURN NEW; END IF;
  FOR type_id IN SELECT DISTINCT id FROM unnest(ARRAY[NEW.from_entity_type_id, NEW.to_entity_type_id]) AS ids(id)
    WHERE id IS NOT NULL ORDER BY id LOOP
    SELECT * INTO source_type FROM entity_types WHERE id = type_id FOR SHARE;
    IF source_type.deleted_at IS NOT NULL OR source_type.backing_sql IS NULL
       OR source_type.metadata_schema->>'x-lobu-record-key' IS NULL THEN
      RAISE EXCEPTION 'Source endpoints require a live workspace type with a declared stable record key';
    END IF;
    -- The authoring side is always local. The target may name a type owned by
    -- a public workspace; source ACLs are additionally enforced at read/write.
    IF source_type.organization_id IS DISTINCT FROM NEW.organization_id
       AND (NEW.from_entity_type_id = type_id OR NOT EXISTS (
         SELECT 1 FROM organization WHERE id = source_type.organization_id AND visibility = 'public'
       )) THEN
      RAISE EXCEPTION 'Source relationship requires a local source and a local or public target';
    END IF;
  END LOOP;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION lobu_guard_source_relationship_type() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE blocking_ids bigint[];
BEGIN
  IF (NEW.purpose IN ('authorization', 'identity') OR NEW.slug = 'member_of')
     AND EXISTS (SELECT 1 FROM entity_relationships WHERE relationship_type_id = OLD.id
       AND deleted_at IS NULL AND (from_entity_type_id IS NOT NULL OR to_entity_type_id IS NOT NULL)) THEN
    SELECT array_agg(id) INTO blocking_ids FROM (
      SELECT id FROM entity_relationships WHERE relationship_type_id = OLD.id AND organization_id = OLD.organization_id
        AND deleted_at IS NULL AND (from_entity_type_id IS NOT NULL OR to_entity_type_id IS NOT NULL) ORDER BY id LIMIT 25
    ) AS blockers;
    IF blocking_ids IS NULL THEN
      RAISE EXCEPTION 'Source relationships in other workspaces use this relationship type, so it cannot become an authorization or identity association'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'entity_relationship_types_source_endpoint_purpose';
    END IF;
    RAISE EXCEPTION 'Source relationships cannot become authorization or identity associations; unlink relationship IDs % then retry (at most 25 shown)', blocking_ids
      USING ERRCODE = 'check_violation', CONSTRAINT = 'entity_relationship_types_source_endpoint_purpose';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION lobu_guard_source_type_contract() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE blocking_ids bigint[];
BEGIN
  -- The publisher's own live edges block deletion and every contract change.
  IF (NEW.deleted_at, NEW.backing_sql, NEW.backing_source, NEW.metadata_schema->>'x-lobu-record-key')
     IS DISTINCT FROM (OLD.deleted_at, OLD.backing_sql, OLD.backing_source, OLD.metadata_schema->>'x-lobu-record-key') THEN
    SELECT array_agg(id) INTO blocking_ids FROM (
      SELECT id FROM entity_relationships WHERE organization_id = OLD.organization_id AND deleted_at IS NULL
        AND (from_entity_type_id = OLD.id OR to_entity_type_id = OLD.id) ORDER BY id LIMIT 25
    ) AS blockers;
    IF blocking_ids IS NOT NULL THEN
      RAISE EXCEPTION 'Source record contract has live relationships; unlink relationship IDs % then retry changing backing, key, or deleting the type (at most 25 shown)', blocking_ids
        USING ERRCODE = 'check_violation', CONSTRAINT = 'entity_types_source_relationship_contract';
    END IF;
  END IF;
  -- Other workspaces' edges never veto deletion or a backing edit: a retired
  -- type withholds them. The key column is what every stored key means, so it
  -- cannot change in place while any workspace holds a live edge; a new type
  -- (new ID) replaces it instead. Other workspaces' relationship IDs stay private.
  IF NEW.metadata_schema->>'x-lobu-record-key' IS DISTINCT FROM OLD.metadata_schema->>'x-lobu-record-key'
     AND (EXISTS (SELECT 1 FROM entity_relationships WHERE to_entity_type_id = OLD.id AND deleted_at IS NULL)
       OR EXISTS (SELECT 1 FROM entity_relationships WHERE from_entity_type_id = OLD.id AND deleted_at IS NULL)) THEN
    RAISE EXCEPTION 'Other workspaces link to records by this key; delete this type and create a new one to change its record key'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'entity_types_source_relationship_contract';
  END IF;
  RETURN NEW;
END $$;
