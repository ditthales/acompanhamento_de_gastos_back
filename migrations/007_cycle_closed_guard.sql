-- BE-064 · Guarda de ciclo fechado no banco.
--
-- Ciclo `closed` é somente leitura (modelagem 6.5). A aplicação já confere com
-- assertCycleWritable (src/modules/cycles/guard.ts), que dá o erro claro e trava contra corrida;
-- este gatilho é a defesa extra: nenhuma escrita em transactions, transaction_shares,
-- account_statements ou settlements passa quando o ciclo antigo ou o novo da linha está fechado,
-- nem por um caminho que esqueça a checagem. O tradutor de erros (src/db/errors.ts) mapeia
-- P0001 + 'CYCLE_CLOSED' para 409 CYCLE_CLOSED.
--
-- As funções rodam com as permissões de quem chama (app_user): o SELECT em cycles passa pelo
-- RLS, e a linha é do mesmo workspace. A tabela cycles não tem gatilho, então fechar, reabrir e
-- editar nome e notas do ciclo continuam funcionando. Apagar um ciclo fechado em cascata falha
-- pelo gatilho de account_statements, o que é desejável.

-- Up Migration

CREATE FUNCTION assert_cycle_open(p_cycle uuid) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    IF p_cycle IS NOT NULL
       AND EXISTS (SELECT 1 FROM cycles WHERE id = p_cycle AND status = 'closed') THEN
        RAISE EXCEPTION 'CYCLE_CLOSED' USING ERRCODE = 'P0001';
    END IF;
END $$;

CREATE FUNCTION guard_cycle_closed() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_old uuid;
    v_new uuid;
BEGIN
    IF TG_TABLE_NAME = 'transaction_shares' THEN
        IF TG_OP <> 'INSERT' THEN
            SELECT cycle_id INTO v_old FROM transactions WHERE id = OLD.transaction_id;
        END IF;
        IF TG_OP <> 'DELETE' THEN
            SELECT cycle_id INTO v_new FROM transactions WHERE id = NEW.transaction_id;
        END IF;
    ELSE
        IF TG_OP <> 'INSERT' THEN v_old := OLD.cycle_id; END IF;
        IF TG_OP <> 'DELETE' THEN v_new := NEW.cycle_id; END IF;
    END IF;
    PERFORM assert_cycle_open(v_old);
    IF v_new IS DISTINCT FROM v_old THEN
        PERFORM assert_cycle_open(v_new);
    END IF;
    RETURN COALESCE(NEW, OLD);
END $$;

CREATE TRIGGER transactions_cycle_guard
    BEFORE INSERT OR UPDATE OR DELETE ON transactions
    FOR EACH ROW EXECUTE FUNCTION guard_cycle_closed();
CREATE TRIGGER transaction_shares_cycle_guard
    BEFORE INSERT OR UPDATE OR DELETE ON transaction_shares
    FOR EACH ROW EXECUTE FUNCTION guard_cycle_closed();
CREATE TRIGGER account_statements_cycle_guard
    BEFORE INSERT OR UPDATE OR DELETE ON account_statements
    FOR EACH ROW EXECUTE FUNCTION guard_cycle_closed();
CREATE TRIGGER settlements_cycle_guard
    BEFORE INSERT OR UPDATE OR DELETE ON settlements
    FOR EACH ROW EXECUTE FUNCTION guard_cycle_closed();

-- Down Migration

DROP TRIGGER settlements_cycle_guard ON settlements;
DROP TRIGGER account_statements_cycle_guard ON account_statements;
DROP TRIGGER transaction_shares_cycle_guard ON transaction_shares;
DROP TRIGGER transactions_cycle_guard ON transactions;
DROP FUNCTION guard_cycle_closed();
DROP FUNCTION assert_cycle_open(uuid);
