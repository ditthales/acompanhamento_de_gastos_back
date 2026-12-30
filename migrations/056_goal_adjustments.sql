-- BE-215 · Reserva sem alvo (D-054) e ajuste do saldo (D-055).
-- O ajuste registra o que mudou dentro da reserva, como um rendimento. Não saiu da conta nem voltou para
-- ela, então não pertence a ciclo nenhum: fica fora do checklist, do resumo e do saldo no banco.

-- Up Migration

ALTER TABLE goals
    ALTER COLUMN target_cents DROP NOT NULL,
    ADD CONSTRAINT goals_date_needs_target CHECK (target_cents IS NOT NULL OR target_date IS NULL);

ALTER TABLE goal_movements
    ADD COLUMN kind text NOT NULL DEFAULT 'transfer' CHECK (kind IN ('transfer', 'adjustment')),
    ALTER COLUMN cycle_id DROP NOT NULL,
    ADD CONSTRAINT goal_movements_cycle_check CHECK ((kind = 'adjustment') = (cycle_id IS NULL));

-- Como na migração 015; sem alvo, não há quanto falta nem em quantos meses.
CREATE OR REPLACE VIEW goal_status WITH (security_invoker = true) AS
SELECT x.*,
       CASE WHEN x.target_cents IS NOT NULL
            THEN GREATEST(x.target_cents - x.balance_cents, 0) END AS remaining_cents,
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

-- Como na migração 015, sem os ajustes.
CREATE OR REPLACE VIEW goal_cycle_totals WITH (security_invoker = true) AS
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
    WHERE kind = 'transfer'
) x
JOIN goals g ON g.id = x.goal_id
GROUP BY x.workspace_id, x.goal_id, x.cycle_id, g.name;

-- Down Migration

-- Os ajustes viram parte do saldo inicial (sem ficar negativo), e quem não tem alvo ganha o saldo como alvo.
UPDATE goals g
   SET initial_balance_cents = GREATEST(g.initial_balance_cents + a.cents, 0)
  FROM (SELECT goal_id, SUM(amount_cents) AS cents FROM goal_movements
         WHERE kind = 'adjustment' GROUP BY goal_id) a
 WHERE a.goal_id = g.id;
DELETE FROM goal_movements WHERE kind = 'adjustment';
UPDATE goals g SET target_cents = GREATEST(s.balance_cents, 1)
  FROM goal_status s WHERE s.id = g.id AND g.target_cents IS NULL;

CREATE OR REPLACE VIEW goal_cycle_totals WITH (security_invoker = true) AS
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

CREATE OR REPLACE VIEW goal_status WITH (security_invoker = true) AS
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

ALTER TABLE goal_movements
    DROP CONSTRAINT goal_movements_cycle_check,
    DROP COLUMN kind,
    ALTER COLUMN cycle_id SET NOT NULL;
ALTER TABLE goals
    DROP CONSTRAINT goals_date_needs_target,
    ALTER COLUMN target_cents SET NOT NULL;
