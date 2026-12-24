-- BE-168 · Receitas e despesas com uma pessoa entram na conta dela (D-020).
-- `counterparty_person_id` era só informativo: a receita aparecia solta no checklist, ao lado do saldo
-- da pessoa. Agora ela soma no que a pessoa me deve, e a despesa fora do cartão, no que eu devo a ela.
-- `settled_at` continua sendo o "recebido/pago" do lançamento e vale como acerto.

-- Up Migration

CREATE INDEX transactions_counterparty ON transactions (workspace_id, counterparty_person_id, cycle_id)
    WHERE deleted_at IS NULL AND counterparty_person_id IS NOT NULL;

-- Lançamentos que são direto com uma pessoa. No cartão, quem recebe é a fatura; pago por outra pessoa,
-- quem conta é quem pagou; e "eu" não devo a mim.
CREATE VIEW person_entries WITH (security_invoker = true) AS
SELECT t.id, t.workspace_id, t.cycle_id, t.counterparty_person_id AS person_id, t.type,
       t.description, t.amount_cents, t.occurred_on, t.due_date, t.settled_at, t.created_at,
       -- positivo: entra para mim; negativo: sai
       CASE WHEN t.type = 'income' THEN t.amount_cents ELSE -t.amount_cents END AS flow_cents
FROM transactions t
JOIN people p ON p.id = t.counterparty_person_id AND NOT p.is_self
LEFT JOIN accounts a ON a.id = t.account_id
WHERE t.deleted_at IS NULL AND t.paid_by_person_id IS NULL
  AND a.kind IS DISTINCT FROM 'credit_card';

-- Como na migração 010, mais as receitas e despesas com a pessoa e o que já entrou e saiu.
CREATE OR REPLACE VIEW person_cycle_balances WITH (security_invoker = true) AS
SELECT workspace_id, person_id, cycle_id,
       SUM(owed_cents)    AS owed_cents,
       SUM(settled_cents) AS settled_cents,
       SUM(owed_cents) - SUM(i_owe_cents) - SUM(settled_cents)
         + SUM(carried_in_cents) - SUM(carried_out_cents) AS balance_cents,
       SUM(i_owe_cents)       AS i_owe_cents,
       SUM(carried_in_cents)  AS carried_in_cents,
       SUM(carried_out_cents) AS carried_out_cents,
       SUM(received_cents)    AS received_cents,
       SUM(paid_cents)        AS paid_cents
FROM (
    -- eu paguei: cada pessoa me deve a parte dela
    SELECT sh.workspace_id, sh.person_id, t.cycle_id,
           sh.amount_cents AS owed_cents, 0::bigint AS settled_cents, 0::numeric AS i_owe_cents,
           0::bigint AS carried_in_cents, 0::bigint AS carried_out_cents,
           0::bigint AS received_cents, 0::bigint AS paid_cents
    FROM transaction_shares sh
    JOIN transactions t ON t.id = sh.transaction_id AND t.deleted_at IS NULL
    WHERE t.paid_by_person_id IS NULL
    UNION ALL
    -- a pessoa pagou: eu devo a ela a minha parte
    SELECT t.workspace_id, t.paid_by_person_id, t.cycle_id, 0, 0,
           t.amount_cents - COALESCE((SELECT SUM(sh.amount_cents) FROM transaction_shares sh
                                       WHERE sh.transaction_id = t.id), 0),
           0, 0, 0, 0
    FROM transactions t
    WHERE t.paid_by_person_id IS NOT NULL AND t.deleted_at IS NULL
    UNION ALL
    -- receita que a pessoa me paga e despesa que eu pago a ela; marcada como paga, já está acertada
    SELECT workspace_id, person_id, cycle_id,
           CASE WHEN type = 'income' THEN amount_cents ELSE 0 END,
           CASE WHEN settled_at IS NULL THEN 0 ELSE flow_cents END,
           CASE WHEN type = 'expense' THEN amount_cents ELSE 0 END,
           0, 0,
           CASE WHEN settled_at IS NULL THEN 0 ELSE GREATEST(flow_cents, 0) END,
           CASE WHEN settled_at IS NULL THEN 0 ELSE GREATEST(-flow_cents, 0) END
    FROM person_entries
    UNION ALL
    SELECT workspace_id, person_id, cycle_id, 0, amount_cents, 0, 0, 0,
           GREATEST(amount_cents, 0), GREATEST(-amount_cents, 0)
    FROM settlements
    UNION ALL
    -- saldo que veio de um ciclo anterior
    SELECT workspace_id, person_id, to_cycle_id, 0, 0, 0, amount_cents, 0, 0, 0
    FROM balance_carryovers WHERE person_id IS NOT NULL
    UNION ALL
    -- saldo que passou para um ciclo seguinte
    SELECT workspace_id, person_id, from_cycle_id, 0, 0, 0, 0, amount_cents, 0, 0
    FROM balance_carryovers WHERE person_id IS NOT NULL
) x
GROUP BY workspace_id, person_id, cycle_id;

