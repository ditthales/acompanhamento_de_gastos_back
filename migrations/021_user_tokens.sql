-- BE-147 · Links de uso único enviados por e-mail (recuperar a senha; confirmar o e-mail no BE-148).
--
-- Sem RLS, como auth_credentials e refresh_tokens (005): quem abre o link ainda não entrou, então não
-- há `app.user_id` para uma política usar. Só as rotas de autenticação acessam (regra de lint).

-- Up Migration

CREATE TABLE user_tokens (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    purpose     text NOT NULL CHECK (purpose IN ('password_reset', 'email_verification')),
    email       citext NOT NULL,                    -- para onde o link foi
    token_hash  bytea NOT NULL UNIQUE,              -- sha256; o token não é guardado
    created_at  timestamptz NOT NULL DEFAULT now(),
    expires_at  timestamptz NOT NULL,
    used_at     timestamptz                         -- usado, ou cancelado por um mais novo
);
CREATE INDEX ON user_tokens (user_id, purpose);

GRANT SELECT, INSERT, UPDATE, DELETE ON user_tokens TO app_user;

-- Down Migration

DROP TABLE user_tokens;
