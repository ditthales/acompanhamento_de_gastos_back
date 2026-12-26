-- BE-170 · Histórico de alterações: quem mudou o quê (D-033).
--
-- Gatilhos gravam toda escrita financeira, sem depender de cada rota lembrar. Quem, por onde e em que
-- requisição vêm das chaves app.* que withUserTx liga na transação. Sem elas (um job, uma migração), a
-- origem é `system`.

-- Up Migration

CREATE TABLE audit_log (
    id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    workspace_id  uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id       uuid,                             -- sem chave: a linha fica se a conta for apagada
    source        text NOT NULL CHECK (source IN ('app', 'agent', 'system')),
    grant_id      uuid,                             -- idem, para a credencial do agente
    grant_name    text,                             -- o nome dela na hora: revogada, ela some em 30 dias
    request_id    text,
    table_name    text NOT NULL,
    row_id        uuid NOT NULL,                    -- nas tabelas sem id, o item a que a linha pertence
    action        text NOT NULL CHECK (action IN ('INSERT', 'UPDATE', 'DELETE')),
    item          jsonb NOT NULL,                   -- o que diz qual é o item, mesmo que não tenha mudado
    before        jsonb,
    after         jsonb,
    at            timestamptz NOT NULL DEFAULT now(),  -- início da transação: igual em todas as linhas dela
    CHECK ((action = 'INSERT') = (before IS NULL)),
    CHECK ((action = 'DELETE') = (after IS NULL))
);
CREATE INDEX ON audit_log (workspace_id, at DESC, id DESC);
CREATE INDEX ON audit_log (workspace_id, row_id);

-- Só o gatilho escreve. Quem lê é o owner.
REVOKE INSERT, UPDATE, DELETE ON audit_log FROM app_user;
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
CREATE POLICY read_audit_log ON audit_log FOR SELECT
    USING (workspace_id = ANY ((SELECT my_workspaces('owner'))::uuid[]));

-- Argumentos do gatilho: a coluna que vira row_id e, depois dela, as que identificam o item.
CREATE FUNCTION audit_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
    -- Já ditos por outras colunas do histórico, ou sem valor para quem lê.
    ignored CONSTANT text[] := ARRAY['workspace_id', 'created_by', 'updated_at'];
    v_old     jsonb;
    v_new     jsonb;
    v_row     jsonb;
    v_item    jsonb;
    v_name    text;
    v_grant   uuid;
BEGIN
    -- A limpeza diária e a troca dos dados da demonstração (023) apagam o que já saiu de uso. É
    -- session_user pelo mesmo motivo de assert_cycle_open: app_user não desliga o histórico.
    IF session_user = 'app_owner' AND current_setting('app.purge', true) = 'on' THEN
        RETURN NULL;
    END IF;

    IF TG_OP <> 'INSERT' THEN v_old := to_jsonb(OLD); END IF;
    IF TG_OP <> 'DELETE' THEN v_new := to_jsonb(NEW); END IF;
    v_row := COALESCE(v_new, v_old);

    SELECT jsonb_object_agg(k, v_row -> k) INTO v_item FROM unnest(TG_ARGV[1:]) AS k;
    -- As tabelas ligadas a um item só têm o id dele. O nome vai junto, para continuar legível depois.
    v_name := CASE TG_TABLE_NAME
        WHEN 'transaction_shares' THEN
            (SELECT description FROM transactions WHERE id = (v_row ->> 'transaction_id')::uuid)
        WHEN 'installment_plan_shares' THEN
            (SELECT description FROM installment_plans WHERE id = (v_row ->> 'installment_plan_id')::uuid)
        WHEN 'recurring_template_shares' THEN
            (SELECT description FROM recurring_templates WHERE id = (v_row ->> 'recurring_template_id')::uuid)
    END;
    IF v_name IS NOT NULL THEN
        v_item := v_item || jsonb_build_object('description', v_name);
    END IF;
    IF TG_TABLE_NAME IN ('goal_cycle_plans', 'goal_movements') THEN
        SELECT v_item || jsonb_build_object('name', name) INTO v_item
          FROM goals WHERE id = (v_row ->> 'goal_id')::uuid;
    END IF;

    IF TG_OP = 'UPDATE' THEN
        SELECT jsonb_object_agg(k, v_old -> k), jsonb_object_agg(k, v_new -> k)
          INTO v_old, v_new
          FROM jsonb_object_keys(v_new) AS k
         WHERE v_old -> k IS DISTINCT FROM v_new -> k AND k <> ALL (ignored);
        IF v_new IS NULL THEN RETURN NULL; END IF;
    ELSE
        v_old := jsonb_strip_nulls(v_old - ignored);
        v_new := jsonb_strip_nulls(v_new - ignored);
    END IF;

    v_grant := NULLIF(current_setting('app.grant_id', true), '')::uuid;
    INSERT INTO audit_log (workspace_id, user_id, source, grant_id, grant_name, request_id,
                           table_name, row_id, action, item, before, after)
    VALUES ((v_row ->> 'workspace_id')::uuid,
            current_app_user(),
            COALESCE(NULLIF(current_setting('app.source', true), ''), 'system'),
            v_grant,
            CASE WHEN v_grant IS NOT NULL THEN (SELECT name FROM agent_grants WHERE id = v_grant) END,
            NULLIF(current_setting('app.request_id', true), ''),
            TG_TABLE_NAME, (v_row ->> TG_ARGV[0])::uuid, TG_OP, v_item, v_old, v_new);
    RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION audit_change() FROM PUBLIC, app_user;

