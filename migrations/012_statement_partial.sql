-- BE-116 · Fatura paga em parte ou com compra depois do pagamento.
-- O que falta pagar de uma fatura é sempre a fatura menos o que já foi pago, e não mais "tudo ou
-- nada" conforme settled_at.

-- Up Migration

-- Valor, o que falta e situação de cada fatura. É a única conta de fatura: o checklist, as rotas e
-- o "pago" dos lançamentos do cartão leem daqui.
CREATE VIEW statement_totals WITH (security_invoker = true) AS
SELECT x.*,
       -- sem pagamento, o valor inteiro (negativo se só houver estornos); com pagamento, o resto
       (CASE WHEN x.settled_at IS NULL THEN x.amount_cents
             ELSE GREATEST(x.amount_cents - COALESCE(x.settled_amount_cents, x.amount_cents), 0)
        END)::bigint AS pending_cents,
       CASE WHEN x.settled_at IS NULL THEN 'open'
            WHEN x.amount_cents <= COALESCE(x.settled_amount_cents, x.amount_cents) THEN 'paid'
            ELSE 'partial' END AS status
FROM (
    SELECT s.id, s.workspace_id, s.cycle_id, s.account_id, a.name AS label,
           s.closing_date, s.due_date, s.settled_at, s.settled_amount_cents,
           COALESCE((SELECT SUM(t.amount_cents) FROM transactions t
                      WHERE t.account_id = s.account_id AND t.cycle_id = s.cycle_id
                        AND t.deleted_at IS NULL AND t.type = 'expense'), 0)::bigint AS amount_cents
    FROM account_statements s
    JOIN accounts a ON a.id = s.account_id
) x;

CREATE OR REPLACE VIEW cycle_checklist WITH (security_invoker = true) AS
-- 1) faturas de cartão
SELECT s.workspace_id, s.cycle_id, 'statement'::text AS item_kind, s.id AS item_id,
       s.label, 'expense'::entry_type AS type, s.due_date,
       s.amount_cents, s.status = 'paid' AS is_settled, s.pending_cents
FROM statement_totals s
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
-- 3) pessoas: a receber (positivo ou zero) ou a pagar (negativo), com o combinado e o previsto
SELECT e.workspace_id, e.cycle_id,
       CASE WHEN e.expected_cents < 0 THEN 'payable' ELSE 'receivable' END,
       e.person_id, p.name,
       (CASE WHEN e.expected_cents < 0 THEN 'expense' ELSE 'income' END)::entry_type,
       NULL, abs(e.expected_cents), e.pending_cents = 0, abs(e.pending_cents)
FROM person_cycle_expected e
JOIN people p ON p.id = e.person_id;

-- Down Migration

DROP VIEW cycle_summary;
DROP VIEW cycle_checklist;
DROP VIEW statement_totals;

-- Views como nas migrações 011 e 008.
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
-- 2) lançamentos fora do cartão (o que outra pessoa pagou não é conta minha)
SELECT t.workspace_id, t.cycle_id, 'transaction', t.id, t.description, t.type,
       t.due_date, t.amount_cents, t.settled_at IS NOT NULL,
       CASE WHEN t.settled_at IS NULL THEN t.amount_cents ELSE 0 END
FROM transactions t
LEFT JOIN accounts a ON a.id = t.account_id
WHERE t.deleted_at IS NULL AND a.kind IS DISTINCT FROM 'credit_card'
  AND t.paid_by_person_id IS NULL
UNION ALL
-- 3) pessoas: a receber (positivo ou zero) ou a pagar (negativo), com o combinado e o previsto
SELECT e.workspace_id, e.cycle_id,
       CASE WHEN e.expected_cents < 0 THEN 'payable' ELSE 'receivable' END,
       e.person_id, p.name,
       (CASE WHEN e.expected_cents < 0 THEN 'expense' ELSE 'income' END)::entry_type,
       NULL, abs(e.expected_cents), e.pending_cents = 0, abs(e.pending_cents)
FROM person_cycle_expected e
JOIN people p ON p.id = e.person_id;

CREATE VIEW cycle_summary WITH (security_invoker = true) AS
SELECT workspace_id, cycle_id,
       SUM(pending_cents) FILTER (WHERE type = 'income')  AS pending_income_cents,
       SUM(pending_cents) FILTER (WHERE type = 'expense') AS pending_expense_cents,
       COALESCE(SUM(pending_cents) FILTER (WHERE type = 'income'), 0)
     - COALESCE(SUM(pending_cents) FILTER (WHERE type = 'expense'), 0) AS projected_balance_cents
FROM cycle_checklist
GROUP BY workspace_id, cycle_id;
