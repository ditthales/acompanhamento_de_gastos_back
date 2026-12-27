-- BE-204 · Cartões pré-pagos: vale-alimentação, vale-refeição e parecidos (D-048).
-- É só acompanhamento. O cartão não é uma conta e o movimento não é um lançamento: sem `cycle_id`, nada
-- daqui entra em totais, categorias ou orçamentos, e fechar um ciclo não trava o cartão.

-- Up Migration

CREATE TABLE prepaid_cards (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id  uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name          text NOT NULL,
    color         text,
    topup_cents   bigint CHECK (topup_cents > 0),              -- recarga mensal, se houver
    topup_day     smallint CHECK (topup_day BETWEEN 1 AND 31),
    created_at    timestamptz NOT NULL DEFAULT now(),
    archived_at   timestamptz,
    UNIQUE (workspace_id, id),
    CONSTRAINT prepaid_cards_topup_check CHECK ((topup_cents IS NULL) = (topup_day IS NULL))
);
CREATE UNIQUE INDEX prepaid_cards_name_per_ws ON prepaid_cards (workspace_id, lower(name))
    WHERE archived_at IS NULL;

CREATE TABLE prepaid_movements (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id  uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    card_id       uuid NOT NULL,
    kind          text NOT NULL CHECK (kind IN ('opening', 'topup', 'spend', 'adjustment')),
    amount_cents  bigint NOT NULL,   -- com sinal: o saldo é a soma
    occurred_on   date NOT NULL,
    description   text,
    created_at    timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (workspace_id, card_id) REFERENCES prepaid_cards (workspace_id, id) ON DELETE CASCADE,
    CONSTRAINT prepaid_movements_sign_check CHECK (
        CASE kind WHEN 'topup' THEN amount_cents > 0 WHEN 'spend' THEN amount_cents < 0 ELSE true END)
);
CREATE INDEX ON prepaid_movements (workspace_id, card_id, occurred_on);
CREATE UNIQUE INDEX prepaid_movements_one_opening ON prepaid_movements (card_id) WHERE kind = 'opening';

DO $$
DECLARE t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['prepaid_cards', 'prepaid_movements'] LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('CREATE POLICY read_%1$s ON %1$I FOR SELECT
                          USING (workspace_id = ANY ((SELECT my_workspaces(''viewer''))::uuid[]))', t);
        EXECUTE format('CREATE POLICY write_%1$s ON %1$I FOR ALL
                          USING (workspace_id = ANY ((SELECT my_workspaces(''editor''))::uuid[]))
                          WITH CHECK (workspace_id = ANY ((SELECT my_workspaces(''editor''))::uuid[]))', t);
    END LOOP;
END $$;

-- Saldo de cada cartão e as datas de que a previsão da recarga precisa (src/modules/prepaid/topup.ts).
CREATE VIEW prepaid_card_status WITH (security_invoker = true) AS
SELECT c.*, m.balance_cents, m.last_topup_on, m.last_checked_on
FROM prepaid_cards c
CROSS JOIN LATERAL (
    SELECT COALESCE(SUM(x.amount_cents), 0)::bigint AS balance_cents,
           MAX(x.occurred_on) FILTER (WHERE x.kind = 'topup') AS last_topup_on,
           MAX(x.occurred_on) FILTER (WHERE x.kind IN ('opening', 'adjustment')) AS last_checked_on
    FROM prepaid_movements x
    WHERE x.workspace_id = c.workspace_id AND x.card_id = c.id
) m;

-- As duas funções abaixo mudam a partir da definição atual, como na 041: copiá-las de uma migração
-- antiga desfaria o que veio depois.
DO $do$
DECLARE at_diff CONSTANT text := $q$    IF TG_OP = 'UPDATE' THEN$q$;
BEGIN
    EXECUTE replace(pg_get_functiondef('audit_change()'::regprocedure), at_diff,
                    $a$    IF TG_TABLE_NAME = 'prepaid_movements' THEN
        SELECT v_item || jsonb_build_object('name', name) INTO v_item
          FROM prepaid_cards WHERE id = (v_row ->> 'card_id')::uuid;
    END IF;

$a$ || at_diff);
    EXECUTE replace(pg_get_functiondef('purge_workspace(uuid)'::regprocedure),
                    $q$    DELETE FROM account_statements $q$,
                    $a$    DELETE FROM prepaid_cards           WHERE workspace_id = p_workspace;   -- e prepaid_movements
    DELETE FROM account_statements $a$);
END $do$;
CREATE TRIGGER prepaid_cards_audit AFTER INSERT OR UPDATE OR DELETE ON prepaid_cards
    FOR EACH ROW EXECUTE FUNCTION audit_change('id', 'name');
CREATE TRIGGER prepaid_movements_audit AFTER INSERT OR UPDATE OR DELETE ON prepaid_movements
    FOR EACH ROW EXECUTE FUNCTION audit_change('id', 'card_id', 'kind', 'description');

-- Down Migration

-- Os cartões, os movimentos e o histórico deles se perdem.
DROP VIEW prepaid_card_status;
DROP TABLE prepaid_movements;
DROP TABLE prepaid_cards;
DELETE FROM audit_log WHERE table_name IN ('prepaid_cards', 'prepaid_movements');
DO $do$ BEGIN
    EXECUTE replace(pg_get_functiondef('audit_change()'::regprocedure),
                    $a$    IF TG_TABLE_NAME = 'prepaid_movements' THEN
        SELECT v_item || jsonb_build_object('name', name) INTO v_item
          FROM prepaid_cards WHERE id = (v_row ->> 'card_id')::uuid;
    END IF;

$a$, '');
    EXECUTE replace(pg_get_functiondef('purge_workspace(uuid)'::regprocedure),
                    $a$    DELETE FROM prepaid_cards           WHERE workspace_id = p_workspace;   -- e prepaid_movements
$a$, '');
END $do$;
