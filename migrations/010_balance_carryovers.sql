-- BE-112 · Transferência de saldo entre ciclos.
-- Registra "este saldo passou do ciclo X para o Y"; quem grava as linhas é BE-113 (e BE-117).

-- Up Migration

-- Saldo que passou de um ciclo para outro. Não é acerto: nenhum dinheiro entrou.
CREATE TABLE balance_carryovers (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id   uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    person_id      uuid,                    -- saldo de uma pessoa…
    account_id     uuid,                    -- …ou resto da fatura de um cartão (BE-117)
    from_cycle_id  uuid NOT NULL,
    to_cycle_id    uuid NOT NULL,
    amount_cents   bigint NOT NULL CHECK (amount_cents <> 0),   -- negativo = eu devo à pessoa
    created_at     timestamptz NOT NULL DEFAULT now(),
    CHECK (num_nonnulls(person_id, account_id) = 1),
    CHECK (from_cycle_id <> to_cycle_id),
    FOREIGN KEY (workspace_id, person_id)     REFERENCES people   (workspace_id, id),
    FOREIGN KEY (workspace_id, account_id)    REFERENCES accounts (workspace_id, id),
    FOREIGN KEY (workspace_id, from_cycle_id) REFERENCES cycles   (workspace_id, id),
    FOREIGN KEY (workspace_id, to_cycle_id)   REFERENCES cycles   (workspace_id, id)
);
CREATE UNIQUE INDEX balance_carryovers_person_once  ON balance_carryovers (from_cycle_id, person_id)  WHERE person_id  IS NOT NULL;
CREATE UNIQUE INDEX balance_carryovers_account_once ON balance_carryovers (from_cycle_id, account_id) WHERE account_id IS NOT NULL;
CREATE INDEX ON balance_carryovers (workspace_id, to_cycle_id);

ALTER TABLE balance_carryovers ENABLE ROW LEVEL SECURITY;
CREATE POLICY read_balance_carryovers  ON balance_carryovers FOR SELECT USING (is_member(workspace_id));
CREATE POLICY write_balance_carryovers ON balance_carryovers FOR ALL
    USING (is_member(workspace_id, 'editor')) WITH CHECK (is_member(workspace_id, 'editor'));

-- Só o destino precisa aceitar escrita: a origem está fechando ou já fechada.
CREATE FUNCTION guard_carryover_target() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP <> 'INSERT' THEN PERFORM assert_cycle_open(OLD.to_cycle_id); END IF;
    IF TG_OP <> 'DELETE' THEN PERFORM assert_cycle_open(NEW.to_cycle_id); END IF;
    RETURN COALESCE(NEW, OLD);
END $$;
CREATE TRIGGER balance_carryovers_cycle_guard
    BEFORE INSERT OR UPDATE OR DELETE ON balance_carryovers
    FOR EACH ROW EXECUTE FUNCTION guard_carryover_target();

CREATE OR REPLACE VIEW person_cycle_balances WITH (security_invoker = true) AS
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

-- Down Migration

-- As transferências se perdem: cada saldo volta ao ciclo de origem.
DROP VIEW cycle_summary;
DROP VIEW cycle_checklist;
DROP VIEW person_cycle_balances;
DROP TABLE balance_carryovers;
DROP FUNCTION guard_carryover_target();

-- Views como nas migrações 009 e 008.
CREATE VIEW person_cycle_balances WITH (security_invoker = true) AS
SELECT workspace_id, person_id, cycle_id,
       SUM(owed_cents)    AS owed_cents,
       SUM(settled_cents) AS settled_cents,
       SUM(owed_cents) - SUM(i_owe_cents) - SUM(settled_cents) AS balance_cents,
       SUM(i_owe_cents)   AS i_owe_cents
FROM (
    -- eu paguei: cada pessoa me deve a parte dela
    SELECT sh.workspace_id, sh.person_id, t.cycle_id,
           sh.amount_cents AS owed_cents, 0::bigint AS settled_cents, 0::numeric AS i_owe_cents
    FROM transaction_shares sh
    JOIN transactions t ON t.id = sh.transaction_id AND t.deleted_at IS NULL
    WHERE t.paid_by_person_id IS NULL
    UNION ALL
    -- a pessoa pagou: eu devo a ela a minha parte (o my_amount_cents de transactions_effective,
    -- somando só as partes destes lançamentos, e não as da tabela inteira)
    SELECT t.workspace_id, t.paid_by_person_id, t.cycle_id, 0, 0,
           t.amount_cents - COALESCE((SELECT SUM(sh.amount_cents) FROM transaction_shares sh
                                       WHERE sh.transaction_id = t.id), 0)
    FROM transactions t
    WHERE t.paid_by_person_id IS NOT NULL AND t.deleted_at IS NULL
    UNION ALL
    SELECT workspace_id, person_id, cycle_id, 0, amount_cents, 0
    FROM settlements
) x
GROUP BY workspace_id, person_id, cycle_id;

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
