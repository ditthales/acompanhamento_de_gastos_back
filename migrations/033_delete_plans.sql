-- BE-178 · Excluir parcelamento (D-026).
-- Exclusão suave, porque os lançamentos excluídos ainda apontam para o plano. O excluído é também
-- cancelado: tudo o que já ignora plano cancelado (geração, projeção, saldos) ignora o excluído.

-- Up Migration

ALTER TABLE installment_plans
    ADD COLUMN deleted_at timestamptz,
    ADD CONSTRAINT installment_plans_deleted_is_cancelled
        CHECK (deleted_at IS NULL OR cancelled_at IS NOT NULL);

-- Down Migration

-- Os excluídos voltam a aparecer, como cancelados.
ALTER TABLE installment_plans
    DROP CONSTRAINT installment_plans_deleted_is_cancelled,
    DROP COLUMN deleted_at;
