// Só SQL. Funções pequenas, nomeadas pelo que fazem.
import type { Tx } from '../../db/tx.js';
import type { Access } from './schemas.js';

export interface InvitationRow {
  id: string;
  email: string;
  access: Access;
  person: { id: string; name: string } | null;
  invited_by: { user_id: string; name: string };
  created_at: Date;
  expires_at: Date;
  expired: boolean;
}

/** Convites à espera de resposta, vencidos também, ou só um. Quem convidou e excluiu a conta: não vale. */
export async function listInvitations(
  tx: Tx,
  workspaceId: string,
  id?: string,
): Promise<InvitationRow[]> {
  const { rows } = await tx.query<InvitationRow>(
    `SELECT i.id, i.email::text AS email, i.access,
            CASE WHEN p.id IS NOT NULL THEN json_build_object('id', p.id, 'name', p.name) END AS person,
            json_build_object('user_id', u.id, 'name', u.display_name) AS invited_by,
            i.created_at, i.expires_at, i.expires_at <= now() AS expired
       FROM workspace_invitations i
       JOIN users u ON u.id = i.invited_by AND u.deleted_at IS NULL
       LEFT JOIN people p ON p.id = i.person_id
      WHERE i.workspace_id = $1 AND ($2::uuid IS NULL OR i.id = $2)
        AND i.accepted_at IS NULL AND i.revoked_at IS NULL
      ORDER BY i.created_at DESC, i.id`,
    [workspaceId, id ?? null],
  );
  return rows;
}

/** Trava o espaço, para dois convites simultâneos não passarem juntos pelo limite. */
export async function lockWorkspace(tx: Tx, workspaceId: string): Promise<void> {
  await tx.query('SELECT 1 FROM workspaces WHERE id = $1 FOR UPDATE', [workspaceId]);
}

/** Quem convida: o nome, o do espaço e se o e-mail está confirmado. */
export async function findInviter(
  tx: Tx,
  workspaceId: string,
): Promise<{ name: string; workspace: string; verified: boolean }> {
  const { rows } = await tx.query<{ name: string; workspace: string; verified: boolean }>(
    `SELECT u.display_name AS name, w.name AS workspace, u.email_verified_at IS NOT NULL AS verified
       FROM users u, workspaces w WHERE u.id = current_app_user() AND w.id = $1`,
    [workspaceId],
  );
  return rows[0]!;
}

/** O que o dono do e-mail já é no espaço. */
export async function findCurrentAccess(
  tx: Tx,
  workspaceId: string,
  email: string,
): Promise<{ user_id: string | null; is_member: boolean; is_linked: boolean }> {
  const { rows } = await tx.query<{ user_id: string; is_member: boolean; is_linked: boolean }>(
    `SELECT u.id AS user_id,
            EXISTS (SELECT 1 FROM workspace_members m
                     WHERE m.workspace_id = $1 AND m.user_id = u.id) AS is_member,
            EXISTS (SELECT 1 FROM people p
                     WHERE p.workspace_id = $1 AND p.linked_user_id = u.id) AS is_linked
       FROM users u WHERE u.email = $2`,
    [workspaceId, email],
  );
  return rows[0] ?? { user_id: null, is_member: false, is_linked: false };
}

export async function findInvitedPerson(tx: Tx, workspaceId: string, personId: string) {
  const { rows } = await tx.query<{
    is_self: boolean;
    archived: boolean;
    linked_user_id: string | null;
  }>(
    `SELECT is_self, archived_at IS NOT NULL AS archived, linked_user_id
       FROM people WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, personId],
  );
  return rows[0];
}

/** Cancela convites sem resposta: um, os de um e-mail ou os que alguém fez. Devolve quantos. */
export async function revokeInvitations(
  tx: Tx,
  workspaceId: string,
  by: { id: string } | { email: string } | { inviterId: string },
): Promise<number> {
  const [column, value] =
    'id' in by ? ['id', by.id] : 'email' in by ? ['email', by.email] : ['invited_by', by.inviterId];
  const { rowCount } = await tx.query(
    `UPDATE workspace_invitations SET revoked_at = now()
      WHERE workspace_id = $1 AND ${column} = $2 AND accepted_at IS NULL AND revoked_at IS NULL`,
    [workspaceId, value],
  );
  return rowCount ?? 0;
}

export async function insertInvitation(
  tx: Tx,
  workspaceId: string,
  invitation: {
    id: string | undefined;
    email: string;
    access: Access;
    personId: string | undefined;
    tokenHash: Buffer;
    ttlDays: number;
  },
): Promise<string> {
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO workspace_invitations
            (id, workspace_id, email, access, person_id, token_hash, invited_by, expires_at)
     VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6, current_app_user(),
             now() + make_interval(days => $7))
     RETURNING id`,
    [
      invitation.id ?? null,
      workspaceId,
      invitation.email,
      invitation.access,
      invitation.personId ?? null,
      invitation.tokenHash,
      invitation.ttlDays,
    ],
  );
  return rows[0]!.id;
}

/** `accept_invitation()`: aceita em nome do usuário da transação. */
export async function acceptInvitation(tx: Tx, tokenHash: Buffer) {
  const { rows } = await tx.query<
    | { outcome: 'invalid' | 'email_mismatch' }
    | { outcome: 'ok'; workspace_id: string; person_id: string | null; access: Access }
  >('SELECT * FROM accept_invitation($1)', [tokenHash]);
  return rows[0]!;
}
