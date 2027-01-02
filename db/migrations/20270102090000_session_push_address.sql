-- migrate:up
-- lobu:no-quiesce (additive: a nullable column no earlier code reads or writes)

-- Where a signed-in app gets its alerts: "apns:<sandbox|production>:<app id>:<token>".
-- The app sets it with Better Auth's /update-session. It lives on the session,
-- so signing out or revoking the session also stops the alerts.
ALTER TABLE public.session
    ADD COLUMN IF NOT EXISTS "pushAddress" text;

-- One phone follows one sign-in, whoever used it before.
-- squawk-ignore require-concurrent-index-creation -- no row qualifies yet; the build is one short scan of a small table
CREATE UNIQUE INDEX IF NOT EXISTS "session_pushAddress_key"
    ON public.session ("pushAddress") WHERE "pushAddress" IS NOT NULL;

-- migrate:down

DROP INDEX IF EXISTS public."session_pushAddress_key";
ALTER TABLE public.session DROP COLUMN IF EXISTS "pushAddress";
