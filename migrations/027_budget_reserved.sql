-- BE-167 · O orçamento entra nas despesas do ciclo (D-019).
-- Enquanto está aberto, o orçamento pesa pelo maior valor entre o limite e o gasto; fechado no
-- ciclo, só pelo gasto. O gasto já entra pelos lançamentos e faturas, então o checklist ganha só o
-- que ainda falta gastar (reserved_cents). Ciclo fechado não reserva nada.

-- Up Migration

-- Orçamento encerrado num ciclo. O limite continua em budgets, seja o padrão ou o do ciclo.
CREATE TABLE budget_closures (
    workspace_id  uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    cycle_id      uuid NOT NULL,
    category_id   uuid NOT NULL,
    closed_at     timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (cycle_id, category_id),
    FOREIGN KEY (workspace_id, category_id) REFERENCES categories (workspace_id, id),
    FOREIGN KEY (workspace_id, cycle_id)    REFERENCES cycles     (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX ON budget_closures (workspace_id);

ALTER TABLE budget_closures ENABLE ROW LEVEL SECURITY;
CREATE POLICY read_budget_closures  ON budget_closures FOR SELECT USING (is_member(workspace_id));
CREATE POLICY write_budget_closures ON budget_closures FOR ALL
    USING (is_member(workspace_id, 'editor')) WITH CHECK (is_member(workspace_id, 'editor'));

CREATE TRIGGER budget_closures_cycle_guard
    BEFORE INSERT OR UPDATE OR DELETE ON budget_closures
    FOR EACH ROW EXECUTE FUNCTION guard_cycle_closed();

-- Como na migração 018, mais o reservado. Pai e filha com limite não reservam duas vezes: o
-- reservado das filhas sai do reservado do pai.
CREATE OR REPLACE VIEW cycle_budgets WITH (security_invoker = true) AS
SELECT c.workspace_id, c.id AS cycle_id, r.category_id, r.limit_cents, r.is_override, r.spent_cents,
       (CASE WHEN r.parent_id IS NULL
             THEN GREATEST(r.left_cents - COALESCE(r.children_left_cents, 0), 0)
             ELSE r.left_cents END)::bigint AS reserved_cents,
       r.is_closed
FROM cycles c
CROSS JOIN LATERAL (
    SELECT u.*, SUM(u.left_cents) FILTER (WHERE u.parent_id IS NOT NULL)
                OVER (PARTITION BY COALESCE(u.parent_id, u.category_id)) AS children_left_cents
    FROM (
        SELECT b.*, k.parent_id, x.category_id IS NOT NULL AS is_closed,
               CASE WHEN c.status = 'closed' OR x.category_id IS NOT NULL THEN 0
                    ELSE GREATEST(b.limit_cents - b.spent_cents, 0) END AS left_cents
        FROM (
            SELECT l.category_id, l.amount_cents AS limit_cents, l.cycle_id IS NOT NULL AS is_override,
                   COALESCE(SUM(s.my_amount_cents), 0)::bigint AS spent_cents
            FROM (
                SELECT DISTINCT ON (category_id) category_id, cycle_id, amount_cents
                FROM budgets
                WHERE workspace_id = c.workspace_id AND (cycle_id = c.id
                                                          OR (cycle_id IS NULL AND c.status <> 'closed'))
                ORDER BY category_id, cycle_id NULLS LAST
            ) l
            LEFT JOIN (
                SELECT k.id, k.parent_id, t.my_amount_cents
                FROM (
                    SELECT x.category_id,
                           SUM(x.amount_cents - COALESCE((SELECT SUM(sh.amount_cents) FROM transaction_shares sh
                                                           WHERE sh.transaction_id = x.id), 0)) AS my_amount_cents
                    FROM transactions x
                    WHERE x.workspace_id = c.workspace_id AND x.cycle_id = c.id
                      AND x.deleted_at IS NULL AND x.type = 'expense'
                    GROUP BY x.category_id
                ) t
                JOIN categories k ON k.id = t.category_id
            ) s ON l.category_id IN (s.id, s.parent_id)
            GROUP BY l.category_id, l.amount_cents, l.cycle_id
        ) b
        JOIN categories k ON k.id = b.category_id
        LEFT JOIN budget_closures x ON x.cycle_id = c.id AND x.category_id = b.category_id
    ) u
) r;

-- Como na migração 015, mais o item 6.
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

-- Como na migração 023, mais budget_closures.
CREATE OR REPLACE FUNCTION purge_workspace(p_workspace uuid) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM transactions            WHERE workspace_id = p_workspace;   -- e transaction_shares
    DELETE FROM settlements             WHERE workspace_id = p_workspace;
    DELETE FROM balance_carryovers      WHERE workspace_id = p_workspace;
    DELETE FROM person_cycle_agreements WHERE workspace_id = p_workspace;
    DELETE FROM budgets                 WHERE workspace_id = p_workspace;
    DELETE FROM budget_closures         WHERE workspace_id = p_workspace;
    DELETE FROM goal_movements          WHERE workspace_id = p_workspace;
    DELETE FROM goals                   WHERE workspace_id = p_workspace;   -- e goal_cycle_plans
    DELETE FROM account_statements      WHERE workspace_id = p_workspace;
    DELETE FROM installment_plans       WHERE workspace_id = p_workspace;
    DELETE FROM recurring_templates     WHERE workspace_id = p_workspace;
    DELETE FROM split_rules             WHERE workspace_id = p_workspace;   -- e split_rule_participants
    DELETE FROM cycles                  WHERE workspace_id = p_workspace;
    DELETE FROM categories              WHERE workspace_id = p_workspace;
    DELETE FROM accounts                WHERE workspace_id = p_workspace;
    DELETE FROM people                  WHERE workspace_id = p_workspace;
    DELETE FROM workspaces              WHERE id = p_workspace;             -- e workspace_members
END $$;

-- Down Migration

-- Os fechamentos se perdem. As views e a função voltam às das migrações 015, 018 e 023.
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
WHERE g.withdrawn_cents > 0;

DROP VIEW cycle_budgets;
CREATE VIEW cycle_budgets WITH (security_invoker = true) AS
SELECT c.workspace_id, c.id AS cycle_id, b.category_id, b.limit_cents, b.is_override, b.spent_cents
FROM cycles c
CROSS JOIN LATERAL (
    SELECT l.category_id, l.amount_cents AS limit_cents, l.cycle_id IS NOT NULL AS is_override,
           COALESCE(SUM(s.my_amount_cents), 0)::bigint AS spent_cents
    FROM (
        SELECT DISTINCT ON (category_id) category_id, cycle_id, amount_cents
        FROM budgets
        WHERE workspace_id = c.workspace_id AND (cycle_id = c.id
                                                  OR (cycle_id IS NULL AND c.status <> 'closed'))
        ORDER BY category_id, cycle_id NULLS LAST
    ) l
    LEFT JOIN (
        SELECT k.id, k.parent_id, t.my_amount_cents
        FROM (
            SELECT x.category_id,
                   SUM(x.amount_cents - COALESCE((SELECT SUM(sh.amount_cents) FROM transaction_shares sh
                                                   WHERE sh.transaction_id = x.id), 0)) AS my_amount_cents
            FROM transactions x
            WHERE x.workspace_id = c.workspace_id AND x.cycle_id = c.id
              AND x.deleted_at IS NULL AND x.type = 'expense'
            GROUP BY x.category_id
        ) t
        JOIN categories k ON k.id = t.category_id
    ) s ON l.category_id IN (s.id, s.parent_id)
    GROUP BY l.category_id, l.amount_cents, l.cycle_id
) b;

CREATE OR REPLACE FUNCTION purge_workspace(p_workspace uuid) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM transactions            WHERE workspace_id = p_workspace;   -- e transaction_shares
    DELETE FROM settlements             WHERE workspace_id = p_workspace;
    DELETE FROM balance_carryovers      WHERE workspace_id = p_workspace;
    DELETE FROM person_cycle_agreements WHERE workspace_id = p_workspace;
    DELETE FROM budgets                 WHERE workspace_id = p_workspace;
    DELETE FROM goal_movements          WHERE workspace_id = p_workspace;
    DELETE FROM goals                   WHERE workspace_id = p_workspace;   -- e goal_cycle_plans
    DELETE FROM account_statements      WHERE workspace_id = p_workspace;
    DELETE FROM installment_plans       WHERE workspace_id = p_workspace;
    DELETE FROM recurring_templates     WHERE workspace_id = p_workspace;
    DELETE FROM split_rules             WHERE workspace_id = p_workspace;   -- e split_rule_participants
    DELETE FROM cycles                  WHERE workspace_id = p_workspace;
    DELETE FROM categories              WHERE workspace_id = p_workspace;
    DELETE FROM accounts                WHERE workspace_id = p_workspace;
    DELETE FROM people                  WHERE workspace_id = p_workspace;
    DELETE FROM workspaces              WHERE id = p_workspace;             -- e workspace_members
END $$;

DROP TABLE budget_closures;
