-- BE-117 · O resto da fatura paga em parte passa para a fatura seguinte.
-- A transferência usa balance_carryovers (010) com account_id; quem grava é
-- src/modules/cycles/carryover.ts. Aqui, só a conta da fatura passa a considerá-la. O checklist e o
-- resumo leem desta view, então não mudam.

-- Up Migration

-- amount_cents = compras + o que veio da fatura anterior. O que passou para a seguinte deixa de
-- faltar nesta.
CREATE OR REPLACE VIEW statement_totals WITH (security_invoker = true) AS
SELECT x.id, x.workspace_id, x.cycle_id, x.account_id, x.label, x.closing_date, x.due_date,
       x.settled_at, x.settled_amount_cents, x.amount_cents,
       -- sem pagamento, o valor inteiro (negativo se só houver estornos); com pagamento, o resto
       (CASE WHEN x.settled_at IS NULL THEN x.amount_cents
             ELSE GREATEST(x.amount_cents - x.carried_out_cents
                           - COALESCE(x.settled_amount_cents, x.amount_cents), 0)
        END)::bigint AS pending_cents,
       CASE WHEN x.settled_at IS NULL THEN 'open'
            WHEN x.amount_cents - x.carried_out_cents
                 <= COALESCE(x.settled_amount_cents, x.amount_cents) THEN 'paid'
            ELSE 'partial' END AS status,
       x.carried_in_cents, x.carried_out_cents
FROM (
    SELECT s.id, s.workspace_id, s.cycle_id, s.account_id, a.name AS label,
           s.closing_date, s.due_date, s.settled_at, s.settled_amount_cents,
           (COALESCE((SELECT SUM(t.amount_cents) FROM transactions t
                       WHERE t.account_id = s.account_id AND t.cycle_id = s.cycle_id
                         AND t.deleted_at IS NULL AND t.type = 'expense'), 0)
             + k.carried_in_cents)::bigint AS amount_cents,
           k.carried_in_cents, k.carried_out_cents
    FROM account_statements s
    JOIN accounts a ON a.id = s.account_id
    CROSS JOIN LATERAL (
        SELECT COALESCE(SUM(b.amount_cents) FILTER (WHERE b.to_cycle_id = s.cycle_id), 0)::bigint
                 AS carried_in_cents,
               COALESCE(SUM(b.amount_cents) FILTER (WHERE b.from_cycle_id = s.cycle_id), 0)::bigint
                 AS carried_out_cents
        FROM balance_carryovers b
        WHERE b.account_id = s.account_id AND s.cycle_id IN (b.to_cycle_id, b.from_cycle_id)
    ) k
) x;

CREATE INDEX balance_carryovers_account ON balance_carryovers (account_id) WHERE account_id IS NOT NULL;

-- Down Migration

-- As transferências de fatura ficam gravadas, mas deixam de contar: cada resto volta à origem.
DROP INDEX balance_carryovers_account;
DROP VIEW cycle_summary;
DROP VIEW cycle_checklist;
DROP VIEW statement_totals;

-- Views como nas migrações 012 e 008.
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

CREATE VIEW cycle_checklist WITH (security_invoker = true) AS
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

CREATE VIEW cycle_summary WITH (security_invoker = true) AS
SELECT workspace_id, cycle_id,
       SUM(pending_cents) FILTER (WHERE type = 'income')  AS pending_income_cents,
       SUM(pending_cents) FILTER (WHERE type = 'expense') AS pending_expense_cents,
       COALESCE(SUM(pending_cents) FILTER (WHERE type = 'income'), 0)
     - COALESCE(SUM(pending_cents) FILTER (WHERE type = 'expense'), 0) AS projected_balance_cents
FROM cycle_checklist
GROUP BY workspace_id, cycle_id;
