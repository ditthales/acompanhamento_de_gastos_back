// Só SQL. Funções pequenas, nomeadas pelo que fazem.
import type { Tx } from '../../db/tx.js';
import type { UserRow } from '../auth/repository.js';
import type { WorkspaceMembershipBody } from './schemas.js';

/** Perfil do usuário da transação (`current_app_user()`). */
export async function findCurrentUser(tx: Tx): Promise<UserRow | undefined> {
  const { rows } = await tx.query<UserRow>(
    `SELECT id, email::text AS email, display_name, locale, timezone, email_verified_at,
            is_demo
       FROM users WHERE id = current_app_user()`,
  );
  return rows[0];
}

/**
 * `GET /v1/me` (BE-015) e `GET /v1/workspaces` (BE-020).
 * Workspaces em que o usuário da transação é membro, com o papel dele, do mais antigo ao mais novo.
 * Os arquivados só vêm com `includeArchived`. O RLS já esconde os workspaces de que ele não é membro; o filtro por
 * `m.user_id` tira as linhas dos outros membros desses workspaces.
 */
export async function listCurrentUserWorkspaces(
  tx: Tx,
  includeArchived = false,
): Promise<WorkspaceMembershipBody[]> {
  const { rows } = await tx.query<
    Omit<WorkspaceMembershipBody, 'archived_at'> & { archived_at: Date | null }
  >(
    `SELECT w.id, w.name, w.currency::text AS currency, m.role::text AS role, w.archived_at
       FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id
      WHERE m.user_id = current_app_user() AND ($1 OR w.archived_at IS NULL)
      ORDER BY w.created_at, w.id`,
    [includeArchived],
  );
  return rows.map((w) => ({ ...w, archived_at: w.archived_at?.toISOString() ?? null }));
}

/** Grava o espaço padrão do usuário da transação. `false` se ele não é membro, ou se está arquivado. */
export async function setDefaultWorkspace(tx: Tx, workspaceId: string | null): Promise<boolean> {
  const { rowCount } = await tx.query(
    `UPDATE users SET default_workspace_id = $1::uuid
      WHERE id = current_app_user()
        AND ($1::uuid IS NULL OR EXISTS (
              SELECT 1 FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id
               WHERE m.workspace_id = $1::uuid AND m.user_id = current_app_user()
                 AND w.archived_at IS NULL))`,
    [workspaceId],
  );
  return rowCount === 1;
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
): Promise<UserRow | undefined> {
  const { rows } = await tx.query<UserRow>(
    `UPDATE users
        SET display_name = coalesce($1, display_name),
            locale       = coalesce($2, locale),
            timezone     = coalesce($3, timezone)
      WHERE id = current_app_user()
  RETURNING id, email::text AS email, display_name, locale, timezone,
            email_verified_at, is_demo`,
    [fields.display_name ?? null, fields.locale ?? null, fields.timezone ?? null],
  );
  return rows[0];
}

/**
 * Renomeia a pessoa "eu" (`is_self`) de cada workspace que o usuário da transação criou e em que ainda é
 * owner. Num espaço criado por outra pessoa, "eu" é ela, mesmo que ele também seja owner.
 * Nome repetido com outra pessoa ativa do workspace lança `23505 people_name_per_ws`
 * (`409 DUPLICATE_NAME`).
 */
export async function renameSelfPeople(tx: Tx, name: string): Promise<void> {
  await tx.query(
    `UPDATE people SET name = $1
      WHERE is_self
        AND workspace_id IN (SELECT m.workspace_id
                               FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id
                              WHERE m.user_id = current_app_user() AND m.role = 'owner'
                                AND w.created_by = current_app_user())`,
    [name],
  );
}

export interface SoleOwnedWorkspace {
  id: string;
  name: string;
  /** Tem outros membros com conta ativa. */
  shared: boolean;
}

/**
 * Espaços não arquivados em que o usuário da transação é o único dono com conta ativa. Trava as linhas:
 * um membro que entrasse agora esperaria a exclusão terminar.
 */
export async function lockSoleOwnedWorkspaces(tx: Tx): Promise<SoleOwnedWorkspace[]> {
  const { rows } = await tx.query<SoleOwnedWorkspace>(
    `WITH others AS (
       SELECT m.workspace_id, bool_or(m.role = 'owner') AS has_owner
         FROM workspace_members m JOIN users u ON u.id = m.user_id
        WHERE m.user_id <> current_app_user() AND u.deleted_at IS NULL
        GROUP BY m.workspace_id)
     SELECT w.id, w.name, o.workspace_id IS NOT NULL AS shared
       FROM workspaces w
       JOIN workspace_members me ON me.workspace_id = w.id
                                AND me.user_id = current_app_user() AND me.role = 'owner'
       LEFT JOIN others o ON o.workspace_id = w.id
      WHERE w.archived_at IS NULL AND NOT coalesce(o.has_owner, false)
      ORDER BY w.created_at, w.id
        FOR UPDATE OF w`,
  );
  return rows;
}

/** Arquiva os espaços, com a mesma hora do `deleted_at`: é por ela que a restauração os acha. */
export async function archiveWorkspaces(tx: Tx, ids: string[]): Promise<void> {
  await tx.query('UPDATE workspaces SET archived_at = now() WHERE id = ANY($1::uuid[])', [ids]);
}

/** Marca o usuário da transação como excluído. Devolve o último dia para desistir, no fuso dele. */
export async function softDeleteCurrentUser(
  tx: Tx,
  graceDays: number,
): Promise<{ email: string; until: string }> {
  const { rows } = await tx.query<{ email: string; until: string }>(
    `UPDATE users SET deleted_at = now()
      WHERE id = current_app_user()
  RETURNING email::text AS email,
            to_char((now() + make_interval(days => $1)) AT TIME ZONE timezone, 'DD/MM/YYYY') AS until`,
    [graceDays],
  );
  return rows[0]!;
}
