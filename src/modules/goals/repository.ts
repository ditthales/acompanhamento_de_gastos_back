// Só SQL. Funções pequenas, nomeadas pelo que fazem.
import { buildPatch } from '../../db/patch.js';
import type { Tx } from '../../db/tx.js';
import type { IsoDate } from '../../lib/dates.js';

/** Reserva com o saldo calculado (view `goal_status`). */
export interface GoalRow {
  id: string;
  name: string;
  target_cents: number;
  initial_balance_cents: number;
  monthly_contribution_cents: number;
  target_date: IsoDate | null;
  color: string | null;
  notes: string | null;
  balance_cents: number;
  remaining_cents: number;
  months_left: number | null;
  archived_at: Date | null;
}

const GOAL_COLUMNS = `id, name, target_cents, initial_balance_cents, monthly_contribution_cents,
       target_date, color, notes, balance_cents, remaining_cents, months_left, archived_at`;

/** Reservas do workspace, por nome. */
export async function listGoals(
  tx: Tx,
  workspaceId: string,
  includeArchived: boolean,
): Promise<GoalRow[]> {
  const { rows } = await tx.query<GoalRow>(
    `SELECT ${GOAL_COLUMNS} FROM goal_status
      WHERE workspace_id = $1 AND ($2::boolean OR archived_at IS NULL)
      ORDER BY lower(name), id`,
    [workspaceId, includeArchived],
  );
  return rows;
}

/** Uma reserva do workspace, arquivada ou não. */
export async function findGoal(
  tx: Tx,
  workspaceId: string,
  goalId: string,
): Promise<GoalRow | undefined> {
  const { rows } = await tx.query<GoalRow>(
    `SELECT ${GOAL_COLUMNS} FROM goal_status WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, goalId],
  );
  return rows[0];
}

/**
 * Trava a reserva até o fim da transação e só então a lê: o saldo lido já conta o que outra
 * transação gravou enquanto esta esperava. `undefined` se não existe no workspace.
 */
export async function findGoalForUpdate(
  tx: Tx,
  workspaceId: string,
  goalId: string,
): Promise<GoalRow | undefined> {
  await tx.query('SELECT 1 FROM goals WHERE workspace_id = $1 AND id = $2 FOR UPDATE', [
    workspaceId,
    goalId,
  ]);
  return findGoal(tx, workspaceId, goalId);
}

export interface InsertGoalFields {
  id: string | undefined;
  name: string;
  target_cents: number;
  initial_balance_cents: number;
  monthly_contribution_cents: number;
  target_date: IsoDate | null;
  color: string | null;
  notes: string | null;
}

/** Grava a reserva e devolve o `id`. Nome repetido entre as ativas lança `goals_name_per_ws`. */
export async function insertGoal(
  tx: Tx,
  workspaceId: string,
  f: InsertGoalFields,
): Promise<string> {
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO goals (id, workspace_id, name, target_cents, initial_balance_cents,
                        monthly_contribution_cents, target_date, color, notes)
     VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING id`,
    [
      f.id ?? null,
      workspaceId,
      f.name,
      f.target_cents,
      f.initial_balance_cents,
      f.monthly_contribution_cents,
      f.target_date,
      f.color,
      f.notes,
    ],
  );
  return rows[0]!.id;
}

/** Colunas que o `PATCH` pode mudar. `archived_at: null` restaura. */
export type UpdateGoalFields = {
  [K in Exclude<keyof InsertGoalFields, 'id'>]?: InsertGoalFields[K] | undefined;
} & { archived_at?: null | undefined };

/** Atualiza só as colunas enviadas. */
export async function updateGoal(
  tx: Tx,
  workspaceId: string,
  goalId: string,
  fields: UpdateGoalFields,
): Promise<void> {
  const patch = buildPatch({ ...fields }, 3);
  if (!patch) return;
  await tx.query(`UPDATE goals SET ${patch.set} WHERE workspace_id = $1 AND id = $2`, [
    workspaceId,
    goalId,
    ...patch.values,
  ]);
}

/** Arquiva a reserva; já arquivada, mantém a data original. */
export async function archiveGoal(tx: Tx, workspaceId: string, goalId: string): Promise<void> {
  await tx.query(
    `UPDATE goals SET archived_at = now()
      WHERE workspace_id = $1 AND id = $2 AND archived_at IS NULL`,
    [workspaceId, goalId],
  );
}

/** Ciclos não fechados, em ordem de mês, e quanto já foi aportado na reserva em cada um. */
export async function listOpenCycleDeposits(
  tx: Tx,
  workspaceId: string,
  goalId: string,
): Promise<{ id: string; deposited_cents: number }[]> {
  const { rows } = await tx.query<{ id: string; deposited_cents: number }>(
    `SELECT c.id, COALESCE(g.deposited_cents, 0) AS deposited_cents
       FROM cycles c
       LEFT JOIN goal_cycle_totals g
              ON g.workspace_id = c.workspace_id AND g.cycle_id = c.id AND g.goal_id = $2
      WHERE c.workspace_id = $1 AND c.status <> 'closed'
      ORDER BY c.reference_month`,
    [workspaceId, goalId],
  );
  return rows;
}

/** Grava o planejado da reserva no ciclo, criando ou trocando. */
export async function upsertPlan(
  tx: Tx,
  workspaceId: string,
  goalId: string,
  cycleId: string,
  plannedCents: number,
): Promise<void> {
  await tx.query(
    `INSERT INTO goal_cycle_plans (workspace_id, goal_id, cycle_id, planned_cents)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (goal_id, cycle_id) DO UPDATE SET planned_cents = EXCLUDED.planned_cents`,
    [workspaceId, goalId, cycleId, plannedCents],
  );
}

/** Apaga o planejado da reserva nos ciclos não fechados. Os aportes já feitos ficam. */
export async function deleteOpenPlans(tx: Tx, workspaceId: string, goalId: string): Promise<void> {
  await tx.query(
    `DELETE FROM goal_cycle_plans p
      USING cycles c
      WHERE p.workspace_id = $1 AND p.goal_id = $2
        AND c.workspace_id = p.workspace_id AND c.id = p.cycle_id AND c.status <> 'closed'`,
    [workspaceId, goalId],
  );
}
