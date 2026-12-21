-- Security keys (passkeys, WebAuthn / FIDO2) and recovery codes as second factors for local sign-in (docs/SECURITY.md,
-- "Security keys and recovery codes"). The authenticator app stays: these are added next to it, never instead of it.

-- One row per registered key. credential_id is the authenticator's own id (base64url), public_key its COSE public key,
-- sign_count the counter it last reported (a counter that goes backwards means a cloned key and is refused).
-- rp_id and origin are the address the key was registered at: a key only works at that address (WebAuthn's own rule),
-- so they are kept with the key and do not move when Administration > Web address changes.
CREATE TABLE platform.security_keys (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES platform.users(id) ON DELETE CASCADE,
  credential_id  text NOT NULL UNIQUE,
  public_key     bytea NOT NULL,
  sign_count     bigint NOT NULL DEFAULT 0 CHECK (sign_count >= 0),
  transports     text[] NOT NULL DEFAULT '{}',
  name           text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
  rp_id          text NOT NULL,
  origin         text NOT NULL,
  backed_up      boolean NOT NULL DEFAULT false,
  created_at     timestamptz NOT NULL DEFAULT now(),
  last_used_at   timestamptz
);
CREATE INDEX idx_security_keys_user ON platform.security_keys(user_id);

-- A WebAuthn challenge waiting for the browser's answer: short-lived and single use (the row is deleted when it is answered).
-- purpose 'sign_in' rows are created only after the password was right, so the row is the pending sign-in;
-- 'register' rows only for a fully signed-in person who has just given their password or code again.
CREATE TABLE platform.webauthn_challenges (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES platform.users(id) ON DELETE CASCADE,
  purpose     text NOT NULL CHECK (purpose IN ('register', 'sign_in')),
  challenge   text NOT NULL,
  rp_id       text NOT NULL,
  origin      text NOT NULL,
  expires_at  timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_webauthn_challenges_expires ON platform.webauthn_challenges(expires_at);

-- Ten single-use recovery codes per person, stored as Argon2id hashes like passwords. Generating a new set replaces the old one.
CREATE TABLE platform.recovery_codes (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES platform.users(id) ON DELETE CASCADE,
  code_hash   text NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_recovery_codes_user ON platform.recovery_codes(user_id) WHERE used_at IS NULL;
