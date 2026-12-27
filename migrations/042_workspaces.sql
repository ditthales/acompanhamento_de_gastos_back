-- BE-180 · Criar e arquivar espaços, e escolher o padrão.

-- Up Migration

-- O espaço que abre primeiro. Pode apontar para um que ficou inacessível: quem lê confere (D-035).
ALTER TABLE users ADD COLUMN default_workspace_id uuid REFERENCES workspaces(id) ON DELETE SET NULL;

-- workspaces não tem política de INSERT, e create_workspace (039) aceita qualquer dono: por aqui, só o
-- usuário da transação cria, e para si.
CREATE FUNCTION create_my_workspace(p_name text, p_id uuid) RETURNS uuid
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
    SELECT create_workspace(current_app_user(), p_name, COALESCE(p_id, gen_random_uuid()))
$$;
REVOKE ALL ON FUNCTION create_my_workspace(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION create_my_workspace(text, uuid) TO app_user;

-- Down Migration

DROP FUNCTION create_my_workspace(text, uuid);
ALTER TABLE users DROP COLUMN default_workspace_id;
