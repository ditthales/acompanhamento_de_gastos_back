-- BE-130 · Parcelas somam exatamente o total da compra.
-- A primeira parcela pode ter um valor diferente: a diferença de centavos da divisão, ou o que a
-- loja cobrou. Os planos que já existem ficam como estão (NULL).

-- Up Migration

ALTER TABLE installment_plans
    ADD COLUMN first_installment_amount_cents bigint
        CHECK (first_installment_amount_cents > 0);  -- NULL = igual às outras

-- Down Migration

-- O valor da primeira se perde: ela volta a ser igual às outras.
ALTER TABLE installment_plans DROP COLUMN first_installment_amount_cents;
