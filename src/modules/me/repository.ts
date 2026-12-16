// Só SQL. Funções pequenas, nomeadas pelo que fazem.
import type { Tx } from '../../db/tx.js';
import type { WorkspaceMembershipBody } from './schemas.js';

export interface ProfileRow {
  id: string;
  email: string;
  display_name: string;
  locale: string;
  timezone: string;
}

/** Perfil do usuário da transação (`current_app_user()`). */
export async function findCurrentUser(tx: Tx): Promise<ProfileRow | undefined> {
  const { rows } = await tx.query<ProfileRow>(
    `SELECT id, email::text AS email, display_name, locale, timezone
       FROM users WHERE id = current_app_user()`,
  );
  return rows[0];
}

/**
 * Workspaces não arquivados em que o usuário da transação é membro, com o papel dele, do mais
 * antigo ao mais novo. O RLS já esconde os workspaces de que ele não é membro; o filtro por
 * `m.user_id` tira as linhas dos outros membros desses workspaces.
 */
export async function listCurrentUserWorkspaces(tx: Tx): Promise<WorkspaceMembershipBody[]> {
  const { rows } = await tx.query<WorkspaceMembershipBody>(
    `SELECT w.id, w.name, w.currency::text AS currency, m.role::text AS role
       FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id
      WHERE m.user_id = current_app_user() AND w.archived_at IS NULL
      ORDER BY w.created_at, w.id`,
  );
  return rows;
}
