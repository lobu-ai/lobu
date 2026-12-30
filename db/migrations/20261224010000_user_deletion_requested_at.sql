-- migrate:up
-- lobu:no-quiesce (additive nullable column, existing readers remain compatible)

-- Set when a person deletes their account. The account can no longer sign in or
-- use a token. Erasing its data is a separate step.
ALTER TABLE public."user"
    ADD COLUMN IF NOT EXISTS deletion_requested_at timestamptz NULL;

-- migrate:down

-- Retain the column on rollback. Removing it would reopen deleted accounts.
