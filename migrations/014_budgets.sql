-- BE-120 · Orçamentos por categoria.
-- Limite de gasto por categoria: um padrão para todos os ciclos e, se preciso, um diferente num
-- ciclo. O orçamento só avisa: não bloqueia lançamento nem entra no saldo projetado.

-- Up Migration

CREATE TABLE budgets (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id  uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    category_id   uuid NOT NULL,
    cycle_id      uuid,                     -- NULL = padrão de todos os ciclos
    amount_cents  bigint NOT NULL CHECK (amount_cents >= 0),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT budgets_once UNIQUE NULLS NOT DISTINCT (category_id, cycle_id),
    FOREIGN KEY (workspace_id, category_id) REFERENCES categories (workspace_id, id),
    FOREIGN KEY (workspace_id, cycle_id)    REFERENCES cycles     (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX ON budgets (workspace_id, cycle_id);

ALTER TABLE budgets ENABLE ROW LEVEL SECURITY;
CREATE POLICY read_budgets  ON budgets FOR SELECT USING (is_member(workspace_id));
CREATE POLICY write_budgets ON budgets FOR ALL
    USING (is_member(workspace_id, 'editor')) WITH CHECK (is_member(workspace_id, 'editor'));

-- O padrão (cycle_id nulo) passa pela guarda: continua editável com ciclos fechados.
CREATE TRIGGER budgets_cycle_guard
    BEFORE INSERT OR UPDATE OR DELETE ON budgets
    FOR EACH ROW EXECUTE FUNCTION guard_cycle_closed();
CREATE TRIGGER budgets_updated_at
    BEFORE UPDATE ON budgets FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Limite que vale em cada ciclo (o do ciclo vence o padrão) e a minha parte do gasto. O limite de
-- uma categoria principal soma as subcategorias; o de uma subcategoria conta só ela.
--
-- O gasto é o my_amount_cents de cycle_category_totals, mas somando só as partes dos lançamentos do
-- ciclo, e não as da tabela inteira, e uma vez por ciclo, e não uma vez por limite.
CREATE VIEW cycle_budgets WITH (security_invoker = true) AS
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

-- Down Migration

DROP VIEW cycle_budgets;
DROP TABLE budgets;
