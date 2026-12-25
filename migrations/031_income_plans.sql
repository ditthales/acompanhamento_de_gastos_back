-- BE-175 · Parcelamento que uma pessoa me paga (D-024).
-- Emprestei 1.000 e recebo em 10x: o plano de receita tem uma pessoa no lugar da conta, não se
-- divide, e o vencimento é o dia combinado (due_day).

-- Up Migration

ALTER TABLE installment_plans
    ADD COLUMN type entry_type NOT NULL DEFAULT 'expense',
    ADD COLUMN counterparty_person_id uuid,                                 -- quem me paga
    ADD COLUMN due_day smallint CHECK (due_day BETWEEN 1 AND 31),
    ALTER COLUMN account_id DROP NOT NULL,
    ADD FOREIGN KEY (workspace_id, counterparty_person_id) REFERENCES people (workspace_id, id),
    ADD CONSTRAINT installment_plans_type_fields CHECK (
        CASE type
            WHEN 'expense' THEN account_id IS NOT NULL AND counterparty_person_id IS NULL
                                AND due_day IS NULL
            ELSE account_id IS NULL AND counterparty_person_id IS NOT NULL
                 AND split_rule_id IS NULL
        END);

-- Down Migration

-- O modelo anterior não tem plano de receita. As parcelas já geradas ficam como receitas avulsas,
-- inclusive em ciclo fechado (por isso a guarda sai durante a mudança).
ALTER TABLE transactions DISABLE TRIGGER transactions_cycle_guard;
UPDATE transactions t
   SET installment_plan_id = NULL, installment_number = NULL
  FROM installment_plans p
 WHERE p.id = t.installment_plan_id AND p.type = 'income';
ALTER TABLE transactions ENABLE TRIGGER transactions_cycle_guard;
DELETE FROM installment_plans WHERE type = 'income';
ALTER TABLE installment_plans
    DROP CONSTRAINT installment_plans_type_fields,
    DROP COLUMN due_day,
    DROP COLUMN counterparty_person_id,
    DROP COLUMN type,
    ALTER COLUMN account_id SET NOT NULL;
