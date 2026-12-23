-- BE-151 · Limpeza diária (src/jobs/cleanup.ts).
--
-- A guarda de ciclo fechado abre só para o job: a conexão é de app_owner E a chave app.purge está
-- ligada na transação. É session_user, e não current_user: os DELETE em cascata das chaves
-- estrangeiras rodam como o dono da tabela, então current_user abriria a guarda para um app_user que
-- ligasse a chave.

-- Up Migration

CREATE OR REPLACE FUNCTION assert_cycle_open(p_cycle uuid) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    IF session_user = 'app_owner' AND current_setting('app.purge', true) = 'on' THEN
        RETURN;
    END IF;
    IF p_cycle IS NOT NULL
       AND EXISTS (SELECT 1 FROM cycles WHERE id = p_cycle AND status = 'closed') THEN
        RAISE EXCEPTION 'CYCLE_CLOSED' USING ERRCODE = 'P0001';
    END IF;
END $$;

-- Quem some deixa o espaço, a pessoa e o lançamento dos outros sem autor.
ALTER TABLE workspaces
    ALTER COLUMN created_by DROP NOT NULL,
    DROP CONSTRAINT workspaces_created_by_fkey,
    ADD CONSTRAINT workspaces_created_by_fkey
        FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE people
    DROP CONSTRAINT people_linked_user_id_fkey,
    ADD CONSTRAINT people_linked_user_id_fkey
        FOREIGN KEY (linked_user_id) REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE transactions
    DROP CONSTRAINT transactions_created_by_fkey,
    ADD CONSTRAINT transactions_created_by_fkey
        FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL;

-- Apaga um espaço inteiro. As chaves entre lançamentos, ciclos e pessoas não têm CASCADE, então a
-- ordem importa: primeiro quem aponta, depois quem é apontado. Com ciclo fechado, precisa da chave
-- app.purge. Tabela nova com workspace_id entra aqui (test/jobs/cleanup.test.ts).
CREATE FUNCTION purge_workspace(p_workspace uuid) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM transactions            WHERE workspace_id = p_workspace;   -- e transaction_shares
    DELETE FROM settlements             WHERE workspace_id = p_workspace;
    DELETE FROM balance_carryovers      WHERE workspace_id = p_workspace;
    DELETE FROM person_cycle_agreements WHERE workspace_id = p_workspace;
    DELETE FROM budgets                 WHERE workspace_id = p_workspace;
    DELETE FROM goal_movements          WHERE workspace_id = p_workspace;
    DELETE FROM goals                   WHERE workspace_id = p_workspace;   -- e goal_cycle_plans
    DELETE FROM account_statements      WHERE workspace_id = p_workspace;
    DELETE FROM installment_plans       WHERE workspace_id = p_workspace;
    DELETE FROM recurring_templates     WHERE workspace_id = p_workspace;
    DELETE FROM split_rules             WHERE workspace_id = p_workspace;   -- e split_rule_participants
    DELETE FROM cycles                  WHERE workspace_id = p_workspace;
    DELETE FROM categories              WHERE workspace_id = p_workspace;
    DELETE FROM accounts                WHERE workspace_id = p_workspace;
    DELETE FROM people                  WHERE workspace_id = p_workspace;
    DELETE FROM workspaces              WHERE id = p_workspace;             -- e workspace_members
END $$;
REVOKE ALL ON FUNCTION purge_workspace(uuid) FROM PUBLIC, app_user;

-- Down Migration

DROP FUNCTION purge_workspace(uuid);

ALTER TABLE transactions
    DROP CONSTRAINT transactions_created_by_fkey,
    ADD CONSTRAINT transactions_created_by_fkey FOREIGN KEY (created_by) REFERENCES users(id);
ALTER TABLE people
    DROP CONSTRAINT people_linked_user_id_fkey,
    ADD CONSTRAINT people_linked_user_id_fkey FOREIGN KEY (linked_user_id) REFERENCES users(id);
UPDATE workspaces w
   SET created_by = (SELECT m.user_id FROM workspace_members m WHERE m.workspace_id = w.id
                      ORDER BY m.role = 'owner' DESC, m.created_at LIMIT 1)
 WHERE w.created_by IS NULL;
ALTER TABLE workspaces
    DROP CONSTRAINT workspaces_created_by_fkey,
    ADD CONSTRAINT workspaces_created_by_fkey FOREIGN KEY (created_by) REFERENCES users(id),
    ALTER COLUMN created_by SET NOT NULL;

CREATE OR REPLACE FUNCTION assert_cycle_open(p_cycle uuid) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    IF p_cycle IS NOT NULL
       AND EXISTS (SELECT 1 FROM cycles WHERE id = p_cycle AND status = 'closed') THEN
        RAISE EXCEPTION 'CYCLE_CLOSED' USING ERRCODE = 'P0001';
    END IF;
END $$;
