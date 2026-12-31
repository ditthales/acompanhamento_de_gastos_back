-- BE-217 · Orçamento geral, sem categoria (D-057).
-- Conta os gastos que são só daquele ciclo e não têm outro orçamento. Um gasto nunca está no geral e
-- num orçamento de categoria ao mesmo tempo.

-- Up Migration

ALTER TABLE budgets
    ALTER COLUMN category_id DROP NOT NULL,        -- NULL = orçamento geral
    DROP CONSTRAINT budgets_once,
    -- com o espaço na chave: sem categoria, nada mais separa o geral de um espaço do de outro
    ADD CONSTRAINT budgets_once UNIQUE NULLS NOT DISTINCT (workspace_id, category_id, cycle_id);

-- Chave primária não aceita nulo, e o histórico precisa de um id para a linha sem categoria.
ALTER TABLE budget_closures
    DROP CONSTRAINT budget_closures_pkey,
    ADD COLUMN id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    ALTER COLUMN category_id DROP NOT NULL,
    ADD CONSTRAINT budget_closures_once UNIQUE NULLS NOT DISTINCT (cycle_id, category_id);
DROP TRIGGER budget_closures_audit ON budget_closures;
CREATE TRIGGER budget_closures_audit AFTER INSERT OR UPDATE OR DELETE ON budget_closures
    FOR EACH ROW EXECUTE FUNCTION audit_change('id', 'category_id', 'cycle_id');

-- O que conta no orçamento geral: a minha parte das despesas avulsas (nem recorrente, nem parcela) cuja
-- categoria, ou a principal dela, não tem limite que vale no ciclo. Limite fechado no ciclo continua
-- dono dos gastos dele. Os limites que valem são os mesmos de cycle_category_budgets.
CREATE VIEW general_budget_entries WITH (security_invoker = true) AS
SELECT x.workspace_id, x.cycle_id, x.id,
       x.amount_cents - COALESCE((SELECT SUM(sh.amount_cents) FROM transaction_shares sh
                                   WHERE sh.transaction_id = x.id), 0) AS my_amount_cents
FROM transactions x
JOIN cycles c ON c.id = x.cycle_id
LEFT JOIN categories k ON k.id = x.category_id
WHERE x.deleted_at IS NULL AND x.type = 'expense'
  AND x.recurring_template_id IS NULL AND x.installment_plan_id IS NULL
  AND NOT EXISTS (
      SELECT 1 FROM budgets b
       WHERE b.workspace_id = x.workspace_id AND b.category_id IN (x.category_id, k.parent_id)
         AND (b.cycle_id = x.cycle_id OR (b.cycle_id IS NULL AND c.status <> 'closed')));

-- A view da migração 027 segue igual, só com os limites por categoria (a junção com categories já deixa
-- o geral de fora).
ALTER VIEW cycle_budgets RENAME TO cycle_category_budgets;

CREATE VIEW cycle_budgets WITH (security_invoker = true) AS
SELECT workspace_id, cycle_id, category_id, limit_cents, is_override, spent_cents, reserved_cents,
       is_closed
FROM cycle_category_budgets
UNION ALL
SELECT c.workspace_id, c.id, NULL, l.amount_cents, l.cycle_id IS NOT NULL, s.spent_cents,
       CASE WHEN c.status = 'closed' OR x.id IS NOT NULL THEN 0
            ELSE GREATEST(l.amount_cents - s.spent_cents, 0) END,
       x.id IS NOT NULL
FROM cycles c
CROSS JOIN LATERAL (
    SELECT b.cycle_id, b.amount_cents
    FROM budgets b
    WHERE b.workspace_id = c.workspace_id AND b.category_id IS NULL
      AND (b.cycle_id = c.id OR (b.cycle_id IS NULL AND c.status <> 'closed'))
    ORDER BY b.cycle_id NULLS LAST
    LIMIT 1
) l
CROSS JOIN LATERAL (
    SELECT COALESCE(SUM(e.my_amount_cents), 0)::bigint AS spent_cents
    FROM general_budget_entries e
    WHERE e.workspace_id = c.workspace_id AND e.cycle_id = c.id
) s
LEFT JOIN budget_closures x ON x.cycle_id = c.id AND x.category_id IS NULL;

-- Como na migração 028, com o item 6 também sem categoria.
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
-- 6) orçamento aberto: o que ainda falta gastar do limite. O gasto já está nos itens acima. O geral
-- não tem categoria, e o item dele leva o id do ciclo
SELECT b.workspace_id, b.cycle_id, 'budget', COALESCE(b.category_id, b.cycle_id),
       COALESCE(k.name, 'Gastos gerais'), 'expense'::entry_type,
       NULL, b.reserved_cents, false, b.reserved_cents
FROM cycle_budgets b
LEFT JOIN categories k ON k.id = b.category_id
WHERE b.reserved_cents > 0;

-- Down Migration

-- Os orçamentos gerais se perdem, inclusive os guardados em ciclos fechados.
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
FROM cycle_category_budgets b
JOIN categories k ON k.id = b.category_id
WHERE b.reserved_cents > 0;

DROP VIEW cycle_budgets;
DROP VIEW general_budget_entries;
ALTER VIEW cycle_category_budgets RENAME TO cycle_budgets;

ALTER TABLE budgets DISABLE TRIGGER budgets_cycle_guard;
ALTER TABLE budget_closures DISABLE TRIGGER budget_closures_cycle_guard;
DELETE FROM budgets WHERE category_id IS NULL;
DELETE FROM budget_closures WHERE category_id IS NULL;
ALTER TABLE budgets ENABLE TRIGGER budgets_cycle_guard;
ALTER TABLE budget_closures ENABLE TRIGGER budget_closures_cycle_guard;

DROP TRIGGER budget_closures_audit ON budget_closures;
CREATE TRIGGER budget_closures_audit AFTER INSERT OR UPDATE OR DELETE ON budget_closures
    FOR EACH ROW EXECUTE FUNCTION audit_change('category_id', 'category_id', 'cycle_id');
ALTER TABLE budget_closures
    DROP CONSTRAINT budget_closures_once,
    DROP COLUMN id,
    ADD PRIMARY KEY (cycle_id, category_id);
ALTER TABLE budgets
    DROP CONSTRAINT budgets_once,
    ALTER COLUMN category_id SET NOT NULL,
    ADD CONSTRAINT budgets_once UNIQUE NULLS NOT DISTINCT (category_id, cycle_id);
