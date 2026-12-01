-- What a direct MCP client's tool results have already said is waiting for its
-- user in a workspace. A tool result carries a one-line notice only when
-- something not yet mentioned appears, so a user's clients hear about each new
-- due Automation window or notification once, and reading or completing items
-- never repeats what is left.
--
-- transaction:false for the CONCURRENTLY index build; every statement is
-- individually rerunnable so a partial failure can retry.

-- migrate:up transaction:false
-- lobu:no-quiesce  (additive: a new empty table and a nullable column no deployed code reads or writes)

-- The due work last announced to a user's clients in a workspace, per agent
-- binding: the due set depends on the binding, so bindings never overwrite each
-- other's set. `due_keys` holds `run:<run id>` for a queued run and
-- `window:<automation id>:<next_run_at>` for a scheduled window, so a key never
-- recurs; at most 51 entries. A row exists only once something was announced.
CREATE TABLE IF NOT EXISTS public.mcp_due_work_announcements (
  user_id text NOT NULL REFERENCES public."user"(id) ON DELETE CASCADE,
  organization_id text NOT NULL REFERENCES public.organization(id) ON DELETE CASCADE,
  -- NULL for clients with no agent binding.
  agent_id text,
  due_keys text[] NOT NULL,
  CONSTRAINT mcp_due_work_announcements_scope_key
    UNIQUE NULLS NOT DISTINCT (user_id, organization_id, agent_id),
  CONSTRAINT mcp_due_work_announcements_org_agent_fkey
    FOREIGN KEY (organization_id, agent_id)
    REFERENCES public.agents(organization_id, id) ON DELETE CASCADE
);
-- Serves the organization and agent FKs' cascade deletes; the unique key serves
-- the user's.
-- squawk-ignore require-concurrent-index-creation -- brand-new empty table
CREATE INDEX IF NOT EXISTS mcp_due_work_announcements_org_agent
  ON public.mcp_due_work_announcements (organization_id, agent_id);

-- When a tool result first mentioned this delivery to its user; NULL until
-- then. Set once per delivery under its row lock, so a delivery whose
-- transaction commits after a newer one was announced is still announced.
ALTER TABLE public.notification_targets
  ADD COLUMN IF NOT EXISTS announced_at timestamptz;

-- Heal an INVALID carcass from a failed CONCURRENTLY build so every retry can
-- rebuild it (same shape as 20261010220000).
DO $heal$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'idx_notification_targets_user_unannounced'
      AND NOT i.indisvalid
  ) THEN
    EXECUTE 'DROP INDEX public.idx_notification_targets_user_unannounced';
  END IF;
END
$heal$;

-- The per-call read: a user's unread deliveries not yet mentioned. Rows leave
-- the index once announced or read, so it holds only what is new.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_notification_targets_user_unannounced
  ON public.notification_targets (user_id)
  WHERE read_at IS NULL AND announced_at IS NULL;

-- migrate:down transaction:false

DROP INDEX CONCURRENTLY IF EXISTS public.idx_notification_targets_user_unannounced;
ALTER TABLE public.notification_targets DROP COLUMN IF EXISTS announced_at;
DROP TABLE IF EXISTS public.mcp_due_work_announcements;
