-- Miyar server schema, version 3: email sign-in with one-time codes, and account approval.
-- status: 'pending' accounts are waiting for an administrator and cannot sign in; 'disabled' accounts are turned off.
-- account_type: 'organisation' (an address in ALLOWED_EMAIL_DOMAINS, or company single sign-on) or 'personal'.
ALTER TABLE users ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'pending', 'disabled'));
ALTER TABLE users ADD COLUMN IF NOT EXISTS account_type text NOT NULL DEFAULT 'organisation' CHECK (account_type IN ('organisation', 'personal'));
-- Codes are stored only as an HMAC keyed with SESSION_SECRET, so a copy of the database does not reveal them.
CREATE TABLE IF NOT EXISTS email_codes (
  id          uuid PRIMARY KEY,
  org_id      uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  email       text NOT NULL,
  code_hash   text NOT NULL,
  attempts    integer NOT NULL DEFAULT 0,
  ip          text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz
);
CREATE INDEX IF NOT EXISTS email_codes_email ON email_codes (org_id, email, created_at DESC);
CREATE INDEX IF NOT EXISTS email_codes_ip ON email_codes (ip, created_at DESC);
