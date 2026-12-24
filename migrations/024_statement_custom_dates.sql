-- BE-157 · Fechamento e vencimento ajustados à mão na fatura de um ciclo.
-- O banco muda a data em alguns meses (domingo, feriado). Com custom_dates, os recálculos (datas do
-- ciclo, dias do cartão) não mexem na fatura.

-- Up Migration

ALTER TABLE account_statements
    ADD COLUMN custom_dates boolean NOT NULL DEFAULT false;

-- Down Migration

-- As datas ajustadas ficam, mas voltam a seguir os recálculos.
ALTER TABLE account_statements DROP COLUMN custom_dates;
