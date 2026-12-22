-- BE-110 · Saldo negativo de pessoa vira despesa no checklist (D-003).
-- Item novo `payable` (eu devo) e coluna `pending_cents` (quanto ainda falta pagar ou receber).

-- Up Migration

CREATE OR REPLACE VIEW cycle_checklist WITH (security_invoker = true) AS
-- 1) faturas de cartão
SELECT s.workspace_id, s.cycle_id, 'statement'::text AS item_kind, s.id AS item_id,
       a.name AS label, 'expense'::entry_type AS type, s.due_date,
       COALESCE(SUM(t.amount_cents), 0)::bigint AS amount_cents,
       s.settled_at IS NOT NULL AS is_settled,
       (CASE WHEN s.settled_at IS NULL THEN COALESCE(SUM(t.amount_cents), 0) ELSE 0 END)::bigint AS pending_cents
FROM account_statements s
JOIN accounts a ON a.id = s.account_id
LEFT JOIN transactions t
       ON t.account_id = s.account_id AND t.cycle_id = s.cycle_id
      AND t.deleted_at IS NULL AND t.type = 'expense'
GROUP BY s.id, a.name
UNION ALL
-- 2) lançamentos fora do cartão (contas, empréstimos em débito, receitas)
SELECT t.workspace_id, t.cycle_id, 'transaction', t.id, t.description, t.type,
       t.due_date, t.amount_cents, t.settled_at IS NOT NULL,
       CASE WHEN t.settled_at IS NULL THEN t.amount_cents ELSE 0 END
FROM transactions t
LEFT JOIN accounts a ON a.id = t.account_id
WHERE t.deleted_at IS NULL AND a.kind IS DISTINCT FROM 'credit_card'
UNION ALL
-- 3) pessoas: a receber (saldo positivo ou zero) ou a pagar (saldo negativo)
SELECT b.workspace_id, b.cycle_id,
       CASE WHEN b.balance_cents < 0 THEN 'payable' ELSE 'receivable' END,
       b.person_id, p.name,
       (CASE WHEN b.balance_cents < 0 THEN 'expense' ELSE 'income' END)::entry_type,
       NULL, abs(b.balance_cents), b.balance_cents = 0, abs(b.balance_cents)
FROM person_cycle_balances b
JOIN people p ON p.id = b.person_id;

-- Resumo do ciclo: soma o que ainda falta (pending_cents), não o valor do item
CREATE OR REPLACE VIEW cycle_summary WITH (security_invoker = true) AS
SELECT workspace_id, cycle_id,
       SUM(pending_cents) FILTER (WHERE type = 'income')  AS pending_income_cents,
       SUM(pending_cents) FILTER (WHERE type = 'expense') AS pending_expense_cents,
       COALESCE(SUM(pending_cents) FILTER (WHERE type = 'income'), 0)
     - COALESCE(SUM(pending_cents) FILTER (WHERE type = 'expense'), 0) AS projected_balance_cents
FROM cycle_checklist
GROUP BY workspace_id, cycle_id;

-- Down Migration

-- CREATE OR REPLACE VIEW não remove coluna: recria as duas como na migração 003.
DROP VIEW cycle_summary;
DROP VIEW cycle_checklist;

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
