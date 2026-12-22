-- BE-111 · Lançamento pago por outra pessoa ("quem pagou").
-- `paid_by_person_id`: NULL = eu paguei. Com ele, a minha parte vira dívida minha com quem pagou.

-- Up Migration

ALTER TABLE transactions
    ADD COLUMN paid_by_person_id uuid,     -- NULL = eu paguei
    ADD FOREIGN KEY (workspace_id, paid_by_person_id) REFERENCES people (workspace_id, id),
    ADD CONSTRAINT transactions_paid_by_other CHECK (
        paid_by_person_id IS NULL
        OR (type = 'expense' AND account_id IS NULL AND installment_plan_id IS NULL
            AND recurring_template_id IS NULL AND settled_at IS NOT NULL));

CREATE INDEX transactions_paid_by ON transactions (workspace_id, paid_by_person_id, cycle_id)
    WHERE deleted_at IS NULL AND paid_by_person_id IS NOT NULL;

-- A view foi criada com t.*, que não acompanha coluna nova: lista explícita, com a nova no fim.
CREATE OR REPLACE VIEW transactions_effective WITH (security_invoker = true) AS
SELECT t.id, t.workspace_id, t.cycle_id, t.type, t.account_id, t.category_id, t.description,
       t.amount_cents, t.occurred_on, t.due_date, t.settled_at, t.counterparty_person_id,
       t.split_rule_id, t.installment_plan_id, t.installment_number, t.recurring_template_id,
       t.notes, t.created_by, t.created_at, t.updated_at, t.deleted_at,
       t.amount_cents - COALESCE(s.others_cents, 0) AS my_amount_cents,
       t.paid_by_person_id
FROM transactions t
LEFT JOIN (SELECT transaction_id, SUM(amount_cents) AS others_cents
           FROM transaction_shares GROUP BY transaction_id) s
       ON s.transaction_id = t.id
WHERE t.deleted_at IS NULL;

CREATE OR REPLACE VIEW person_cycle_balances WITH (security_invoker = true) AS
SELECT workspace_id, person_id, cycle_id,
       SUM(owed_cents)    AS owed_cents,
       SUM(settled_cents) AS settled_cents,
       SUM(owed_cents) - SUM(i_owe_cents) - SUM(settled_cents) AS balance_cents,
       SUM(i_owe_cents)   AS i_owe_cents
FROM (
    -- eu paguei: cada pessoa me deve a parte dela
    SELECT sh.workspace_id, sh.person_id, t.cycle_id,
           sh.amount_cents AS owed_cents, 0::bigint AS settled_cents, 0::numeric AS i_owe_cents
    FROM transaction_shares sh
    JOIN transactions t ON t.id = sh.transaction_id AND t.deleted_at IS NULL
    WHERE t.paid_by_person_id IS NULL
    UNION ALL
    -- a pessoa pagou: eu devo a ela a minha parte (o my_amount_cents de transactions_effective,
    -- somando só as partes destes lançamentos, e não as da tabela inteira)
    SELECT t.workspace_id, t.paid_by_person_id, t.cycle_id, 0, 0,
           t.amount_cents - COALESCE((SELECT SUM(sh.amount_cents) FROM transaction_shares sh
                                       WHERE sh.transaction_id = t.id), 0)
    FROM transactions t
    WHERE t.paid_by_person_id IS NOT NULL AND t.deleted_at IS NULL
    UNION ALL
    SELECT workspace_id, person_id, cycle_id, 0, amount_cents, 0
    FROM settlements
) x
GROUP BY workspace_id, person_id, cycle_id;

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
-- 2) lançamentos fora do cartão (o que outra pessoa pagou não é conta minha)
SELECT t.workspace_id, t.cycle_id, 'transaction', t.id, t.description, t.type,
       t.due_date, t.amount_cents, t.settled_at IS NOT NULL,
       CASE WHEN t.settled_at IS NULL THEN t.amount_cents ELSE 0 END
FROM transactions t
LEFT JOIN accounts a ON a.id = t.account_id
WHERE t.deleted_at IS NULL AND a.kind IS DISTINCT FROM 'credit_card'
  AND t.paid_by_person_id IS NULL
UNION ALL
-- 3) pessoas: a receber (saldo positivo ou zero) ou a pagar (saldo negativo)
SELECT b.workspace_id, b.cycle_id,
       CASE WHEN b.balance_cents < 0 THEN 'payable' ELSE 'receivable' END,
       b.person_id, p.name,
       (CASE WHEN b.balance_cents < 0 THEN 'expense' ELSE 'income' END)::entry_type,
       NULL, abs(b.balance_cents), b.balance_cents = 0, abs(b.balance_cents)
FROM person_cycle_balances b
JOIN people p ON p.id = b.person_id;

-- Down Migration

-- Quem pagou se perde: o lançamento fica como despesa minha, já paga.
DROP VIEW cycle_summary;
DROP VIEW cycle_checklist;
DROP VIEW person_cycle_balances;
DROP VIEW cycle_category_totals;
DROP VIEW transactions_effective;

ALTER TABLE transactions DROP COLUMN paid_by_person_id;  -- leva junto a FK, o CHECK e o índice

-- Views como nas migrações 003 e 008.
CREATE VIEW transactions_effective WITH (security_invoker = true) AS
SELECT t.*,
       t.amount_cents - COALESCE(s.others_cents, 0) AS my_amount_cents
FROM transactions t
LEFT JOIN (SELECT transaction_id, SUM(amount_cents) AS others_cents
           FROM transaction_shares GROUP BY transaction_id) s
       ON s.transaction_id = t.id
WHERE t.deleted_at IS NULL;

CREATE VIEW cycle_category_totals WITH (security_invoker = true) AS
SELECT t.workspace_id, t.cycle_id, t.category_id,
       SUM(t.amount_cents)    AS amount_cents,
       SUM(t.my_amount_cents) AS my_amount_cents
FROM transactions_effective t
WHERE t.type = 'expense'
GROUP BY t.workspace_id, t.cycle_id, t.category_id;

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

CREATE VIEW cycle_checklist WITH (security_invoker = true) AS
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

CREATE VIEW cycle_summary WITH (security_invoker = true) AS
SELECT workspace_id, cycle_id,
       SUM(pending_cents) FILTER (WHERE type = 'income')  AS pending_income_cents,
       SUM(pending_cents) FILTER (WHERE type = 'expense') AS pending_expense_cents,
       COALESCE(SUM(pending_cents) FILTER (WHERE type = 'income'), 0)
     - COALESCE(SUM(pending_cents) FILTER (WHERE type = 'expense'), 0) AS projected_balance_cents
FROM cycle_checklist
GROUP BY workspace_id, cycle_id;
