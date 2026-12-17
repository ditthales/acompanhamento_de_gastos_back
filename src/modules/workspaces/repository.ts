// Só SQL. Funções pequenas, nomeadas pelo que fazem.
import type { Tx } from '../../db/tx.js';

export interface WorkspaceDetailRow {
  id: string;
  name: string;
  currency: string;
  created_at: Date;
  accounts_count: number;
  people_count: number;
  cycles_count: number;
  open_cycle_id: string | null;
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
    `SELECT w.id, w.name, w.currency::text AS currency, w.created_at,
            (SELECT count(*) FROM accounts a
              WHERE a.workspace_id = w.id AND a.archived_at IS NULL) AS accounts_count,
            (SELECT count(*) FROM people p
              WHERE p.workspace_id = w.id AND p.archived_at IS NULL AND NOT p.is_self) AS people_count,
            (SELECT count(*) FROM cycles c WHERE c.workspace_id = w.id) AS cycles_count,
            (SELECT c.id FROM cycles c
              WHERE c.workspace_id = w.id AND c.status = 'open') AS open_cycle_id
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
}

/**
 * `PATCH {ws}` (BE-022): renomeia o workspace. `updated_at` muda pelo gatilho `set_updated_at`
 * (BE-002) e a política `write_ws` só deixa o owner atualizar a linha.
 */
export async function renameWorkspace(
  tx: Tx,
  workspaceId: string,
  name: string,
): Promise<WorkspaceRow | undefined> {
  const { rows } = await tx.query<WorkspaceRow>(
    `UPDATE workspaces SET name = $2 WHERE id = $1
     RETURNING id, name, currency::text AS currency`,
    [workspaceId, name],
  );
  return rows[0];
}
