-- BE-203 · Chaves de acesso (passkeys): entrar com Face ID, Touch ID ou a digital.
--
-- Sem RLS, como user_tokens (021): quem entra ainda não é um usuário. Só `src/modules/passkeys/` consulta
-- (regra de lint). O rosto e a digital nunca saem do aparelho: aqui fica só a chave pública.

-- Up Migration

CREATE TABLE passkeys (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    credential_id bytea NOT NULL UNIQUE,            -- dado pelo aparelho
    public_key    bytea NOT NULL,                   -- no formato COSE
    sign_count    bigint NOT NULL DEFAULT 0,        -- sempre 0 nas chaves sincronizadas
    transports    text[] NOT NULL DEFAULT '{}',
    name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
    created_at    timestamptz NOT NULL DEFAULT now(),
    last_used_at  timestamptz
);
CREATE INDEX ON passkeys (user_id);

-- Um desafio vale para uma tentativa: usar é apagar.
CREATE TABLE passkey_challenges (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    challenge_hash bytea NOT NULL UNIQUE,
    user_id        uuid REFERENCES users(id) ON DELETE CASCADE,  -- nulo no de entrada
    expires_at     timestamptz NOT NULL
);
CREATE INDEX ON passkey_challenges (user_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON passkeys, passkey_challenges TO app_user;

-- Down Migration

DROP TABLE passkey_challenges;
DROP TABLE passkeys;
