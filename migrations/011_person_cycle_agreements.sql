-- BE-114 · Valor combinado com a pessoa no ciclo.
-- "Este mês ela paga R$ 1.400,00": só isso conta no saldo projetado, e o resto já aparece como
-- previsto no próximo ciclo não fechado. O saldo real (person_cycle_balances) não muda.

-- Up Migration

-- Quanto a pessoa combinou pagar num ciclo. Sem linha = sem combinado (conta o saldo inteiro).
CREATE TABLE person_cycle_agreements (
    workspace_id  uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    person_id     uuid NOT NULL,
    cycle_id      uuid NOT NULL,
    amount_cents  bigint NOT NULL CHECK (amount_cents >= 0),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (person_id, cycle_id),
    FOREIGN KEY (workspace_id, person_id) REFERENCES people (workspace_id, id),
    FOREIGN KEY (workspace_id, cycle_id)  REFERENCES cycles (workspace_id, id)
);
CREATE INDEX ON person_cycle_agreements (workspace_id, cycle_id);

ALTER TABLE person_cycle_agreements ENABLE ROW LEVEL SECURITY;
CREATE POLICY read_person_cycle_agreements  ON person_cycle_agreements FOR SELECT USING (is_member(workspace_id));
CREATE POLICY write_person_cycle_agreements ON person_cycle_agreements FOR ALL
    USING (is_member(workspace_id, 'editor')) WITH CHECK (is_member(workspace_id, 'editor'));

CREATE TRIGGER person_cycle_agreements_cycle_guard
    BEFORE INSERT OR UPDATE OR DELETE ON person_cycle_agreements
    FOR EACH ROW EXECUTE FUNCTION guard_cycle_closed();
CREATE TRIGGER person_cycle_agreements_updated_at
    BEFORE UPDATE ON person_cycle_agreements FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- O que se espera receber de cada pessoa em cada ciclo, com o combinado e a previsão.
--
-- O que passa do combinado é previsto no próximo ciclo não fechado, um ciclo por vez. Visto do
-- destino: a previsão só pode vir do ciclo não fechado imediatamente anterior. Por isso a view parte
-- de `cycles` e lê os saldos de no máximo dois ciclos, e não os do espaço inteiro.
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

CREATE OR REPLACE VIEW cycle_checklist WITH (security_invoker = true) AS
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

-- Down Migration

-- Os combinados se perdem: volta a contar o saldo inteiro em cada ciclo.
DROP VIEW cycle_summary;
DROP VIEW cycle_checklist;
DROP VIEW person_cycle_expected;
DROP TABLE person_cycle_agreements;

-- Views como nas migrações 009 e 008.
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
-- 3) pessoas: a receber (saldo positivo ou zero) ou a pagar (saldo negativo)
SELECT b.workspace_id, b.cycle_id,
       CASE WHEN b.balance_cents < 0 THEN 'payable' ELSE 'receivable' END,
       b.person_id, p.name,
       (CASE WHEN b.balance_cents < 0 THEN 'expense' ELSE 'income' END)::entry_type,
       NULL, abs(b.balance_cents), b.balance_cents = 0, abs(b.balance_cents)
FROM person_cycle_balances b
JOIN people p ON p.id = b.person_id;

CREATE VIEW cycle_summary WITH (security_invoker = true) AS
SELECT workspace_id, cycle_id,
       SUM(pending_cents) FILTER (WHERE type = 'income')  AS pending_income_cents,
       SUM(pending_cents) FILTER (WHERE type = 'expense') AS pending_expense_cents,
       COALESCE(SUM(pending_cents) FILTER (WHERE type = 'income'), 0)
     - COALESCE(SUM(pending_cents) FILTER (WHERE type = 'expense'), 0) AS projected_balance_cents
FROM cycle_checklist
GROUP BY workspace_id, cycle_id;
