-- BE-136 · Ciclo fechado não ganha limite criado depois.
-- A view juntava os limites padrão em qualquer ciclo. Agora o ciclo fechado só mostra os limites
-- guardados nele ao fechar (D-008); aberto ou planejado, nada muda.

-- Up Migration

CREATE OR REPLACE VIEW cycle_budgets WITH (security_invoker = true) AS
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

-- Down Migration

-- Como na migração 014.
CREATE OR REPLACE VIEW cycle_budgets WITH (security_invoker = true) AS
SELECT c.workspace_id, c.id AS cycle_id, b.category_id, b.limit_cents, b.is_override, b.spent_cents
FROM cycles c
CROSS JOIN LATERAL (
    SELECT l.category_id, l.amount_cents AS limit_cents, l.cycle_id IS NOT NULL AS is_override,
           COALESCE(SUM(s.my_amount_cents), 0)::bigint AS spent_cents
    FROM (
        SELECT DISTINCT ON (category_id) category_id, cycle_id, amount_cents
        FROM budgets
        WHERE workspace_id = c.workspace_id AND (cycle_id = c.id OR cycle_id IS NULL)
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
