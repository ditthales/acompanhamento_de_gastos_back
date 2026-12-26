-- BE-162 · Autorizações de agentes de IA: cada uma vale para um espaço e uma pessoa.
--
-- Sem RLS, como refresh_tokens (005): a conferência do token acontece antes de saber quem é o usuário.
-- Só `src/modules/agents/` acessa (regra de lint), e as consultas da tela filtram por espaço e pessoa.

-- Up Migration

CREATE TABLE agent_grants (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id  uuid NOT NULL,
    user_id       uuid NOT NULL,                    -- quem autorizou
    kind          text NOT NULL CHECK (kind IN ('token', 'oauth')),
    name          text NOT NULL,
    scopes        text[] NOT NULL CHECK (scopes <> '{}'
                                         AND scopes <@ ARRAY['finance:read', 'finance:write']),
    token_hash    bytea UNIQUE,                     -- sha256; o token não é guardado
    created_at    timestamptz NOT NULL DEFAULT now(),
    expires_at    timestamptz NOT NULL,
    last_used_at  timestamptz,
    revoked_at    timestamptz,
    CHECK ((kind = 'token') = (token_hash IS NOT NULL)),
    -- quem sai do espaço, ou tem a conta apagada, perde as autorizações junto
    FOREIGN KEY (workspace_id, user_id)
        REFERENCES workspace_members (workspace_id, user_id) ON DELETE CASCADE
);
CREATE INDEX ON agent_grants (workspace_id, user_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON agent_grants TO app_user;

-- Down Migration

DROP TABLE agent_grants;
