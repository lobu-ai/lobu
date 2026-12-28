-- migrate:up
-- lobu:no-quiesce (additive: a new table and nullable columns no earlier code reads or writes)

-- One company identity provider (SAML or OIDC) per workspace. The table and its
-- column names are the ones Better Auth's SSO plugin reads and writes.
-- "oidcConfig" and "samlConfig" hold credentials and are encrypted by the app.
CREATE TABLE IF NOT EXISTS public."ssoProvider" (
    id text PRIMARY KEY,
    "providerId" text NOT NULL UNIQUE,
    issuer text NOT NULL,
    domain text NOT NULL,
    "domainVerified" boolean NOT NULL DEFAULT false,
    "oidcConfig" text,
    "samlConfig" text,
    -- Who set it up. The sign-in must outlive that person's account.
    "userId" text REFERENCES public."user"(id) ON DELETE SET NULL,
    "organizationId" text NOT NULL UNIQUE REFERENCES public.organization(id) ON DELETE CASCADE
);

-- Two workspaces cannot both vouch for one email domain.
-- squawk-ignore require-concurrent-index-creation -- new table in the same transaction
CREATE UNIQUE INDEX IF NOT EXISTS "ssoProvider_verified_domain_key"
    ON public."ssoProvider" (domain) WHERE "domainVerified";

-- Set on a session that company sign-in created. Such a session opens only that
-- provider's workspace, and ends when the provider is removed.
ALTER TABLE public.session
    ADD COLUMN IF NOT EXISTS "ssoProviderId" text
        -- squawk-ignore adding-foreign-key-constraint -- a new column with no default is all NULL, so PostgreSQL skips the validation scan
        REFERENCES public."ssoProvider"("providerId") ON DELETE CASCADE;

-- squawk-ignore require-concurrent-index-creation -- no row qualifies yet; the build is one short scan of a small table
CREATE INDEX IF NOT EXISTS "session_ssoProviderId_idx"
    ON public.session ("ssoProviderId") WHERE "ssoProviderId" IS NOT NULL;

-- When the workspace began to require company sign-in. Empty means it does not.
ALTER TABLE public.organization
    ADD COLUMN IF NOT EXISTS "ssoRequiredAt" timestamptz;

-- migrate:down

-- Sessions from company sign-in must not turn into ordinary sessions.
DELETE FROM public.session WHERE "ssoProviderId" IS NOT NULL;
ALTER TABLE public.organization DROP COLUMN IF EXISTS "ssoRequiredAt";
ALTER TABLE public.session DROP COLUMN IF EXISTS "ssoProviderId";
-- squawk-ignore ban-drop-table -- rolling back removes company sign-in; each workspace would set it up again
DROP TABLE IF EXISTS public."ssoProvider";
