-- BE-003 · Autenticação (fora da modelagem de propósito, seção 4.1): credenciais, refresh
-- tokens e a função bootstrap_user, que cria o "primeiro acesso" de um usuário.
--
-- bootstrap_user é SECURITY DEFINER e pertence a app_owner (quem roda as migrações). Como
-- app_owner é dono das tabelas e o RLS não está em modo FORCE, os INSERT de dentro dela ignoram
-- as políticas: um usuário recém-criado ainda não é membro de nada, e workspaces não tem
-- política de INSERT. Só app_user pode executá-la (REVOKE de PUBLIC no fim).

-- Up Migration

-- Credenciais (senha) e sessões (refresh tokens). Sem RLS: só a API acessa,
-- e só pelas rotas de autenticação.
CREATE TABLE auth_credentials (
    user_id        uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    password_hash  text NOT NULL,                -- argon2id
    updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE refresh_tokens (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    family_id    uuid NOT NULL,                  -- mesma "família" ao rotacionar
    token_hash   bytea NOT NULL UNIQUE,          -- sha256 do token; o token em si não é guardado
    user_agent   text,
    created_at   timestamptz NOT NULL DEFAULT now(),
    expires_at   timestamptz NOT NULL,
    used_at      timestamptz,                    -- preenchido ao rotacionar
    revoked_at   timestamptz
);
CREATE INDEX ON refresh_tokens (user_id);
CREATE INDEX ON refresh_tokens (family_id);
-- Para um futuro job que apaga tokens vencidos (fora do MVP; o índice é barato).
CREATE INDEX ON refresh_tokens (expires_at);

-- Explícito, embora o ALTER DEFAULT PRIVILEGES de docker/init.sql já cubra.
GRANT SELECT, INSERT, UPDATE, DELETE ON auth_credentials, refresh_tokens TO app_user;

-- Cria usuário, credencial, workspace pessoal, membro owner, pessoa "eu"
-- e categorias padrão. Devolve o id do usuário e do workspace.
CREATE FUNCTION bootstrap_user(p_email citext, p_display_name text, p_password_hash text)
RETURNS TABLE (user_id uuid, workspace_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_user uuid; v_ws uuid;
BEGIN
    INSERT INTO users (email, display_name) VALUES (p_email, p_display_name) RETURNING id INTO v_user;
    INSERT INTO auth_credentials (user_id, password_hash) VALUES (v_user, p_password_hash);
    INSERT INTO workspaces (name, created_by) VALUES ('Minhas finanças', v_user) RETURNING id INTO v_ws;
    INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (v_ws, v_user, 'owner');
    INSERT INTO people (workspace_id, name, is_self) VALUES (v_ws, p_display_name, true);
    INSERT INTO categories (workspace_id, code, name, scope, color, sort_order) VALUES
        (v_ws, 'A',  'Assinaturas',        'expense', '#8E7CC3', 1),
        (v_ws, 'H',  'Casa',               'expense', '#6FA8DC', 2),
        (v_ws, 'S',  'Saúde',              'expense', '#93C47D', 3),
        (v_ws, 'P',  'Produtividade',      'expense', '#76A5AF', 4),
        (v_ws, 'L',  'Lazer',              'expense', '#FFD966', 5),
        (v_ws, 'T',  'Transporte',         'expense', '#F6B26B', 6),
        (v_ws, 'CF', 'Comer fora',         'expense', '#E06666', 7),
        (v_ws, 'AM', 'Mercado',            'expense', '#C27BA0', 8),
        (v_ws, 'I',  'Investimento',       'expense', '#45818E', 9),
        (v_ws, 'D',  'Dívidas',            'expense', '#999999', 10),
        (v_ws, 'CA', 'Compras aleatórias', 'expense', '#B4A7D6', 11),
        (v_ws, 'OO', 'Despesas de outros', 'expense', '#D9D9D9', 12),
        (v_ws, 'SAL','Salário',            'income',  '#6AA84F', 13),
        (v_ws, 'RE', 'Repasses',           'income',  '#A2C4C9', 14);
    RETURN QUERY SELECT v_user, v_ws;
END $$;
REVOKE ALL ON FUNCTION bootstrap_user FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bootstrap_user TO app_user;

-- Down Migration

DROP FUNCTION bootstrap_user;
DROP TABLE refresh_tokens;
DROP TABLE auth_credentials;
