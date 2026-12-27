-- BE-205 · Compartilhar um cartão pré-pago com quem está ligado a uma pessoa do cadastro (D-049).
-- Ela não é membro do espaço, e o RLS esconde tudo. Como em "O que devo" (045), funções devolvem só o
-- permitido: uma política em prepaid_cards liberaria a linha inteira.

-- Up Migration

CREATE TABLE prepaid_card_shares (
    workspace_id    uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    card_id         uuid NOT NULL,
    person_id       uuid NOT NULL,
    show_movements  boolean NOT NULL DEFAULT false,
    created_at      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (card_id, person_id),
    FOREIGN KEY (workspace_id, card_id)   REFERENCES prepaid_cards (workspace_id, id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, person_id) REFERENCES people (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX ON prepaid_card_shares (workspace_id, person_id);

ALTER TABLE prepaid_card_shares ENABLE ROW LEVEL SECURITY;
CREATE POLICY read_prepaid_card_shares ON prepaid_card_shares FOR SELECT
    USING (workspace_id = ANY ((SELECT my_workspaces('viewer'))::uuid[]));
CREATE POLICY write_prepaid_card_shares ON prepaid_card_shares FOR ALL
    USING (workspace_id = ANY ((SELECT my_workspaces('owner'))::uuid[]))
    WITH CHECK (workspace_id = ANY ((SELECT my_workspaces('owner'))::uuid[]));

-- Quem perde a ligação perde os cartões, por qualquer caminho: remove_member(), accept_invitation() e a
-- exclusão da conta. Senão, o acesso voltaria num convite novo, ou para outra pessoa no mesmo cadastro.
CREATE FUNCTION drop_prepaid_shares() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    DELETE FROM prepaid_card_shares WHERE workspace_id = OLD.workspace_id AND person_id = OLD.id;
    RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION drop_prepaid_shares() FROM PUBLIC, app_user;
CREATE TRIGGER people_unlinked AFTER UPDATE OF linked_user_id ON people
    FOR EACH ROW
    WHEN (OLD.linked_user_id IS NOT NULL AND NEW.linked_user_id IS DISTINCT FROM OLD.linked_user_id)
    EXECUTE FUNCTION drop_prepaid_shares();

-- Os cartões compartilhados com o usuário da transação. O valor da recarga não sai daqui.
CREATE FUNCTION my_prepaid_cards(p_person uuid)
RETURNS TABLE (id uuid, name text, color text, topup_day int, balance_cents bigint,
               last_topup_on date, last_checked_on date, show_movements boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
    SELECT c.id, c.name, c.color, c.topup_day::int, c.balance_cents, c.last_topup_on, c.last_checked_on,
           s.show_movements
      FROM people p
      JOIN workspaces w ON w.id = p.workspace_id AND w.archived_at IS NULL
      JOIN prepaid_card_shares s ON s.workspace_id = p.workspace_id AND s.person_id = p.id
      JOIN prepaid_card_status c ON c.workspace_id = s.workspace_id AND c.id = s.card_id
                                AND c.archived_at IS NULL
     WHERE p.id = p_person AND p.linked_user_id = current_app_user()
     ORDER BY lower(c.name), c.id
$$;

-- Uma página dos movimentos, se o dono mostra. Os três últimos parâmetros são o cursor.
CREATE FUNCTION my_prepaid_movements(p_person uuid, p_card uuid, p_limit int,
                                     p_on date, p_created timestamptz, p_id uuid)
RETURNS TABLE (id uuid, kind text, amount_cents bigint, occurred_on date, description text,
               created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
    SELECT m.id, m.kind, m.amount_cents, m.occurred_on, m.description, m.created_at
      FROM my_prepaid_cards(p_person) c
      JOIN prepaid_movements m ON m.card_id = c.id
     WHERE c.id = p_card AND c.show_movements
       AND (p_on IS NULL OR (m.occurred_on, m.created_at, m.id) < (p_on, p_created, p_id))
     ORDER BY m.occurred_on DESC, m.created_at DESC, m.id DESC
     LIMIT p_limit
$$;

REVOKE ALL ON FUNCTION my_prepaid_cards(uuid),
    my_prepaid_movements(uuid, uuid, int, date, timestamptz, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION my_prepaid_cards(uuid),
    my_prepaid_movements(uuid, uuid, int, date, timestamptz, uuid) TO app_user;

DO $do$ BEGIN
    EXECUTE replace(pg_get_functiondef('audit_change()'::regprocedure),
                    $q$TG_TABLE_NAME = 'prepaid_movements'$q$,
                    $q$TG_TABLE_NAME IN ('prepaid_movements', 'prepaid_card_shares')$q$);
END $do$;
CREATE TRIGGER prepaid_card_shares_audit AFTER INSERT OR UPDATE OR DELETE ON prepaid_card_shares
    FOR EACH ROW EXECUTE FUNCTION audit_change('card_id', 'card_id', 'person_id');

-- purge_workspace() não muda: os compartilhamentos saem em cascata com o cartão.

-- Down Migration

-- Os compartilhamentos e o histórico deles se perdem.
DROP FUNCTION my_prepaid_movements(uuid, uuid, int, date, timestamptz, uuid);
DROP FUNCTION my_prepaid_cards(uuid);
DROP TRIGGER people_unlinked ON people;
DROP FUNCTION drop_prepaid_shares();
DROP TABLE prepaid_card_shares;
DELETE FROM audit_log WHERE table_name = 'prepaid_card_shares';
DO $do$ BEGIN
    EXECUTE replace(pg_get_functiondef('audit_change()'::regprocedure),
                    $q$TG_TABLE_NAME IN ('prepaid_movements', 'prepaid_card_shares')$q$,
                    $q$TG_TABLE_NAME = 'prepaid_movements'$q$);
END $do$;
