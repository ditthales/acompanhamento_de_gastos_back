-- BE-160 · As políticas de RLS são avaliadas uma vez por consulta, e não uma vez por linha.
-- `is_member(workspace_id)` rodava para cada linha lida. Agora cada política compara a coluna com a
-- lista de espaços do usuário, que o PostgreSQL calcula uma vez (o `SELECT` sem referência à linha).
-- Quem vê e quem grava não muda. Tabela nova com `workspace_id` usa a mesma forma: um teste cobra.

-- Up Migration

-- Espaços em que o usuário logado tem pelo menos o papel dado (ordem do enum: owner < editor < viewer).
CREATE FUNCTION my_workspaces(p_min workspace_role DEFAULT 'viewer')
RETURNS uuid[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT COALESCE(array_agg(m.workspace_id), '{}') FROM workspace_members m
    WHERE m.user_id = current_app_user() AND m.role <= p_min
$$;

DO $$
DECLARE
    p record;
    test text;
BEGIN
    FOR p IN SELECT tablename, policyname, cmd, with_check FROM pg_policies
              WHERE schemaname = 'public' AND qual LIKE 'is\_member(%'
    LOOP
        test := format('%I = ANY ((SELECT my_workspaces(%L))::uuid[])',
            CASE WHEN p.tablename = 'workspaces' THEN 'id' ELSE 'workspace_id' END,
            CASE WHEN p.cmd = 'SELECT' THEN 'viewer'
                 WHEN p.tablename IN ('workspaces', 'workspace_members') THEN 'owner'
                 ELSE 'editor' END);
        EXECUTE format('ALTER POLICY %I ON %I USING (%s)', p.policyname, p.tablename, test)
             || CASE WHEN p.with_check IS NULL THEN '' ELSE format(' WITH CHECK (%s)', test) END;
    END LOOP;
END $$;

-- Down Migration

DO $$
DECLARE
    p record;
    test text;
BEGIN
    FOR p IN SELECT tablename, policyname, cmd, with_check FROM pg_policies
              WHERE schemaname = 'public' AND qual LIKE '%my\_workspaces(%'
    LOOP
        test := format('is_member(%I, %L)',
            CASE WHEN p.tablename = 'workspaces' THEN 'id' ELSE 'workspace_id' END,
            CASE WHEN p.cmd = 'SELECT' THEN 'viewer'
                 WHEN p.tablename IN ('workspaces', 'workspace_members') THEN 'owner'
                 ELSE 'editor' END);
        EXECUTE format('ALTER POLICY %I ON %I USING (%s)', p.policyname, p.tablename, test)
             || CASE WHEN p.with_check IS NULL THEN '' ELSE format(' WITH CHECK (%s)', test) END;
    END LOOP;
END $$;

DROP FUNCTION my_workspaces(workspace_role);