-- Como na migração 011, mais o que já entrou e saiu. O combinado é quanto ela paga, então só desconta
-- o que ela já pagou.
CREATE OR REPLACE VIEW person_cycle_expected WITH (security_invoker = true) AS
SELECT e.workspace_id, e.person_id, e.cycle_id, e.owed_cents, e.i_owe_cents, e.settled_cents,
       e.carried_in_cents, e.carried_out_cents, e.balance_cents, e.agreed_cents, e.deferred_cents,
       e.forecast_in_cents,
       e.balance_cents + e.forecast_in_cents AS expected_cents,
       CASE WHEN e.agreed_cents IS NOT NULL AND e.balance_cents + e.forecast_in_cents > 0
            THEN LEAST(e.balance_cents + e.forecast_in_cents,
                       GREATEST(e.agreed_cents - e.received_cents, 0))
            ELSE e.balance_cents + e.forecast_in_cents END AS pending_cents,
       e.received_cents, e.paid_cents
FROM (
    SELECT c.workspace_id, x.person_id, c.id AS cycle_id,
           x.owed_cents, x.i_owe_cents, x.settled_cents, x.carried_in_cents, x.carried_out_cents,
           x.balance_cents, x.received_cents, x.paid_cents,
           a.amount_cents AS agreed_cents,
           -- o que passa do combinado, só em ciclo não fechado e com saldo positivo
           CASE WHEN a.amount_cents IS NOT NULL AND c.status <> 'closed' AND x.balance_cents > 0
                THEN x.balance_cents
                   - LEAST(x.balance_cents, GREATEST(a.amount_cents - x.received_cents, 0))
                ELSE 0 END AS deferred_cents,
           x.forecast_in_cents
    FROM cycles c
    LEFT JOIN LATERAL (
        SELECT p.id FROM cycles p
        WHERE c.status <> 'closed'
          AND p.workspace_id = c.workspace_id AND p.status <> 'closed'
          AND p.reference_month < c.reference_month
        ORDER BY p.reference_month DESC LIMIT 1
    ) prev ON true
    CROSS JOIN LATERAL (
        SELECT u.person_id,
               SUM(u.owed_cents) AS owed_cents, SUM(u.i_owe_cents) AS i_owe_cents,
               SUM(u.settled_cents) AS settled_cents,
               SUM(u.carried_in_cents) AS carried_in_cents,
               SUM(u.carried_out_cents) AS carried_out_cents,
               SUM(u.balance_cents) AS balance_cents,
               SUM(u.forecast_in_cents) AS forecast_in_cents,
               SUM(u.received_cents) AS received_cents, SUM(u.paid_cents) AS paid_cents
        FROM (
            SELECT b.person_id, b.owed_cents, b.i_owe_cents, b.settled_cents,
                   b.carried_in_cents, b.carried_out_cents, b.balance_cents,
                   0::numeric AS forecast_in_cents, b.received_cents, b.paid_cents
            FROM person_cycle_balances b
            WHERE b.workspace_id = c.workspace_id AND b.cycle_id = c.id
            UNION ALL
            -- previsão: o que passou do combinado no ciclo não fechado anterior
            SELECT b.person_id, 0, 0, 0, 0, 0, 0,
                   b.balance_cents - GREATEST(pa.amount_cents - b.received_cents, 0), 0, 0
            FROM person_cycle_balances b
            JOIN person_cycle_agreements pa ON pa.person_id = b.person_id AND pa.cycle_id = b.cycle_id
            WHERE b.workspace_id = c.workspace_id AND b.cycle_id = prev.id
              AND b.balance_cents > 0
              AND b.balance_cents > GREATEST(pa.amount_cents - b.received_cents, 0)
        ) u
        GROUP BY u.person_id
    ) x
    LEFT JOIN person_cycle_agreements a ON a.person_id = x.person_id AND a.cycle_id = c.id
) e;

