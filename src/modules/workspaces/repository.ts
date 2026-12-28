// Só SQL. Funções pequenas, nomeadas pelo que fazem.
import type { Tx } from '../../db/tx.js';

export interface WorkspaceDetailRow {
  id: string;
  name: string;
  currency: string;
  created_at: Date;
  archived_at: Date | null;
  accounts_count: number;
  people_count: number;
  cycles_count: number;
  open_cycle_id: string | null;
  self_person_name: string | null;
}

/**
 * `GET {ws}` (BE-021): dados do workspace e contadores para o onboarding. Contas e pessoas
 * arquivadas não contam, nem a pessoa "eu" (`is_self`); ciclos contam todos. `open_cycle_id` é o
 * único ciclo `open` (índice `cycles_one_open_per_ws`) ou `null`. Os `count(*)` voltam como
 * `number` pelo parser de `int8` (BE-004).
 */
export async function findWorkspaceDetail(
  tx: Tx,
  workspaceId: string,
): Promise<WorkspaceDetailRow | undefined> {
  const { rows } = await tx.query<WorkspaceDetailRow>(
    `SELECT w.id, w.name, w.currency::text AS currency, w.created_at, w.archived_at,
            (SELECT count(*) FROM accounts a
              WHERE a.workspace_id = w.id AND a.archived_at IS NULL) AS accounts_count,
            (SELECT count(*) FROM people p
              WHERE p.workspace_id = w.id AND p.archived_at IS NULL AND NOT p.is_self) AS people_count,
            (SELECT count(*) FROM cycles c WHERE c.workspace_id = w.id) AS cycles_count,
            (SELECT c.id FROM cycles c
              WHERE c.workspace_id = w.id AND c.status = 'open') AS open_cycle_id,
            (SELECT p.name FROM people p
              WHERE p.workspace_id = w.id AND p.is_self) AS self_person_name
       FROM workspaces w
      WHERE w.id = $1`,
    [workspaceId],
  );
  return rows[0];
}

export interface WorkspaceRow {
  id: string;
  name: string;
  currency: string;
  archived_at: Date | null;
}

/**
 * `PATCH {ws}` (BE-022, BE-180): renomeia e restaura. `updated_at` muda pelo gatilho `set_updated_at`
 * (BE-002) e a política `write_ws` só deixa o owner atualizar a linha.
 */
export async function updateWorkspaceRow(
  tx: Tx,
  workspaceId: string,
  { name, restore }: { name: string | undefined; restore: boolean },
): Promise<WorkspaceRow | undefined> {
  const { rows } = await tx.query<WorkspaceRow>(
    `UPDATE workspaces SET name = COALESCE($2, name),
                           archived_at = CASE WHEN $3 THEN NULL ELSE archived_at END
      WHERE id = $1
     RETURNING id, name, currency::text AS currency, archived_at`,
    [workspaceId, name ?? null, restore],
  );
  return rows[0];
}

/** Cria o espaço do usuário da transação, com a pessoa "eu" e as categorias padrão (BE-180). */
export async function insertWorkspace(
  tx: Tx,
  id: string | undefined,
  name: string,
): Promise<string> {
  const { rows } = await tx.query<{ id: string }>('SELECT create_my_workspace($1, $2) AS id', [
    name,
    id ?? null,
  ]);
  return rows[0]!.id;
}

/**
 * Conta os espaços ativos do usuário da transação: todos e os em que é owner. Trava o usuário, para
 * criar, arquivar e restaurar rodarem um de cada vez e os limites valerem.
 */
export async function lockActiveWorkspaces(tx: Tx): Promise<{ total: number; owned: number }> {
  await tx.query('SELECT 1 FROM users WHERE id = current_app_user() FOR NO KEY UPDATE');
  const { rows } = await tx.query<{ total: number; owned: number }>(
    `SELECT count(*)::int AS total, (count(*) FILTER (WHERE m.role = 'owner'))::int AS owned
       FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id
      WHERE m.user_id = current_app_user() AND w.archived_at IS NULL`,
  );
  return rows[0]!;
}

/** Arquiva o espaço. `false` se já estava arquivado. */
export async function archiveWorkspace(tx: Tx, workspaceId: string): Promise<boolean> {
  const { rowCount } = await tx.query(
    'UPDATE workspaces SET archived_at = now() WHERE id = $1 AND archived_at IS NULL',
    [workspaceId],
  );
  return rowCount === 1;
}

/** `true` se o espaço está arquivado agora. */
export async function isArchived(tx: Tx, workspaceId: string): Promise<boolean> {
  const { rows } = await tx.query(
    'SELECT 1 FROM workspaces WHERE id = $1 AND archived_at IS NOT NULL',
    [workspaceId],
  );
  return rows.length > 0;
}

/** Quem criou o espaço (`null` com a conta excluída) e o nome da pessoa "eu" dele. */
export async function findCreator(
  tx: Tx,
  workspaceId: string,
): Promise<{ user_id: string | null; self_person_name: string | null }> {
  const { rows } = await tx.query<{ user_id: string | null; self_person_name: string | null }>(
    `SELECT w.created_by AS user_id,
            (SELECT p.name FROM people p WHERE p.workspace_id = w.id AND p.is_self) AS self_person_name
       FROM workspaces w WHERE w.id = $1`,
    [workspaceId],
  );
  return rows[0]!;
}
