-- BE-177 · Parcelamento que eu pago a uma pessoa (D-025).
-- A mãe pagou o iPhone à vista e eu devolvo a ela em 24x: o plano de despesa pode ter para quem vai o
-- dinheiro. Com a pessoa, a conta é opcional e o vencimento pode ser o dia combinado (due_day).

-- Up Migration

ALTER TABLE installment_plans
    DROP CONSTRAINT installment_plans_type_fields,
    ADD CONSTRAINT installment_plans_type_fields CHECK (
        CASE type
            WHEN 'expense' THEN counterparty_person_id IS NOT NULL
                                OR (account_id IS NOT NULL AND due_day IS NULL)
            ELSE account_id IS NULL AND counterparty_person_id IS NOT NULL
                 AND split_rule_id IS NULL
        END);

-- Down Migration

-- O modelo anterior não tem pessoa no plano de despesa. Sem conta, o plano sai e as parcelas já geradas
-- ficam como despesas avulsas com a pessoa, inclusive em ciclo fechado (por isso a guarda sai durante a
-- mudança). Com conta, o plano continua, sem a pessoa.
ALTER TABLE transactions DISABLE TRIGGER transactions_cycle_guard;
UPDATE transactions t
   SET installment_plan_id = NULL, installment_number = NULL
  FROM installment_plans p
 WHERE p.id = t.installment_plan_id AND p.type = 'expense' AND p.account_id IS NULL;
ALTER TABLE transactions ENABLE TRIGGER transactions_cycle_guard;
DELETE FROM installment_plans WHERE type = 'expense' AND account_id IS NULL;
UPDATE installment_plans SET counterparty_person_id = NULL, due_day = NULL WHERE type = 'expense';
ALTER TABLE installment_plans
    DROP CONSTRAINT installment_plans_type_fields,
    ADD CONSTRAINT installment_plans_type_fields CHECK (
        CASE type
            WHEN 'expense' THEN account_id IS NOT NULL AND counterparty_person_id IS NULL
                                AND due_day IS NULL
            ELSE account_id IS NULL AND counterparty_person_id IS NOT NULL
                 AND split_rule_id IS NULL
        END);