-- Como na migração 027, com o item 3 em duas partes.
CREATE OR REPLACE VIEW cycle_checklist WITH (security_invoker = true) AS
-- 1) faturas de cartão
SELECT s.workspace_id, s.cycle_id, 'statement'::text AS item_kind, s.id AS item_id,
       s.label, 'expense'::entry_type AS type, s.due_date,
       s.amount_cents, s.status = 'paid' AS is_settled, s.pending_cents
FROM statement_totals s
UNION ALL
-- 2) lançamentos fora do cartão (o que outra pessoa pagou não é conta minha, e o que é com uma
-- pessoa está no item dela)
SELECT t.workspace_id, t.cycle_id, 'transaction', t.id, t.description, t.type,
       t.due_date, t.amount_cents, t.settled_at IS NOT NULL,
       CASE WHEN t.settled_at IS NULL THEN t.amount_cents ELSE 0 END
FROM transactions t
LEFT JOIN accounts a ON a.id = t.account_id
WHERE t.deleted_at IS NULL AND a.kind IS DISTINCT FROM 'credit_card'
  AND t.paid_by_person_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM person_entries pe WHERE pe.id = t.id)
UNION ALL
-- 3) pessoas: o saldo a receber ou a pagar, com o combinado e o previsto, mais o que já foi acertado
-- nesse sentido. Quem teve dinheiro nos dois sentidos tem um item em cada lista
SELECT e.workspace_id, e.cycle_id, 'receivable', e.person_id, p.name, 'income'::entry_type,
       CASE WHEN e.expected_cents > 0 AND e.pending_cents <> 0 THEN (
           SELECT MIN(pe.due_date) FROM person_entries pe
            WHERE pe.workspace_id = e.workspace_id AND pe.cycle_id = e.cycle_id
              AND pe.person_id = e.person_id AND pe.type = 'income' AND pe.settled_at IS NULL) END,
       GREATEST(e.expected_cents, 0) + e.received_cents,
       e.expected_cents <= 0 OR e.pending_cents = 0,
       CASE WHEN e.expected_cents > 0 THEN e.pending_cents ELSE 0 END
FROM person_cycle_expected e
JOIN people p ON p.id = e.person_id
WHERE e.expected_cents > 0 OR e.received_cents > 0 OR (e.expected_cents = 0 AND e.paid_cents = 0)
UNION ALL
SELECT e.workspace_id, e.cycle_id, 'payable', e.person_id, p.name, 'expense'::entry_type,
       CASE WHEN e.expected_cents < 0 THEN (
           SELECT MIN(pe.due_date) FROM person_entries pe
            WHERE pe.workspace_id = e.workspace_id AND pe.cycle_id = e.cycle_id
              AND pe.person_id = e.person_id AND pe.type = 'expense' AND pe.settled_at IS NULL) END,
       GREATEST(-e.expected_cents, 0) + e.paid_cents,
       e.expected_cents >= 0,
       GREATEST(-e.expected_cents, 0)
FROM person_cycle_expected e
JOIN people p ON p.id = e.person_id
WHERE e.expected_cents < 0 OR e.paid_cents > 0
UNION ALL
-- 4) aporte do ciclo em cada reserva: falta o que ainda não foi aportado do planejado
SELECT g.workspace_id, g.cycle_id, 'goal_contribution', g.goal_id, g.name, 'expense'::entry_type,
       NULL, GREATEST(g.planned_cents, g.deposited_cents),
       g.deposited_cents >= g.planned_cents,
       GREATEST(g.planned_cents - g.deposited_cents, 0)
FROM goal_cycle_totals g
WHERE g.planned_cents > 0 OR g.deposited_cents > 0
UNION ALL
-- 5) retirada: dinheiro que voltou a ficar disponível, já recebido
SELECT g.workspace_id, g.cycle_id, 'goal_withdrawal', g.goal_id, g.name, 'income'::entry_type,
       NULL, g.withdrawn_cents, true, 0
