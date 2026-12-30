-- BE-214 · "O que devo" diz quais itens vêm de um recorrente, para agrupar como o extrato do dono.
--
-- `my_debt_cycle_items` substitui `my_debt_items`: só `is_recurring` a mais. O nome é novo, e a antiga fica:
-- a API anterior lê todas as colunas dela, e uma coluna a mais daria erro até a troca do servidor (BE-198).

-- Up Migration

-- O que compõe o saldo dela num ciclo. `amount_cents` já é a parte dela, com o sinal do efeito no saldo.
-- Do que outra pessoa pagou ou dividiu, nem o valor total sai daqui.
CREATE FUNCTION my_debt_cycle_items(p_person uuid, p_cycle uuid)
RETURNS TABLE (kind text, occurred_on date, description text, amount_cents bigint, is_paid boolean,
               installment_number int, installments_count int, is_recurring boolean)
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
           t.installment_number::int, pl.installments_count::int,
           t.recurring_template_id IS NOT NULL
      FROM items i
      LEFT JOIN transactions t ON t.id = i.transaction_id
      LEFT JOIN installment_plans pl ON pl.id = t.installment_plan_id
     ORDER BY i.position, i.occurred_on, i.created_at, i.description
$$;

REVOKE ALL ON FUNCTION my_debt_cycle_items(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION my_debt_cycle_items(uuid, uuid) TO app_user;

-- Down Migration

DROP FUNCTION my_debt_cycle_items(uuid, uuid);
