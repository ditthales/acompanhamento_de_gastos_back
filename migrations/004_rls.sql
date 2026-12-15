-- BE-002 · Row Level Security (modelagem, seção 11.3) e permissões do papel app_user.
-- app_user não é dono das tabelas e não tem BYPASSRLS: toda leitura e escrita passa
-- pelas políticas abaixo. As views são security_invoker, então o RLS vale nelas também.

-- Up Migration

-- A aplicação abre a transação com: SET LOCAL app.user_id = '<uuid do usuário logado>';
CREATE FUNCTION current_app_user() RETURNS uuid
LANGUAGE sql STABLE AS $$ SELECT current_setting('app.user_id', true)::uuid $$;

CREATE FUNCTION is_member(p_workspace uuid, p_min workspace_role DEFAULT 'viewer')
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT EXISTS (
        SELECT 1 FROM workspace_members m
        WHERE m.workspace_id = p_workspace
          AND m.user_id = current_app_user()
          AND m.role <= p_min          -- ordem do enum: owner < editor < viewer
    )
$$;

DO $$
DECLARE t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['people','accounts','categories','cycles','account_statements',
                             'split_rules','split_rule_participants','installment_plans',
                             'recurring_templates','transactions','transaction_shares','settlements']
    LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('CREATE POLICY read_%1$s  ON %1$I FOR SELECT USING (is_member(workspace_id))', t);
        EXECUTE format('CREATE POLICY write_%1$s ON %1$I FOR ALL USING (is_member(workspace_id, ''editor'')) WITH CHECK (is_member(workspace_id, ''editor''))', t);
    END LOOP;
END $$;

ALTER TABLE workspace_members ENABLE ROW LEVEL SECURITY;
CREATE POLICY read_members  ON workspace_members FOR SELECT USING (is_member(workspace_id));
CREATE POLICY write_members ON workspace_members FOR ALL
    USING (is_member(workspace_id, 'owner')) WITH CHECK (is_member(workspace_id, 'owner'));

ALTER TABLE workspaces ENABLE ROW LEVEL SECURITY;
CREATE POLICY read_ws  ON workspaces FOR SELECT USING (is_member(id));
CREATE POLICY write_ws ON workspaces FOR UPDATE USING (is_member(id, 'owner'));

-- =========================================================
-- Permissões do papel da API (app_user)
-- =========================================================
GRANT USAGE ON SCHEMA public TO app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_user;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO app_user;
ALTER DEFAULT PRIVILEGES FOR ROLE app_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_user;
ALTER DEFAULT PRIVILEGES FOR ROLE app_owner IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO app_user;

-- Down Migration

-- USAGE no schema e os ALTER DEFAULT PRIVILEGES ficam: também vêm de docker/init.sql.
REVOKE SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public FROM app_user;

DROP POLICY write_ws ON workspaces;
DROP POLICY read_ws  ON workspaces;
ALTER TABLE workspaces DISABLE ROW LEVEL SECURITY;

DROP POLICY write_members ON workspace_members;
DROP POLICY read_members  ON workspace_members;
ALTER TABLE workspace_members DISABLE ROW LEVEL SECURITY;

DO $$
DECLARE t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['settlements','transaction_shares','transactions','recurring_templates',
                             'installment_plans','split_rule_participants','split_rules',
                             'account_statements','cycles','categories','accounts','people']
    LOOP
        EXECUTE format('DROP POLICY write_%1$s ON %1$I', t);
        EXECUTE format('DROP POLICY read_%1$s  ON %1$I', t);
        EXECUTE format('ALTER TABLE %I DISABLE ROW LEVEL SECURITY', t);
    END LOOP;
END $$;

DROP FUNCTION is_member(uuid, workspace_role);
DROP FUNCTION current_app_user();
