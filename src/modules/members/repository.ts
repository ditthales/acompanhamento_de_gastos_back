// Só SQL. Funções pequenas, nomeadas pelo que fazem.
import type { Tx } from '../../db/tx.js';
import type { Role } from '../../plugins/workspace.js';

export interface MemberRow {
  user_id: string;
  name: string;
  email: string;
  role: Role;
  joined_at: Date;
  person: LinkedPerson | null;
}

/** Cadastro do espaço ligado a um usuário (BE-182). */
export interface LinkedPerson {
  id: string;
  name: string;
}

/** Membros do espaço, ou só um. Quem excluiu a conta fica de fora, e volta se a restaurar (BE-150). */
export async function listMembers(
  tx: Tx,
  workspaceId: string,
  userId?: string,
): Promise<MemberRow[]> {
  const { rows } = await tx.query<MemberRow>(
    `SELECT m.user_id, u.display_name AS name, u.email::text AS email, m.role::text AS role,
            m.created_at AS joined_at,
            (SELECT json_build_object('id', p.id, 'name', p.name) FROM people p
              WHERE p.workspace_id = m.workspace_id AND p.linked_user_id = m.user_id) AS person
       FROM workspace_members m JOIN users u ON u.id = m.user_id
      WHERE m.workspace_id = $1 AND ($2::uuid IS NULL OR m.user_id = $2) AND u.deleted_at IS NULL
      ORDER BY m.created_at, m.user_id`,
    [workspaceId, userId ?? null],
  );
  return rows;
}

export interface GuestRow {
  user_id: string;
  name: string;
  email: string;
  person: LinkedPerson;
}

/** Quem só vê o que deve (BE-182): ligado a uma pessoa do espaço, sem ser membro. */
export async function listGuests(tx: Tx, workspaceId: string): Promise<GuestRow[]> {
  const { rows } = await tx.query<GuestRow>(
    `SELECT u.id AS user_id, u.display_name AS name, u.email::text AS email,
            json_build_object('id', p.id, 'name', p.name) AS person
       FROM people p JOIN users u ON u.id = p.linked_user_id
      WHERE p.workspace_id = $1 AND u.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM workspace_members m
                         WHERE m.workspace_id = $1 AND m.user_id = u.id)
      ORDER BY lower(p.name), p.id`,
    [workspaceId],
  );
  return rows;
}

/**
 * Trava o espaço, para as mudanças de dono rodarem uma de cada vez, e conta os donos com conta ativa. Só
 * o dono consegue travar: o RLS exige a política de escrita.
 */
export async function lockAndCountOwners(tx: Tx, workspaceId: string): Promise<number> {
  await tx.query('SELECT 1 FROM workspaces WHERE id = $1 FOR UPDATE', [workspaceId]);
  return (await listMembers(tx, workspaceId)).filter((m) => m.role === 'owner').length;
}

export async function setMemberRole(
  tx: Tx,
  workspaceId: string,
  userId: string,
  role: Role,
): Promise<void> {
  await tx.query(
    'UPDATE workspace_members SET role = $3 WHERE workspace_id = $1 AND user_id = $2',
    [workspaceId, userId, role],
  );
}

/** Tira o membro e desfaz a ligação dele com uma pessoa do espaço. `false` se ele não tinha nada disso. */
export async function removeMember(tx: Tx, workspaceId: string, userId: string): Promise<boolean> {
  const { rows } = await tx.query<{ removed: boolean }>('SELECT remove_member($1, $2) AS removed', [
    workspaceId,
    userId,
  ]);
  return rows[0]!.removed;
}
