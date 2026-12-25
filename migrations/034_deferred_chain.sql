-- BE-184 · O que passa do combinado segue de ciclo em ciclo (D-029).
-- A previsão andava um ciclo só: combinar R$ 1.400,00 em dois ciclos seguidos fazia o resto do primeiro
-- sumir do terceiro. Agora o que chegou previsto num ciclo também conta no que passa dele para o próximo.

-- Up Migration

-- Quanto passa de cada ciclo não fechado com combinado para o próximo:
--   passa = max(0, o que veio + saldo − o que falta do combinado).
-- Sem combinado, espera-se o saldo inteiro no próprio ciclo e nada passa; por isso a conta recomeça
-- depois dele. Dentro de uma sequência de ciclos com combinado (`run`), o máximo encadeado é a soma
-- acumulada menos o menor valor que ela já teve (ou 0), o que dispensa uma consulta recursiva.
-- `next_cycle_id`: o próximo ciclo não fechado, que recebe a previsão; nulo se não há.
CREATE VIEW person_cycle_deferred WITH (security_invoker = true) AS
SELECT s.workspace_id, s.person_id, s.cycle_id, s.next_cycle_id,
       s.total_cents - LEAST(MIN(s.total_cents) OVER (
           PARTITION BY s.workspace_id, s.person_id, s.run ORDER BY s.position), 0) AS deferred_cents
FROM (
    SELECT r.workspace_id, r.person_id, r.cycle_id, r.next_cycle_id, r.position, r.run,
           SUM(r.step_cents) OVER (
               PARTITION BY r.workspace_id, r.person_id, r.run ORDER BY r.position) AS total_cents
    FROM (
        SELECT a.workspace_id, a.person_id, a.cycle_id, o.next_cycle_id, o.position,
               -- igual para ciclos com combinado em sequência, diferente depois de um sem
               o.position - row_number() OVER (
                   PARTITION BY a.workspace_id, a.person_id ORDER BY o.position) AS run,
               COALESCE(b.balance_cents, 0)
                 - GREATEST(a.amount_cents - COALESCE(b.received_cents, 0), 0) AS step_cents
        FROM person_cycle_agreements a
        JOIN (
            SELECT workspace_id, id,
                   row_number() OVER (PARTITION BY workspace_id ORDER BY reference_month) AS position,
                   lead(id) OVER (PARTITION BY workspace_id ORDER BY reference_month) AS next_cycle_id
            FROM cycles WHERE status <> 'closed'
        ) o ON o.workspace_id = a.workspace_id AND o.id = a.cycle_id
        -- `OFFSET 0` mantém a consulta por combinado, pelos índices, em vez de somar o espaço inteiro
        LEFT JOIN LATERAL (
            SELECT b.balance_cents, b.received_cents FROM person_cycle_balances b
            WHERE b.workspace_id = a.workspace_id AND b.person_id = a.person_id
              AND b.cycle_id = a.cycle_id
            OFFSET 0
        ) b ON true
    ) r
) s;

-- Como na migração 028, com a previsão encadeada.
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
           -- o que passa do combinado, contando o que já veio previsto
           CASE WHEN a.amount_cents IS NOT NULL AND c.status <> 'closed'
                THEN GREATEST(x.balance_cents + x.forecast_in_cents
                              - GREATEST(a.amount_cents - x.received_cents, 0), 0)
                ELSE 0 END AS deferred_cents,
           x.forecast_in_cents
    FROM (
        SELECT u.workspace_id, u.person_id, u.cycle_id,
               SUM(u.owed_cents) AS owed_cents, SUM(u.i_owe_cents) AS i_owe_cents,
               SUM(u.settled_cents) AS settled_cents,
               SUM(u.carried_in_cents) AS carried_in_cents,
               SUM(u.carried_out_cents) AS carried_out_cents,
               SUM(u.balance_cents) AS balance_cents,
               SUM(u.forecast_in_cents) AS forecast_in_cents,
               SUM(u.received_cents) AS received_cents, SUM(u.paid_cents) AS paid_cents
        FROM (
            SELECT b.workspace_id, b.person_id, b.cycle_id, b.owed_cents, b.i_owe_cents,
                   b.settled_cents, b.carried_in_cents, b.carried_out_cents, b.balance_cents,
                   0::numeric AS forecast_in_cents, b.received_cents, b.paid_cents
            FROM person_cycle_balances b
            UNION ALL
            -- previsão: o que passou do combinado até o ciclo não fechado anterior
            SELECT d.workspace_id, d.person_id, d.next_cycle_id, 0, 0, 0, 0, 0, 0,
                   d.deferred_cents, 0, 0
            FROM person_cycle_deferred d
            WHERE d.next_cycle_id IS NOT NULL AND d.deferred_cents > 0
        ) u
        GROUP BY u.workspace_id, u.person_id, u.cycle_id
    ) x
    JOIN cycles c ON c.workspace_id = x.workspace_id AND c.id = x.cycle_id
    LEFT JOIN person_cycle_agreements a ON a.person_id = x.person_id AND a.cycle_id = c.id
) e;

-- Down Migration

-- View como na migração 028.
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

DROP VIEW person_cycle_deferred;
