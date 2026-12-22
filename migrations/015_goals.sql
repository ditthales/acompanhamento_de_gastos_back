-- BE-123 · Metas e reservas.
-- Uma reserva tem alvo, saldo inicial e aporte mensal. O planejado de cada ciclo fica gravado, então
-- mudar o aporte mensal não altera o passado. No checklist, o aporte é uma conta a pagar, porque o
-- dinheiro deixa de estar disponível, e a retirada é uma receita já recebida. Nada disso é
-- lançamento: não entra nos totais por categoria.

-- Up Migration

CREATE TABLE goals (
    id                          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id                uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name                        text NOT NULL,
    target_cents                bigint NOT NULL CHECK (target_cents > 0),
    initial_balance_cents       bigint NOT NULL DEFAULT 0 CHECK (initial_balance_cents >= 0),
    monthly_contribution_cents  bigint NOT NULL DEFAULT 0 CHECK (monthly_contribution_cents >= 0),
    target_date                 date,
    color                       text,
    notes                       text,
    created_at                  timestamptz NOT NULL DEFAULT now(),
    archived_at                 timestamptz,
    UNIQUE (workspace_id, id)
);
CREATE UNIQUE INDEX goals_name_per_ws ON goals (workspace_id, lower(name)) WHERE archived_at IS NULL;

-- Aporte planejado de cada reserva em cada ciclo.
CREATE TABLE goal_cycle_plans (
    workspace_id   uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    goal_id        uuid NOT NULL,
    cycle_id       uuid NOT NULL,
    planned_cents  bigint NOT NULL CHECK (planned_cents >= 0),
    PRIMARY KEY (goal_id, cycle_id),
    FOREIGN KEY (workspace_id, goal_id)  REFERENCES goals  (workspace_id, id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, cycle_id) REFERENCES cycles (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX ON goal_cycle_plans (workspace_id, cycle_id);

CREATE TABLE goal_movements (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id  uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    goal_id       uuid NOT NULL,
    cycle_id      uuid NOT NULL,
    amount_cents  bigint NOT NULL CHECK (amount_cents <> 0),   -- aporte (+) ou retirada (−)
    occurred_on   date NOT NULL,
    notes         text,
    created_at    timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (workspace_id, goal_id)  REFERENCES goals  (workspace_id, id),
    FOREIGN KEY (workspace_id, cycle_id) REFERENCES cycles (workspace_id, id)
);
CREATE INDEX ON goal_movements (workspace_id, goal_id, occurred_on);
CREATE INDEX ON goal_movements (workspace_id, cycle_id);

DO $$
DECLARE t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['goals','goal_cycle_plans','goal_movements'] LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('CREATE POLICY read_%1$s  ON %1$I FOR SELECT USING (is_member(workspace_id))', t);
        EXECUTE format('CREATE POLICY write_%1$s ON %1$I FOR ALL
                          USING (is_member(workspace_id, ''editor''))
                          WITH CHECK (is_member(workspace_id, ''editor''))', t);
    END LOOP;
END $$;

CREATE TRIGGER goal_cycle_plans_cycle_guard
    BEFORE INSERT OR UPDATE OR DELETE ON goal_cycle_plans
    FOR EACH ROW EXECUTE FUNCTION guard_cycle_closed();
CREATE TRIGGER goal_movements_cycle_guard
    BEFORE INSERT OR UPDATE OR DELETE ON goal_movements
    FOR EACH ROW EXECUTE FUNCTION guard_cycle_closed();

-- Saldo de cada reserva, quanto falta e em quantos meses chega com o aporte mensal.
CREATE VIEW goal_status WITH (security_invoker = true) AS
SELECT x.*, GREATEST(x.target_cents - x.balance_cents, 0) AS remaining_cents,
       CASE WHEN x.balance_cents >= x.target_cents THEN 0
            WHEN x.monthly_contribution_cents = 0 THEN NULL
            ELSE ceil((x.target_cents - x.balance_cents)::numeric / x.monthly_contribution_cents)
       END::bigint AS months_left
FROM (
    SELECT g.*, (g.initial_balance_cents
                 + COALESCE((SELECT SUM(m.amount_cents) FROM goal_movements m
                              WHERE m.workspace_id = g.workspace_id AND m.goal_id = g.id), 0)
                )::bigint AS balance_cents
    FROM goals g
) x;

-- Planejado, aportado e retirado de cada reserva em cada ciclo.
CREATE VIEW goal_cycle_totals WITH (security_invoker = true) AS
SELECT x.workspace_id, x.goal_id, x.cycle_id, g.name,
       SUM(x.planned)::bigint   AS planned_cents,
       SUM(x.deposited)::bigint AS deposited_cents,
       SUM(x.withdrawn)::bigint AS withdrawn_cents
FROM (
    SELECT workspace_id, goal_id, cycle_id,
           planned_cents AS planned, 0::bigint AS deposited, 0::bigint AS withdrawn
    FROM goal_cycle_plans
    UNION ALL
    SELECT workspace_id, goal_id, cycle_id, 0, GREATEST(amount_cents, 0), GREATEST(-amount_cents, 0)
    FROM goal_movements
) x
JOIN goals g ON g.id = x.goal_id
GROUP BY x.workspace_id, x.goal_id, x.cycle_id, g.name;

-- Blocos 1 a 3 iguais aos da migração 013; entram os blocos 4 e 5.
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

-- Down Migration

-- As reservas e os movimentos se perdem. O checklist volta ao da migração 013.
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

DROP VIEW goal_cycle_totals;
DROP VIEW goal_status;
DROP TABLE goal_movements;
DROP TABLE goal_cycle_plans;
DROP TABLE goals;
