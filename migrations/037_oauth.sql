-- BE-165 · OAuth para conectores de agentes de IA: pedidos de autorização e códigos.
--
-- Sem RLS, como agent_grants (036): o pedido chega antes de saber quem é o usuário, e o código é trocado
-- por um cliente sem login. Só `src/modules/oauth/` acessa (regra de lint).

-- Up Migration

-- O que o cliente pediu em /oauth/authorize, enquanto a pessoa decide. Some quando ela responde.
CREATE TABLE oauth_requests (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    client_id       text NOT NULL,                  -- URL do documento do cliente
    client_name     text NOT NULL,                  -- escrito pelo cliente, não verificado
    redirect_uri    text NOT NULL,
    state           text NOT NULL,
    code_challenge  text NOT NULL,                  -- PKCE S256
    resource        text NOT NULL,                  -- endereço MCP pedido: o espaço pode nem existir
    scopes          text[] NOT NULL,
    created_at      timestamptz NOT NULL DEFAULT now(),
    expires_at      timestamptz NOT NULL
);

CREATE TABLE oauth_codes (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    code_hash       bytea NOT NULL UNIQUE,          -- sha256; o código não é guardado
    client_id       text NOT NULL,
    client_name     text NOT NULL,
    redirect_uri    text NOT NULL,
    code_challenge  text NOT NULL,
    workspace_id    uuid NOT NULL,
    user_id         uuid NOT NULL,                  -- quem autorizou
    scopes          text[] NOT NULL,
    created_at      timestamptz NOT NULL DEFAULT now(),
    expires_at      timestamptz NOT NULL,
    used_at         timestamptz,
    -- o que o código gerou: se ele aparecer de novo, é isto que se revoga
    grant_id        uuid REFERENCES agent_grants (id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, user_id)
        REFERENCES workspace_members (workspace_id, user_id) ON DELETE CASCADE
);
CREATE INDEX ON oauth_codes (workspace_id, user_id);
CREATE INDEX ON oauth_codes (grant_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON oauth_requests, oauth_codes TO app_user;

-- A que cliente a autorização pertence. Tokens criados à mão não têm.
ALTER TABLE agent_grants ADD COLUMN client_id text;
ALTER TABLE agent_grants ADD CHECK ((kind = 'oauth') = (client_id IS NOT NULL));

-- Down Migration

ALTER TABLE agent_grants DROP COLUMN client_id;
DROP TABLE oauth_codes;
DROP TABLE oauth_requests;
