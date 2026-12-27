-- BE-181 · Membros do espaço: ver, mudar o papel, remover e sair.

-- Up Migration

-- Tira um membro: o dono tira qualquer um, e cada um tira a si mesmo. As políticas só deixam o dono mexer
-- em workspace_members, e um viewer não alteraria people. Os acessos de agentes saem em cascata (036).
-- Quem chama garante que sobra um dono.
CREATE FUNCTION remove_member(p_workspace uuid, p_user uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    IF p_user IS DISTINCT FROM current_app_user() AND NOT is_member(p_workspace, 'owner') THEN
        RAISE insufficient_privilege;
    END IF;
    DELETE FROM workspace_members WHERE workspace_id = p_workspace AND user_id = p_user;
    IF NOT FOUND THEN RETURN false; END IF;
    UPDATE people SET linked_user_id = NULL
     WHERE workspace_id = p_workspace AND linked_user_id = p_user;
    RETURN true;
END $$;
REVOKE ALL ON FUNCTION remove_member(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION remove_member(uuid, uuid) TO app_user;

-- O histórico passa a registrar os membros. Altera a definição atual da função, como a 041: copiá-la de
-- uma migração antiga desfaria o que veio depois.
DO $do$
DECLARE
    def text := pg_get_functiondef('audit_change()'::regprocedure);
    at_start CONSTANT text := $q$    IF TG_OP <> 'INSERT' THEN v_old := $q$;
    at_diff  CONSTANT text := $q$    IF TG_OP = 'UPDATE' THEN$q$;
BEGIN
    def := replace(def, at_start, $a$    -- Quem cria um espaço entra nele na mesma hora: não é uma mudança de acesso.
    IF TG_TABLE_NAME = 'workspace_members' AND TG_OP = 'INSERT' AND to_jsonb(NEW) ->> 'role' = 'owner' THEN
        RETURN NULL;
    END IF;

$a$ || at_start);
    def := replace(def, at_diff, $b$    IF TG_TABLE_NAME = 'workspace_members' THEN
        SELECT v_item || jsonb_build_object('name', display_name) INTO v_item
          FROM users WHERE id = (v_row ->> 'user_id')::uuid;
    END IF;

$b$ || at_diff);
    EXECUTE def;
END $do$;
CREATE TRIGGER workspace_members_audit AFTER INSERT OR UPDATE OR DELETE ON workspace_members
    FOR EACH ROW EXECUTE FUNCTION audit_change('user_id', 'user_id');

-- Down Migration

-- O histórico dos membros se perde.
DROP TRIGGER workspace_members_audit ON workspace_members;
DELETE FROM audit_log WHERE table_name = 'workspace_members';
DO $do$
DECLARE def text := pg_get_functiondef('audit_change()'::regprocedure);
BEGIN
    def := replace(def, $a$    -- Quem cria um espaço entra nele na mesma hora: não é uma mudança de acesso.
    IF TG_TABLE_NAME = 'workspace_members' AND TG_OP = 'INSERT' AND to_jsonb(NEW) ->> 'role' = 'owner' THEN
        RETURN NULL;
    END IF;

$a$, '');
    def := replace(def, $b$    IF TG_TABLE_NAME = 'workspace_members' THEN
        SELECT v_item || jsonb_build_object('name', display_name) INTO v_item
          FROM users WHERE id = (v_row ->> 'user_id')::uuid;
    END IF;

$b$, '');
    EXECUTE def;
END $do$;
DROP FUNCTION remove_member(uuid, uuid);
