-- BE-202 · Lembretes de vencimento: um por dia e por espaço para cada pessoa.
--
-- due_reminders_sent não tem RLS, como push_outbox (047): é controle interno, e só `src/modules/push/`
-- a consulta (regra de lint).

-- Up Migration

-- Quem insere a linha do dia manda o aviso. Fica gravada também quando não havia nada a avisar.
CREATE TABLE due_reminders_sent (
    user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    local_date   date NOT NULL,                     -- no fuso da pessoa
    created_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, workspace_id, local_date)
);
CREATE INDEX ON due_reminders_sent (workspace_id);

GRANT SELECT, INSERT ON due_reminders_sent TO app_user;

-- Os espaços de quem quer lembrete e tem aparelho. SECURITY DEFINER: quem procura é a API, sem usuário, e
-- workspace_members tem RLS. Só diz a quem avisar; os vencimentos são lidos em nome de cada pessoa.
CREATE FUNCTION due_reminder_targets()
RETURNS TABLE (user_id uuid, workspace_id uuid, timezone text, hour smallint, last_date date)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
    SELECT u.id, w.id, u.timezone, coalesce(p.hour, 9::smallint),
           (SELECT max(s.local_date) FROM due_reminders_sent s
             WHERE s.user_id = u.id AND s.workspace_id = w.id)
      FROM users u
      JOIN workspace_members m ON m.user_id = u.id
      JOIN workspaces w ON w.id = m.workspace_id AND w.archived_at IS NULL
      LEFT JOIN notification_preferences p ON p.user_id = u.id
     WHERE u.deleted_at IS NULL
       AND coalesce(p.due_reminders, true)
       AND EXISTS (SELECT 1 FROM push_subscriptions d WHERE d.user_id = u.id)
$$;
REVOKE ALL ON FUNCTION due_reminder_targets() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION due_reminder_targets() TO app_user;

-- Down Migration

DROP FUNCTION due_reminder_targets();
DROP TABLE due_reminders_sent;
