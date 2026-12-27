-- BE-183 · O que eu devo: a visão da pessoa ligada a um cadastro de outro espaço.
--
-- Ela não é membro, e o RLS esconde tudo. Estas funções passam por cima dele e devolvem só o permitido,
-- sempre filtrado por linked_user_id. Não há política em `transactions` para isso: ela liberaria a linha
-- inteira, com o valor total e as notas. O sinal é o dela: positivo, ela deve.

-- Up Migration

CREATE INDEX people_linked_user ON people (linked_user_id) WHERE linked_user_id IS NOT NULL;

-- Os cadastros ligados ao usuário da transação, em espaços ativos.
CREATE FUNCTION my_debts()
RETURNS TABLE (person_id uuid, owner_name text, workspace_name text, total_balance_cents bigint,
               current_cycle_id uuid, current_cycle_label text, current_balance_cents bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
    SELECT p.id, me.name, w.name, COALESCE(b.total, 0)::bigint, c.id, c.label,
           CASE WHEN c.id IS NOT NULL THEN COALESCE(b.current, 0)::bigint END
      FROM people p
      JOIN workspaces w ON w.id = p.workspace_id AND w.archived_at IS NULL
      JOIN people me ON me.workspace_id = p.workspace_id AND me.is_self
      LEFT JOIN cycles c ON c.workspace_id = p.workspace_id AND c.status = 'open'
      CROSS JOIN LATERAL (
          SELECT SUM(x.balance_cents) AS total,
                 SUM(x.balance_cents) FILTER (WHERE x.cycle_id = c.id) AS current
            FROM person_cycle_balances x
           WHERE x.workspace_id = p.workspace_id AND x.person_id = p.id
      ) b
     WHERE p.linked_user_id = current_app_user()
     ORDER BY lower(me.name), lower(w.name), p.id
$$;

-- Os ciclos em que houve algo com ela, do mais recente ao mais antigo.
CREATE FUNCTION my_debt_cycles(p_person uuid)
RETURNS TABLE (cycle_id uuid, label text, reference_month date, status text, owed_cents bigint,
               owed_to_me_cents bigint, paid_cents bigint, received_cents bigint,
               carried_in_cents bigint, carried_out_cents bigint, balance_cents bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
    SELECT c.id, c.label, c.reference_month, c.status::text, b.owed_cents::bigint,
           b.i_owe_cents::bigint, b.received_cents::bigint, b.paid_cents::bigint,
           b.carried_in_cents::bigint, b.carried_out_cents::bigint, b.balance_cents::bigint
      FROM people p
      JOIN workspaces w ON w.id = p.workspace_id AND w.archived_at IS NULL
      CROSS JOIN LATERAL (
          SELECT x.* FROM person_cycle_balances x
           WHERE x.workspace_id = p.workspace_id AND x.person_id = p.id
          OFFSET 0
      ) b
      JOIN cycles c ON c.id = b.cycle_id
     WHERE p.id = p_person AND p.linked_user_id = current_app_user()
     ORDER BY c.reference_month DESC
$$;

-- O que compõe o saldo dela num ciclo. `amount_cents` já é a parte dela, com o sinal do efeito no saldo.
-- Do que outra pessoa pagou ou dividiu, nem o valor total sai daqui.
CREATE FUNCTION my_debt_items(p_person uuid, p_cycle uuid)
RETURNS TABLE (kind text, occurred_on date, description text, amount_cents bigint, is_paid boolean,
               installment_number int, installments_count int)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
    WITH me AS (
        SELECT p.id, p.workspace_id
          FROM people p JOIN workspaces w ON w.id = p.workspace_id AND w.archived_at IS NULL
         WHERE p.id = p_person AND p.linked_user_id = current_app_user()
    ), items AS (
        -- a parte dela no que o dono pagou
        SELECT 'share' AS kind, t.occurred_on, t.description, sh.amount_cents AS amount_cents,
               false AS is_paid, t.id AS transaction_id, t.created_at, 2 AS position
          FROM me JOIN transaction_shares sh ON sh.workspace_id = me.workspace_id AND sh.person_id = me.id
          JOIN transactions t ON t.id = sh.transaction_id AND t.deleted_at IS NULL
                             AND t.paid_by_person_id IS NULL AND t.cycle_id = p_cycle
        UNION ALL
        -- o que ela pagou: a parte do dono, a favor dela
        SELECT 'paid_by_me', t.occurred_on, t.description,
               COALESCE((SELECT SUM(sh.amount_cents) FROM transaction_shares sh
                          WHERE sh.transaction_id = t.id), 0) - t.amount_cents,
               false, t.id, t.created_at, 2
          FROM me JOIN transactions t ON t.workspace_id = me.workspace_id AND t.paid_by_person_id = me.id
                                     AND t.cycle_id = p_cycle AND t.deleted_at IS NULL
        UNION ALL
        -- o que ela paga ao dono (`charge`) e o que o dono paga a ela (`credit`)
        SELECT CASE WHEN e.type = 'income' THEN 'charge' ELSE 'credit' END, e.occurred_on, e.description,
               e.flow_cents, e.settled_at IS NOT NULL, e.id, e.created_at, 2
          FROM me JOIN person_entries e ON e.workspace_id = me.workspace_id AND e.person_id = me.id
                                       AND e.cycle_id = p_cycle
        UNION ALL
        SELECT 'payment', s.settled_on, NULL, -s.amount_cents, true, NULL, s.created_at, 2
          FROM me JOIN settlements s ON s.workspace_id = me.workspace_id AND s.person_id = me.id
                                    AND s.cycle_id = p_cycle
        UNION ALL
        SELECT 'carried_in', NULL, c.label, k.amount_cents, false, NULL, c.start_date, 1
          FROM me JOIN balance_carryovers k ON k.workspace_id = me.workspace_id AND k.person_id = me.id
                                           AND k.to_cycle_id = p_cycle
          JOIN cycles c ON c.id = k.from_cycle_id
        UNION ALL
        SELECT 'carried_out', NULL, c.label, -k.amount_cents, false, NULL, c.start_date, 3
          FROM me JOIN balance_carryovers k ON k.workspace_id = me.workspace_id AND k.person_id = me.id
                                           AND k.from_cycle_id = p_cycle
          JOIN cycles c ON c.id = k.to_cycle_id
    )
    SELECT i.kind, i.occurred_on, i.description, i.amount_cents::bigint, i.is_paid,
           t.installment_number::int, pl.installments_count::int
      FROM items i
      LEFT JOIN transactions t ON t.id = i.transaction_id
      LEFT JOIN installment_plans pl ON pl.id = t.installment_plan_id
     ORDER BY i.position, i.occurred_on, i.created_at, i.description
$$;

REVOKE ALL ON FUNCTION my_debts(), my_debt_cycles(uuid), my_debt_items(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION my_debts(), my_debt_cycles(uuid), my_debt_items(uuid, uuid) TO app_user;

-- Down Migration

DROP FUNCTION my_debt_items(uuid, uuid);
DROP FUNCTION my_debt_cycles(uuid);
DROP FUNCTION my_debts();
DROP INDEX people_linked_user;