-- Tabela nova com workspace_id: ponha um gatilho aqui ou a exceção no teste (test/db/audit.test.ts).
CREATE TRIGGER transactions_audit AFTER INSERT OR UPDATE OR DELETE ON transactions
    FOR EACH ROW EXECUTE FUNCTION audit_change('id', 'description', 'type', 'cycle_id');
CREATE TRIGGER transaction_shares_audit AFTER INSERT OR UPDATE OR DELETE ON transaction_shares
    FOR EACH ROW EXECUTE FUNCTION audit_change('transaction_id', 'person_id');
CREATE TRIGGER account_statements_audit AFTER INSERT OR UPDATE OR DELETE ON account_statements
    FOR EACH ROW EXECUTE FUNCTION audit_change('id', 'account_id', 'cycle_id');
CREATE TRIGGER settlements_audit AFTER INSERT OR UPDATE OR DELETE ON settlements
    FOR EACH ROW EXECUTE FUNCTION audit_change('id', 'person_id', 'cycle_id');
CREATE TRIGGER balance_carryovers_audit AFTER INSERT OR UPDATE OR DELETE ON balance_carryovers
    FOR EACH ROW EXECUTE FUNCTION audit_change('id', 'person_id', 'account_id', 'from_cycle_id', 'to_cycle_id');
CREATE TRIGGER person_cycle_agreements_audit AFTER INSERT OR UPDATE OR DELETE ON person_cycle_agreements
    FOR EACH ROW EXECUTE FUNCTION audit_change('person_id', 'person_id', 'cycle_id');
CREATE TRIGGER installment_plans_audit AFTER INSERT OR UPDATE OR DELETE ON installment_plans
    FOR EACH ROW EXECUTE FUNCTION audit_change('id', 'description', 'type');
CREATE TRIGGER installment_plan_shares_audit AFTER INSERT OR UPDATE OR DELETE ON installment_plan_shares
    FOR EACH ROW EXECUTE FUNCTION audit_change('installment_plan_id', 'person_id');
CREATE TRIGGER recurring_templates_audit AFTER INSERT OR UPDATE OR DELETE ON recurring_templates
    FOR EACH ROW EXECUTE FUNCTION audit_change('id', 'description', 'type');
CREATE TRIGGER recurring_template_shares_audit AFTER INSERT OR UPDATE OR DELETE ON recurring_template_shares
    FOR EACH ROW EXECUTE FUNCTION audit_change('recurring_template_id', 'person_id');
CREATE TRIGGER cycles_audit AFTER INSERT OR UPDATE OR DELETE ON cycles
    FOR EACH ROW EXECUTE FUNCTION audit_change('id', 'label');
CREATE TRIGGER budgets_audit AFTER INSERT OR UPDATE OR DELETE ON budgets
    FOR EACH ROW EXECUTE FUNCTION audit_change('id', 'category_id', 'cycle_id');
CREATE TRIGGER budget_closures_audit AFTER INSERT OR UPDATE OR DELETE ON budget_closures
    FOR EACH ROW EXECUTE FUNCTION audit_change('category_id', 'category_id', 'cycle_id');
CREATE TRIGGER goals_audit AFTER INSERT OR UPDATE OR DELETE ON goals
    FOR EACH ROW EXECUTE FUNCTION audit_change('id', 'name');
CREATE TRIGGER goal_cycle_plans_audit AFTER INSERT OR UPDATE OR DELETE ON goal_cycle_plans
    FOR EACH ROW EXECUTE FUNCTION audit_change('goal_id', 'goal_id', 'cycle_id');
CREATE TRIGGER goal_movements_audit AFTER INSERT OR UPDATE OR DELETE ON goal_movements
    FOR EACH ROW EXECUTE FUNCTION audit_change('id', 'goal_id', 'cycle_id');

-- purge_workspace() não muda: o histórico sai em cascata com o espaço.

-- Down Migration

-- O histórico se perde.
DO $$
DECLARE t record;
BEGIN
    FOR t IN SELECT tgname, tgrelid::regclass AS rel FROM pg_trigger
              WHERE tgfoid = 'audit_change()'::regprocedure
    LOOP
        EXECUTE format('DROP TRIGGER %I ON %s', t.tgname, t.rel);
    END LOOP;
END $$;
DROP FUNCTION audit_change();
DROP TABLE audit_log;
