-- BE-198 · O combinado na visão da pessoa ligada (D-047, que muda a D-038).
--
-- `my_debt_cycle_balances` substitui `my_debt_cycles`: parte de `person_cycle_expected`, a view do extrato
-- do dono, e traz o combinado e o que passa por causa dele. O nome é novo, e a antiga fica: a API anterior
-- lê todas as colunas dela, e uma coluna a mais daria erro entre a migração e a troca do servidor.

-- Up Migration

-- Os ciclos em que houve algo com ela, ou para onde passou algo do combinado, do mais recente ao mais antigo.
CREATE FUNCTION my_debt_cycle_balances(p_person uuid)
RETURNS TABLE (cycle_id uuid, label text, reference_month date, status text, owed_cents bigint,
               owed_to_me_cents bigint, paid_cents bigint, received_cents bigint,
               carried_in_cents bigint, carried_out_cents bigint, balance_cents bigint,
               agreed_cents bigint, forecast_in_cents bigint, deferred_cents bigint,
               pending_cents bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
    SELECT c.id, c.label, c.reference_month, c.status::text, b.owed_cents::bigint,
           b.i_owe_cents::bigint, b.received_cents::bigint, b.paid_cents::bigint,
           b.carried_in_cents::bigint, b.carried_out_cents::bigint, b.balance_cents::bigint,
           b.agreed_cents::bigint, b.forecast_in_cents::bigint, b.deferred_cents::bigint,
           b.pending_cents::bigint
      FROM people p
      JOIN workspaces w ON w.id = p.workspace_id AND w.archived_at IS NULL
      CROSS JOIN LATERAL (
          SELECT x.* FROM person_cycle_expected x
           WHERE x.workspace_id = p.workspace_id AND x.person_id = p.id
          OFFSET 0
      ) b
      JOIN cycles c ON c.id = b.cycle_id
     WHERE p.id = p_person AND p.linked_user_id = current_app_user()
     ORDER BY c.reference_month DESC
$$;

-- Com `current_pending_cents`. A API anterior escolhe os campos, então aqui a coluna a mais não atrapalha.
DROP FUNCTION my_debts();
CREATE FUNCTION my_debts()
RETURNS TABLE (person_id uuid, owner_name text, workspace_name text, total_balance_cents bigint,
               current_cycle_id uuid, current_cycle_label text, current_balance_cents bigint,
               current_pending_cents bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
    SELECT p.id, me.name, w.name, COALESCE(b.total, 0)::bigint, c.id, c.label,
           CASE WHEN c.id IS NOT NULL THEN COALESCE(b.current, 0)::bigint END,
           CASE WHEN c.id IS NOT NULL THEN COALESCE(b.pending, 0)::bigint END
      FROM people p
      JOIN workspaces w ON w.id = p.workspace_id AND w.archived_at IS NULL
      JOIN people me ON me.workspace_id = p.workspace_id AND me.is_self
      LEFT JOIN cycles c ON c.workspace_id = p.workspace_id AND c.status = 'open'
      CROSS JOIN LATERAL (
          SELECT SUM(x.balance_cents) AS total,
                 SUM(x.balance_cents) FILTER (WHERE x.cycle_id = c.id) AS current,
                 SUM(x.pending_cents) FILTER (WHERE x.cycle_id = c.id) AS pending
            FROM person_cycle_expected x
           WHERE x.workspace_id = p.workspace_id AND x.person_id = p.id
      ) b
     WHERE p.linked_user_id = current_app_user()
     ORDER BY lower(me.name), lower(w.name), p.id
$$;

REVOKE ALL ON FUNCTION my_debts(), my_debt_cycle_balances(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION my_debts(), my_debt_cycle_balances(uuid) TO app_user;

-- Down Migration

DROP FUNCTION my_debt_cycle_balances(uuid);
DROP FUNCTION my_debts();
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
REVOKE ALL ON FUNCTION my_debts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION my_debts() TO app_user;
