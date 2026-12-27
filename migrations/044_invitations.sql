-- BE-182 · Convidar para o espaço, com o acesso escolhido.

-- Up Migration

CREATE TABLE workspace_invitations (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id  uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    email         citext NOT NULL,
    access        text NOT NULL CHECK (access IN ('editor', 'viewer', 'person')),
    person_id     uuid,
    token_hash    bytea NOT NULL UNIQUE,            -- o token só existe no e-mail
    invited_by    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at    timestamptz NOT NULL DEFAULT now(),
    expires_at    timestamptz NOT NULL,
    accepted_at   timestamptz,
    accepted_by   uuid REFERENCES users(id) ON DELETE SET NULL,
    revoked_at    timestamptz,
    CHECK (access <> 'person' OR person_id IS NOT NULL),
    FOREIGN KEY (workspace_id, person_id) REFERENCES people (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX ON workspace_invitations (workspace_id, email);

ALTER TABLE workspace_invitations ENABLE ROW LEVEL SECURITY;
CREATE POLICY owner_workspace_invitations ON workspace_invitations
    USING (workspace_id = ANY ((SELECT my_workspaces('owner'))::uuid[]))
    WITH CHECK (workspace_id = ANY ((SELECT my_workspaces('owner'))::uuid[]));

-- Um usuário é uma pessoa só em cada espaço.
CREATE UNIQUE INDEX people_linked_user_per_ws ON people (workspace_id, linked_user_id)
    WHERE linked_user_id IS NOT NULL;

-- O convite, se ainda vale. Quem abre o link pode nem ter conta: o RLS não o deixaria ler.
CREATE FUNCTION find_invitation(p_token_hash bytea)
RETURNS TABLE (inviter_name text, workspace_name text, email text, access text,
               expires_at timestamptz, has_account boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
    SELECT u.display_name, w.name, i.email::text, i.access, i.expires_at,
           EXISTS (SELECT 1 FROM users x WHERE x.email = i.email)
      FROM workspace_invitations i
      JOIN workspaces w ON w.id = i.workspace_id AND w.archived_at IS NULL
      JOIN users u ON u.id = i.invited_by AND u.deleted_at IS NULL
     WHERE i.token_hash = p_token_hash
       AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()
$$;
REVOKE ALL ON FUNCTION find_invitation(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION find_invitation(bytea) TO app_user;

-- Aceita em nome do usuário da transação, que ainda não é membro. `outcome`: `ok`, `invalid` ou
-- `email_mismatch`. Quem já aceitou e continua com acesso recebe `ok` de novo. `person` só liga o
-- cadastro ao usuário, sem criar membro: ele não lê nenhuma tabela do espaço.
CREATE FUNCTION accept_invitation(p_token_hash bytea)
RETURNS TABLE (outcome text, workspace_id uuid, person_id uuid, access text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
#variable_conflict use_column
DECLARE
    inv     workspace_invitations;
    me      users;
    linked  uuid;
BEGIN
    SELECT * INTO me FROM users WHERE id = current_app_user() AND deleted_at IS NULL;
    SELECT * INTO inv FROM workspace_invitations WHERE token_hash = p_token_hash FOR UPDATE;
    IF inv.id IS NULL OR me.id IS NULL OR inv.revoked_at IS NOT NULL
       OR NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = inv.workspace_id AND w.archived_at IS NULL) THEN
        RETURN QUERY SELECT 'invalid', NULL::uuid, NULL::uuid, NULL::text;
        RETURN;
    END IF;

    IF inv.accepted_at IS NOT NULL THEN
        IF inv.accepted_by IS DISTINCT FROM me.id OR NOT (CASE WHEN inv.access = 'person'
            THEN EXISTS (SELECT 1 FROM people p WHERE p.id = inv.person_id AND p.linked_user_id = me.id)
            ELSE EXISTS (SELECT 1 FROM workspace_members m
                          WHERE m.workspace_id = inv.workspace_id AND m.user_id = me.id) END) THEN
            RETURN QUERY SELECT 'invalid', NULL::uuid, NULL::uuid, NULL::text;
        ELSE
            RETURN QUERY SELECT 'ok', inv.workspace_id, inv.person_id, inv.access;
        END IF;
        RETURN;
    END IF;

    IF inv.expires_at <= now()
       OR NOT EXISTS (SELECT 1 FROM users u WHERE u.id = inv.invited_by AND u.deleted_at IS NULL) THEN
        RETURN QUERY SELECT 'invalid', NULL::uuid, NULL::uuid, NULL::text;
        RETURN;
    END IF;
    IF inv.email <> me.email THEN
        RETURN QUERY SELECT 'email_mismatch', NULL::uuid, NULL::uuid, NULL::text;
        RETURN;
    END IF;

    IF inv.person_id IS NOT NULL THEN
        SELECT p.linked_user_id INTO linked FROM people p WHERE p.id = inv.person_id FOR UPDATE;
        IF linked IS NULL THEN
            UPDATE people SET linked_user_id = NULL
             WHERE workspace_id = inv.workspace_id AND linked_user_id = me.id;
            UPDATE people SET linked_user_id = me.id WHERE id = inv.person_id;
        ELSIF linked <> me.id AND inv.access = 'person' THEN
            RETURN QUERY SELECT 'invalid', NULL::uuid, NULL::uuid, NULL::text;
            RETURN;
        END IF;
    END IF;

    IF inv.access <> 'person' THEN
        INSERT INTO workspace_members (workspace_id, user_id, role)
        VALUES (inv.workspace_id, me.id, inv.access::workspace_role)
        ON CONFLICT DO NOTHING;
        -- Quem criou a conta só para entrar aqui não deve abrir o app no espaço próprio, ainda vazio.
        UPDATE users SET default_workspace_id = inv.workspace_id
         WHERE id = me.id AND default_workspace_id IS NULL
           AND NOT EXISTS (
               SELECT 1 FROM workspace_members m
                WHERE m.user_id = me.id AND m.workspace_id <> inv.workspace_id
                  AND (EXISTS (SELECT 1 FROM accounts a WHERE a.workspace_id = m.workspace_id)
                    OR EXISTS (SELECT 1 FROM cycles c WHERE c.workspace_id = m.workspace_id)));
    END IF;

    -- O link chegou por esse e-mail: ele é da pessoa.
    UPDATE users SET email_verified_at = now() WHERE id = me.id AND email_verified_at IS NULL;
    UPDATE workspace_invitations SET accepted_at = now(), accepted_by = me.id WHERE id = inv.id;
    RETURN QUERY SELECT 'ok', inv.workspace_id, inv.person_id, inv.access;
END $$;
REVOKE ALL ON FUNCTION accept_invitation(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION accept_invitation(bytea) TO app_user;

-- Tirar o acesso vale também para quem só tem o cadastro ligado (acesso `person`).
CREATE OR REPLACE FUNCTION remove_member(p_workspace uuid, p_user uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE was_member boolean;
BEGIN
    IF p_user IS DISTINCT FROM current_app_user() AND NOT is_member(p_workspace, 'owner') THEN
        RAISE insufficient_privilege;
    END IF;
    DELETE FROM workspace_members WHERE workspace_id = p_workspace AND user_id = p_user;
    was_member := FOUND;
    UPDATE people SET linked_user_id = NULL
     WHERE workspace_id = p_workspace AND linked_user_id = p_user;
    RETURN was_member OR FOUND;
END $$;

-- Down Migration

CREATE OR REPLACE FUNCTION remove_member(p_workspace uuid, p_user uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    IF p_user IS DISTINCT FROM current_app_user() AND NOT is_member(p_workspace, 'owner') THEN
        RAISE insufficient_privilege;
    END IF;
    DELETE FROM workspace_members WHERE workspace_id = p_workspace AND user_id = p_user;
    IF NOT FOUND THEN RETURN false; END IF;
    UPDATE people SET linked_user_id = NULL
     WHERE workspace_id = p_workspace AND linked_user_id = p_user;
    RETURN true;
END $$;
DROP FUNCTION accept_invitation(bytea);
DROP FUNCTION find_invitation(bytea);
DROP INDEX people_linked_user_per_ws;
DROP TABLE workspace_invitations;