FROM goal_cycle_totals g
WHERE g.withdrawn_cents > 0
UNION ALL
-- 6) orçamento aberto: o que ainda falta gastar do limite. O gasto já está nos itens acima
SELECT b.workspace_id, b.cycle_id, 'budget', b.category_id, k.name, 'expense'::entry_type,
       NULL, b.reserved_cents, false, b.reserved_cents
FROM cycle_budgets b
JOIN categories k ON k.id = b.category_id
WHERE b.reserved_cents > 0;

-- Down Migration

DROP VIEW cycle_summary;
DROP VIEW cycle_checklist;
DROP VIEW person_cycle_expected;
DROP VIEW person_cycle_balances;
DROP VIEW person_entries;
DROP INDEX transactions_counterparty;

-- Views como nas migrações 010, 011, 027 e 008.
CREATE VIEW person_cycle_balances WITH (security_invoker = true) AS
SELECT workspace_id, person_id, cycle_id,
       SUM(owed_cents)    AS owed_cents,
       SUM(settled_cents) AS settled_cents,
       SUM(owed_cents) - SUM(i_owe_cents) - SUM(settled_cents)
         + SUM(carried_in_cents) - SUM(carried_out_cents) AS balance_cents,
       SUM(i_owe_cents)       AS i_owe_cents,
       SUM(carried_in_cents)  AS carried_in_cents,
       SUM(carried_out_cents) AS carried_out_cents
FROM (
    -- eu paguei: cada pessoa me deve a parte dela
    SELECT sh.workspace_id, sh.person_id, t.cycle_id,
           sh.amount_cents AS owed_cents, 0::bigint AS settled_cents, 0::numeric AS i_owe_cents,
           0::bigint AS carried_in_cents, 0::bigint AS carried_out_cents
    FROM transaction_shares sh
    JOIN transactions t ON t.id = sh.transaction_id AND t.deleted_at IS NULL
    WHERE t.paid_by_person_id IS NULL
    UNION ALL
    -- a pessoa pagou: eu devo a ela a minha parte
    SELECT t.workspace_id, t.paid_by_person_id, t.cycle_id, 0, 0,
           t.amount_cents - COALESCE((SELECT SUM(sh.amount_cents) FROM transaction_shares sh
                                       WHERE sh.transaction_id = t.id), 0),
           0, 0
    FROM transactions t
    WHERE t.paid_by_person_id IS NOT NULL AND t.deleted_at IS NULL
    UNION ALL
    SELECT workspace_id, person_id, cycle_id, 0, amount_cents, 0, 0, 0
    FROM settlements
    UNION ALL
    -- saldo que veio de um ciclo anterior
    SELECT workspace_id, person_id, to_cycle_id, 0, 0, 0, amount_cents, 0
    FROM balance_carryovers WHERE person_id IS NOT NULL
    UNION ALL
    -- saldo que passou para um ciclo seguinte
    SELECT workspace_id, person_id, from_cycle_id, 0, 0, 0, 0, amount_cents
    FROM balance_carryovers WHERE person_id IS NOT NULL
) x
GROUP BY workspace_id, person_id, cycle_id;

CREATE VIEW person_cycle_expected WITH (security_invoker = true) AS
SELECT e.*,
       e.balance_cents + e.forecast_in_cents AS expected_cents,
       CASE WHEN e.agreed_cents IS NOT NULL AND e.balance_cents + e.forecast_in_cents > 0
            THEN LEAST(e.balance_cents + e.forecast_in_cents,
                       GREATEST(e.agreed_cents - e.settled_cents, 0))
            ELSE e.balance_cents + e.forecast_in_cents END AS pending_cents
