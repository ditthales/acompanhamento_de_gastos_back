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
 * `GET /v1/me` (BE-015) e `GET /v1/workspaces` (BE-020).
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

/**
 * Atualiza nome, idioma e fuso do usuário da transação (só os campos dados) e devolve o perfil.
 */
export async function updateCurrentUser(
  tx: Tx,
  fields: {
    display_name?: string | undefined;
    locale?: string | undefined;
    timezone?: string | undefined;
  },
): Promise<ProfileRow | undefined> {
  const { rows } = await tx.query<ProfileRow>(
    `UPDATE users
        SET display_name = coalesce($1, display_name),
            locale       = coalesce($2, locale),
            timezone     = coalesce($3, timezone)
      WHERE id = current_app_user()
  RETURNING id, email::text AS email, display_name, locale, timezone`,
    [fields.display_name ?? null, fields.locale ?? null, fields.timezone ?? null],
  );
  return rows[0];
}

/**
 * Renomeia a pessoa "eu" (`is_self`) de cada workspace em que o usuário da transação é owner.
 * Nome repetido com outra pessoa ativa do workspace lança `23505 people_name_per_ws`
 * (`409 DUPLICATE_NAME`).
 */
export async function renameSelfPeople(tx: Tx, name: string): Promise<void> {
  await tx.query(
    `UPDATE people SET name = $1
      WHERE is_self
        AND workspace_id IN (SELECT workspace_id FROM workspace_members
                              WHERE user_id = current_app_user() AND role = 'owner')`,
    [name],
  );
}
