-- BE-002 · Views e funções calculadas (modelagem, seção 11.2).

-- Up Migration

-- Proporção de cada pessoa numa regra de divisão (soma = 1)
CREATE FUNCTION split_rule_ratios(p_rule uuid)
RETURNS TABLE (person_id uuid, ratio numeric)
LANGUAGE sql STABLE AS $$
    SELECT p.person_id,
           CASE r.method
               WHEN 'percent'             THEN p.percent / 100
               WHEN 'equal'               THEN 1.0 / COUNT(*) OVER ()
               WHEN 'income_proportional' THEN p.income_cents::numeric
                                               / NULLIF(SUM(p.income_cents) OVER (), 0)
           END
    FROM split_rules r
    JOIN split_rule_participants p ON p.split_rule_id = r.id
    WHERE r.id = p_rule
$$;

-- Lançamentos válidos com a parte que é minha
CREATE VIEW transactions_effective WITH (security_invoker = true) AS
SELECT t.*,
       t.amount_cents - COALESCE(s.others_cents, 0) AS my_amount_cents
FROM transactions t
LEFT JOIN (SELECT transaction_id, SUM(amount_cents) AS others_cents
           FROM transaction_shares GROUP BY transaction_id) s
       ON s.transaction_id = t.id
WHERE t.deleted_at IS NULL;

-- Totais por categoria e ciclo (gráficos)
CREATE VIEW cycle_category_totals WITH (security_invoker = true) AS
SELECT t.workspace_id, t.cycle_id, t.category_id,
       SUM(t.amount_cents)    AS amount_cents,
       SUM(t.my_amount_cents) AS my_amount_cents
FROM transactions_effective t
WHERE t.type = 'expense'
GROUP BY t.workspace_id, t.cycle_id, t.category_id;

-- Quanto cada pessoa me deve em cada ciclo (Receitas Laise, bloco Mãe)
CREATE VIEW person_cycle_balances WITH (security_invoker = true) AS
SELECT workspace_id, person_id, cycle_id,
       SUM(owed_cents)    AS owed_cents,
       SUM(settled_cents) AS settled_cents,
       SUM(owed_cents) - SUM(settled_cents) AS balance_cents
FROM (
    SELECT sh.workspace_id, sh.person_id, t.cycle_id,
           sh.amount_cents AS owed_cents, 0::bigint AS settled_cents
    FROM transaction_shares sh
    JOIN transactions t ON t.id = sh.transaction_id AND t.deleted_at IS NULL
    UNION ALL
    SELECT workspace_id, person_id, cycle_id, 0, amount_cents
    FROM settlements
) x
GROUP BY workspace_id, person_id, cycle_id;

-- Checklist do ciclo: tudo o que se paga ou recebe
CREATE VIEW cycle_checklist WITH (security_invoker = true) AS
-- 1) faturas de cartão
SELECT s.workspace_id, s.cycle_id, 'statement'::text AS item_kind, s.id AS item_id,
       a.name AS label, 'expense'::entry_type AS type, s.due_date,
       COALESCE(SUM(t.amount_cents), 0)::bigint AS amount_cents,
       s.settled_at IS NOT NULL AS is_settled
FROM account_statements s
JOIN accounts a ON a.id = s.account_id
LEFT JOIN transactions t
       ON t.account_id = s.account_id AND t.cycle_id = s.cycle_id
      AND t.deleted_at IS NULL AND t.type = 'expense'
GROUP BY s.id, a.name
UNION ALL
-- 2) lançamentos fora do cartão (contas, empréstimos em débito, receitas)
SELECT t.workspace_id, t.cycle_id, 'transaction', t.id, t.description, t.type,
       t.due_date, t.amount_cents, t.settled_at IS NOT NULL
FROM transactions t
LEFT JOIN accounts a ON a.id = t.account_id
WHERE t.deleted_at IS NULL AND a.kind IS DISTINCT FROM 'credit_card'
UNION ALL
-- 3) valores a receber de pessoas
SELECT b.workspace_id, b.cycle_id, 'receivable', b.person_id, p.name, 'income',
       NULL, b.balance_cents, b.balance_cents <= 0
FROM person_cycle_balances b
JOIN people p ON p.id = b.person_id;

-- Resumo do ciclo: o que ainda falta receber − o que ainda falta pagar
CREATE VIEW cycle_summary WITH (security_invoker = true) AS
SELECT workspace_id, cycle_id,
       SUM(amount_cents) FILTER (WHERE type = 'income'  AND NOT is_settled) AS pending_income_cents,
       SUM(amount_cents) FILTER (WHERE type = 'expense' AND NOT is_settled) AS pending_expense_cents,
       COALESCE(SUM(amount_cents) FILTER (WHERE type = 'income'  AND NOT is_settled), 0)
     - COALESCE(SUM(amount_cents) FILTER (WHERE type = 'expense' AND NOT is_settled), 0) AS projected_balance_cents
FROM cycle_checklist
GROUP BY workspace_id, cycle_id;

-- Minha proporção ("eu") numa regra de divisão.
-- Sem regra = 1 (100% meu). Regra em que "eu" não participa ("100% Mãe") = 0.
CREATE FUNCTION self_ratio(p_rule uuid)
RETURNS numeric
LANGUAGE sql STABLE AS $$
    SELECT CASE WHEN p_rule IS NULL THEN 1
                ELSE COALESCE((SELECT r.ratio FROM split_rule_ratios(p_rule) r
                               JOIN people pe ON pe.id = r.person_id AND pe.is_self), 0)
           END
$$;

-- Situação de cada parcelamento num mês de referência
CREATE FUNCTION installment_status(p_workspace uuid, p_month date)
RETURNS TABLE (plan_id uuid, description text, current_number int,
               installments_count int, remaining int, outstanding_cents bigint,
               my_ratio numeric)
LANGUAGE sql STABLE AS $$
    SELECT p.id, p.description, n.cur, p.installments_count,
           p.installments_count - n.cur,
           (p.installments_count - n.cur) * p.installment_amount_cents,
           self_ratio(p.split_rule_id)
    FROM installment_plans p
    CROSS JOIN LATERAL (
        SELECT (EXTRACT(YEAR FROM age(p_month, p.first_reference_month)) * 12
              + EXTRACT(MONTH FROM age(p_month, p.first_reference_month)))::int + 1 AS cur
    ) n
    WHERE p.workspace_id = p_workspace
      AND p.cancelled_at IS NULL
      AND n.cur BETWEEN 1 AND p.installments_count
$$;

-- Down Migration

DROP FUNCTION installment_status(uuid, date);
DROP FUNCTION self_ratio(uuid);
DROP VIEW cycle_summary;
DROP VIEW cycle_checklist;
DROP VIEW person_cycle_balances;
DROP VIEW cycle_category_totals;
DROP VIEW transactions_effective;
DROP FUNCTION split_rule_ratios(uuid);
