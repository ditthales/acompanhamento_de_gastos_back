-- BE-145 · Cadastro só por convite.
--
-- Sem RLS, como auth_credentials e refresh_tokens (005): o convite existe antes do usuário, então não
-- há `app.user_id` para uma política usar. Só as rotas de autenticação acessam (regra de lint).

-- Up Migration

CREATE TABLE signup_invites (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    code_hash   bytea NOT NULL UNIQUE,      -- sha256; o código não é guardado
    email       citext,                     -- NULL = serve para qualquer e-mail
    created_at  timestamptz NOT NULL DEFAULT now(),
    expires_at  timestamptz NOT NULL,
    used_at     timestamptz,
    used_by     uuid REFERENCES users(id) ON DELETE SET NULL
);

GRANT SELECT, INSERT, UPDATE, DELETE ON signup_invites TO app_user;

-- Down Migration

DROP TABLE signup_invites;