FROM (
    SELECT c.workspace_id, x.person_id, c.id AS cycle_id,
           x.owed_cents, x.i_owe_cents, x.settled_cents, x.carried_in_cents, x.carried_out_cents,
           x.balance_cents,
           a.amount_cents AS agreed_cents,
           -- o que passa do combinado, só em ciclo não fechado e com saldo positivo
           CASE WHEN a.amount_cents IS NOT NULL AND c.status <> 'closed' AND x.balance_cents > 0
                THEN x.balance_cents
                   - LEAST(x.balance_cents, GREATEST(a.amount_cents - x.settled_cents, 0))
                ELSE 0 END AS deferred_cents,
           x.forecast_in_cents
    FROM cycles c
    LEFT JOIN LATERAL (
        SELECT p.id FROM cycles p
        WHERE c.status <> 'closed'
          AND p.workspace_id = c.workspace_id AND p.status <> 'closed'
          AND p.reference_month < c.reference_month
        ORDER BY p.reference_month DESC LIMIT 1
    ) prev ON true
    CROSS JOIN LATERAL (
        SELECT u.person_id,
               SUM(u.owed_cents) AS owed_cents, SUM(u.i_owe_cents) AS i_owe_cents,
               SUM(u.settled_cents) AS settled_cents,
               SUM(u.carried_in_cents) AS carried_in_cents,
               SUM(u.carried_out_cents) AS carried_out_cents,
               SUM(u.balance_cents) AS balance_cents,
               SUM(u.forecast_in_cents) AS forecast_in_cents
        FROM (
            SELECT b.person_id, b.owed_cents, b.i_owe_cents, b.settled_cents,
                   b.carried_in_cents, b.carried_out_cents, b.balance_cents,
                   0::numeric AS forecast_in_cents
            FROM person_cycle_balances b
            WHERE b.workspace_id = c.workspace_id AND b.cycle_id = c.id
            UNION ALL
            -- previsão: o que passou do combinado no ciclo não fechado anterior
            SELECT b.person_id, 0, 0, 0, 0, 0, 0,
                   b.balance_cents - GREATEST(pa.amount_cents - b.settled_cents, 0)
            FROM person_cycle_balances b
            JOIN person_cycle_agreements pa ON pa.person_id = b.person_id AND pa.cycle_id = b.cycle_id
            WHERE b.workspace_id = c.workspace_id AND b.cycle_id = prev.id
              AND b.balance_cents > 0
              AND b.balance_cents > GREATEST(pa.amount_cents - b.settled_cents, 0)
        ) u
        GROUP BY u.person_id
    ) x
    LEFT JOIN person_cycle_agreements a ON a.person_id = x.person_id AND a.cycle_id = c.id
) e;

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
JOIN people p ON p.id = e.person_id
UNION ALL
-- 4) aporte do ciclo em cada reserva: falta o que ainda não foi aportado do planejado
SELECT g.workspace_id, g.cycle_id, 'goal_contribution', g.goal_id, g.name, 'expense'::entry_type,
       NULL, GREATEST(g.planned_cents, g.deposited_cents),
       g.deposited_cents >= g.planned_cents,
       GREATEST(g.planned_cents - g.deposited_cents, 0)
FROM goal_cycle_totals g
WHERE g.planned_cents > 0 OR g.deposited_cents > 0
UNION ALL
-- 5) retirada: dinheiro que voltou a ficar disponível, já recebido
SELECT g.workspace_id, g.cycle_id, 'goal_withdrawal', g.goal_id, g.name, 'income'::entry_type,
       NULL, g.withdrawn_cents, true, 0
FROM goal_cycle_totals g
WHERE g.withdrawn_cents > 0
UNION ALL
-- 6) orçamento aberto: o que ainda falta gastar do limite. O gasto já está nos itens acima
SELECT b.workspace_id, b.cycle_id, 'budget', b.category_id, k.name, 'expense'::entry_type,
       NULL, b.reserved_cents, false, b.reserved_cents
FROM cycle_budgets b
JOIN categories k ON k.id = b.category_id
WHERE b.reserved_cents > 0;

CREATE VIEW cycle_summary WITH (security_invoker = true) AS
SELECT workspace_id, cycle_id,
       SUM(pending_cents) FILTER (WHERE type = 'income')  AS pending_income_cents,
       SUM(pending_cents) FILTER (WHERE type = 'expense') AS pending_expense_cents,
       COALESCE(SUM(pending_cents) FILTER (WHERE type = 'income'), 0)
     - COALESCE(SUM(pending_cents) FILTER (WHERE type = 'expense'), 0) AS projected_balance_cents
FROM cycle_checklist
GROUP BY workspace_id, cycle_id;
