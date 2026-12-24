-- BE-173 · Valor de um recorrente ajustado à mão num ciclo.
-- A conta de luz se repete, mas cada mês vem com um valor. Com custom_amount, a edição do recorrente
-- não mexe no valor nem na divisão deste lançamento.

-- Up Migration

ALTER TABLE transactions
    ADD COLUMN custom_amount boolean NOT NULL DEFAULT false;

-- Down Migration

-- Os valores ajustados ficam, mas voltam a seguir a edição do recorrente.
ALTER TABLE transactions DROP COLUMN custom_amount;
