-- migrate:up
-- lobu:no-quiesce

ALTER TABLE public.oauth_tokens
  ADD COLUMN IF NOT EXISTS rotated_at timestamptz;

COMMENT ON COLUMN public.oauth_tokens.rotated_at IS
  'When a public refresh token was exchanged. NULL for explicit revocations and tokens exchanged before retry tracking.';

-- migrate:down
ALTER TABLE public.oauth_tokens
  DROP COLUMN IF EXISTS rotated_at;
