-- BE-166 · Tokens das autorizações por OAuth: o de acesso, de 1 hora, e o de renovação, trocado a cada uso.
--
-- Sem RLS, como agent_grants (036): a conferência acontece antes de saber quem é o usuário. Só
-- `src/modules/agents/` acessa (regra de lint).

-- Up Migration

CREATE TABLE agent_tokens (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    grant_id    uuid NOT NULL REFERENCES agent_grants (id) ON DELETE CASCADE,
    kind        text NOT NULL CHECK (kind IN ('access', 'refresh')),
    token_hash  bytea NOT NULL UNIQUE,              -- sha256; o token não é guardado
    created_at  timestamptz NOT NULL DEFAULT now(),
    expires_at  timestamptz NOT NULL,
    used_at     timestamptz                         -- renovação: quando foi trocado
);
CREATE INDEX ON agent_tokens (grant_id);
CREATE INDEX ON agent_tokens (expires_at);

GRANT SELECT, INSERT, UPDATE, DELETE ON agent_tokens TO app_user;

-- Down Migration

DROP TABLE agent_tokens;
