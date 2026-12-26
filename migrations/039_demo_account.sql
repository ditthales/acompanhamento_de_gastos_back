-- BE-192 · Conta de demonstração (D-032).
-- No máximo uma, achada sempre por esta coluna. Nenhuma rota a grava: só src/modules/demo, com a
-- conexão de app_owner.

-- Up Migration

ALTER TABLE users ADD COLUMN is_demo boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX users_one_demo ON users (is_demo) WHERE is_demo;

-- O espaço de quem começa: membro owner, pessoa "eu" e categorias padrão. Saiu de bootstrap_user, para
-- a demonstração ser refeita com o mesmo SQL do cadastro.
CREATE FUNCTION create_workspace(p_user uuid, p_name text, p_id uuid DEFAULT gen_random_uuid())
RETURNS uuid
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
    INSERT INTO workspaces (id, name, created_by) VALUES (p_id, p_name, p_user);
    INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (p_id, p_user, 'owner');
    INSERT INTO people (workspace_id, name, is_self)
        SELECT p_id, display_name, true FROM users WHERE id = p_user;
    INSERT INTO categories (workspace_id, code, name, scope, color, sort_order) VALUES
        (p_id, 'A',  'Assinaturas',        'expense', '#8E7CC3', 1),
        (p_id, 'H',  'Casa',               'expense', '#6FA8DC', 2),
        (p_id, 'S',  'Saúde',              'expense', '#93C47D', 3),
        (p_id, 'P',  'Produtividade',      'expense', '#76A5AF', 4),
        (p_id, 'L',  'Lazer',              'expense', '#FFD966', 5),
        (p_id, 'T',  'Transporte',         'expense', '#F6B26B', 6),
        (p_id, 'CF', 'Comer fora',         'expense', '#E06666', 7),
        (p_id, 'AM', 'Mercado',            'expense', '#C27BA0', 8),
        (p_id, 'I',  'Investimento',       'expense', '#45818E', 9),
        (p_id, 'D',  'Dívidas',            'expense', '#999999', 10),
        (p_id, 'CA', 'Compras aleatórias', 'expense', '#B4A7D6', 11),
        (p_id, 'OO', 'Despesas de outros', 'expense', '#D9D9D9', 12),
        (p_id, 'SAL','Salário',            'income',  '#6AA84F', 13),
        (p_id, 'RE', 'Repasses',           'income',  '#A2C4C9', 14);
    RETURN p_id;
END $$;
-- app_user só chega nela por dentro de bootstrap_user.
REVOKE ALL ON FUNCTION create_workspace(uuid, text, uuid) FROM PUBLIC, app_user;

CREATE OR REPLACE FUNCTION bootstrap_user(p_email citext, p_display_name text, p_password_hash text)
RETURNS TABLE (user_id uuid, workspace_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_user uuid;
BEGIN
    INSERT INTO users (email, display_name) VALUES (p_email, p_display_name) RETURNING id INTO v_user;
    INSERT INTO auth_credentials (user_id, password_hash) VALUES (v_user, p_password_hash);
    RETURN QUERY SELECT v_user, create_workspace(v_user, 'Minhas finanças');
END $$;

-- Down Migration

CREATE OR REPLACE FUNCTION bootstrap_user(p_email citext, p_display_name text, p_password_hash text)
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

DROP FUNCTION create_workspace(uuid, text, uuid);
DROP INDEX users_one_demo;
ALTER TABLE users DROP COLUMN is_demo;
