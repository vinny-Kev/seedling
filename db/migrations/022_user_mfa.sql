-- TOTP multi-factor authentication (authenticator apps such as Microsoft Authenticator). Additive only.
--   user_mfa_factors      one TOTP factor per user; secret_enc is AES-256-GCM ciphertext (key: MFA_ENCRYPTION_KEY),
--                         never the plaintext. last_step blocks replay of an already used 30 s code.
--   user_recovery_codes   single-use codes stored only as keyed hashes.
-- Rollback: db/rollback/022_user_mfa.down.sql (drops both tables; every user would have to enrol again).
CREATE TABLE IF NOT EXISTS user_mfa_factors (
    user_id          bigint      PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    secret_enc       text        NOT NULL,
    confirmed_at     timestamptz,
    last_step        bigint      NOT NULL DEFAULT 0,
    failed_attempts  integer     NOT NULL DEFAULT 0,
    locked_until     timestamptz,
    created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS user_recovery_codes (
    id         bigserial   PRIMARY KEY,
    user_id    bigint      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code_hash  text        NOT NULL,
    used_at    timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (user_id, code_hash)
);
