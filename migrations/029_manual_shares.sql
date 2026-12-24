-- BE-169 · Divisão manual em parcelamentos e recorrentes (D-021).
-- Como as partes manuais de um lançamento: só as das outras pessoas, o resto é meu. No parcelamento,
-- valem por parcela. Plano ou modelo com split_rule_id não tem linha aqui.

-- Up Migration

CREATE TABLE installment_plan_shares (
    workspace_id         uuid   NOT NULL,
    installment_plan_id  uuid   NOT NULL,
    person_id            uuid   NOT NULL,
    amount_cents         bigint NOT NULL CHECK (amount_cents > 0),
    PRIMARY KEY (installment_plan_id, person_id),
    FOREIGN KEY (workspace_id, installment_plan_id)
        REFERENCES installment_plans (workspace_id, id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, person_id) REFERENCES people (workspace_id, id)
);
CREATE INDEX ON installment_plan_shares (workspace_id, person_id);

CREATE TABLE recurring_template_shares (
    workspace_id           uuid   NOT NULL,
    recurring_template_id  uuid   NOT NULL,
    person_id              uuid   NOT NULL,
    amount_cents           bigint NOT NULL CHECK (amount_cents > 0),
    PRIMARY KEY (recurring_template_id, person_id),
    FOREIGN KEY (workspace_id, recurring_template_id)
        REFERENCES recurring_templates (workspace_id, id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, person_id) REFERENCES people (workspace_id, id)
);
CREATE INDEX ON recurring_template_shares (workspace_id, person_id);

DO $$
DECLARE t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['installment_plan_shares','recurring_template_shares']
    LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('CREATE POLICY read_%1$s  ON %1$I FOR SELECT USING (is_member(workspace_id))', t);
        EXECUTE format('CREATE POLICY write_%1$s ON %1$I FOR ALL USING (is_member(workspace_id, ''editor'')) WITH CHECK (is_member(workspace_id, ''editor''))', t);
    END LOOP;
END $$;

-- A minha proporção num parcelamento: pela regra ou, sem ela, o que sobra das partes manuais.
CREATE FUNCTION plan_self_ratio(p_plan uuid)
RETURNS numeric
LANGUAGE sql STABLE AS $$
    SELECT CASE WHEN p.split_rule_id IS NOT NULL THEN self_ratio(p.split_rule_id)
                ELSE 1 - COALESCE((SELECT SUM(s.amount_cents) FROM installment_plan_shares s
                                    WHERE s.installment_plan_id = p.id), 0)
                         / p.installment_amount_cents::numeric
           END
    FROM installment_plans p
    WHERE p.id = p_plan
$$;

-- Como na migração 003, com plan_self_ratio.
CREATE OR REPLACE FUNCTION installment_status(p_workspace uuid, p_month date)
RETURNS TABLE (plan_id uuid, description text, current_number int,
               installments_count int, remaining int, outstanding_cents bigint,
               my_ratio numeric)
LANGUAGE sql STABLE AS $$
    SELECT p.id, p.description, n.cur, p.installments_count,
           p.installments_count - n.cur,
           (p.installments_count - n.cur) * p.installment_amount_cents,
           plan_self_ratio(p.id)
    FROM installment_plans p
    CROSS JOIN LATERAL (
        SELECT (EXTRACT(YEAR FROM age(p_month, p.first_reference_month)) * 12
              + EXTRACT(MONTH FROM age(p_month, p.first_reference_month)))::int + 1 AS cur
    ) n
    WHERE p.workspace_id = p_workspace
      AND p.cancelled_at IS NULL
      AND n.cur BETWEEN 1 AND p.installments_count
$$;

-- purge_workspace() não muda: as partes saem em cascata com o parcelamento e o modelo.

-- Down Migration

-- As divisões manuais se perdem; as partes já gravadas nos lançamentos ficam.
CREATE OR REPLACE FUNCTION installment_status(p_workspace uuid, p_month date)
RETURNS TABLE (plan_id uuid, description text, current_number int,
               installments_count int, remaining int, outstanding_cents bigint,
               my_ratio numeric)
LANGUAGE sql STABLE AS $$
    SELECT p.id, p.description, n.cur, p.installments_count,
           p.installments_count - n.cur,
           (p.installments_count - n.cur) * p.installment_amount_cents,
           self_ratio(p.split_rule_id)
    FROM installment_plans p
    CROSS JOIN LATERAL (
        SELECT (EXTRACT(YEAR FROM age(p_month, p.first_reference_month)) * 12
              + EXTRACT(MONTH FROM age(p_month, p.first_reference_month)))::int + 1 AS cur
    ) n
    WHERE p.workspace_id = p_workspace
      AND p.cancelled_at IS NULL
      AND n.cur BETWEEN 1 AND p.installments_count
$$;
DROP FUNCTION plan_self_ratio(uuid);
DROP TABLE recurring_template_shares;
DROP TABLE installment_plan_shares;
