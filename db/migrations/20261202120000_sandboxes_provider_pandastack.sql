-- migrate:up
-- lobu:no-quiesce -- only widens the allowed provider kinds; code from before this deploy never writes the new value

-- Allow the PandaStack runtime provider (gateway/runtime/providers/pandastack.ts)
-- as a sandbox's provider_kind. Existing rows already satisfy the wider check.
ALTER TABLE public.sandboxes
  -- squawk-ignore prefer-robust-stmts -- transactional migration
  DROP CONSTRAINT IF EXISTS sandboxes_provider_kind_check;
ALTER TABLE public.sandboxes
  -- squawk-ignore prefer-robust-stmts -- transactional migration
  ADD CONSTRAINT sandboxes_provider_kind_check
    CHECK (provider_kind IN ('vercel', 'cloudflare', 'e2b', 'daytona', 'pandastack')) NOT VALID;
ALTER TABLE public.sandboxes
  -- squawk-ignore prefer-robust-stmts -- transactional migration
  VALIDATE CONSTRAINT sandboxes_provider_kind_check;

-- migrate:down
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.sandboxes WHERE provider_kind = 'pandastack') THEN
    RAISE EXCEPTION 'Delete PandaStack sandboxes before rolling back';
  END IF;
END $$;
ALTER TABLE public.sandboxes
  -- squawk-ignore prefer-robust-stmts -- transactional migration
  DROP CONSTRAINT IF EXISTS sandboxes_provider_kind_check;
ALTER TABLE public.sandboxes
  -- squawk-ignore prefer-robust-stmts -- transactional migration
  ADD CONSTRAINT sandboxes_provider_kind_check
    CHECK (provider_kind IN ('vercel', 'cloudflare', 'e2b', 'daytona')) NOT VALID;
ALTER TABLE public.sandboxes
  -- squawk-ignore prefer-robust-stmts -- transactional migration
  VALIDATE CONSTRAINT sandboxes_provider_kind_check;
