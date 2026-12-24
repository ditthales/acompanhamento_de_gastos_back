-- BE-158 · Vencimento ajustado à mão num lançamento gerado (recorrente ou parcela).
-- O salário e o empréstimo mudam de dia em alguns meses (dia útil). Com custom_dates, os recálculos
-- (datas do ciclo, edição do recorrente ou do parcelamento) não mexem no vencimento.

-- Up Migration

ALTER TABLE transactions
    ADD COLUMN custom_dates boolean NOT NULL DEFAULT false;

-- Down Migration

-- As datas ajustadas ficam, mas voltam a seguir os recálculos.
ALTER TABLE transactions DROP COLUMN custom_dates;
