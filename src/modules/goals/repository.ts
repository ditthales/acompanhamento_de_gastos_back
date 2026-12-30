// Só SQL. Funções pequenas, nomeadas pelo que fazem.
import { buildPatch } from '../../db/patch.js';
import type { Tx } from '../../db/tx.js';
import type { PageCursor } from '../../lib/cursor.js';
import type { IsoDate } from '../../lib/dates.js';

/** Reserva com o saldo calculado (view `goal_status`). */
export interface GoalRow {
  id: string;
  name: string;
  /** `null`: sem alvo (D-054), e então `target_date`, `remaining_cents` e `months_left` também. */
  target_cents: number | null;
  initial_balance_cents: number;
  monthly_contribution_cents: number;
  target_date: IsoDate | null;
  color: string | null;
  notes: string | null;
  balance_cents: number;
  remaining_cents: number | null;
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
  target_cents: number | null;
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

/** `transfer`: aporte ou retirada (BE-125). `adjustment`: ajuste do saldo, sem ciclo (BE-215). */
export type MovementKind = 'transfer' | 'adjustment';

export interface MovementRow {
  id: string;
  goal_id: string;
  kind: MovementKind;
  cycle_id: string | null;
  amount_cents: number;
  occurred_on: IsoDate;
  notes: string | null;
  created_at: Date;
  /** `created_at` com microssegundos, para o cursor. */
  created_at_text: string;
}

const MOVEMENT_COLUMNS = `id, goal_id, kind, cycle_id, amount_cents, occurred_on, notes, created_at,
       to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_text`;

/** Um movimento do workspace, ou `undefined`. */
export async function findMovement(
  tx: Tx,
  workspaceId: string,
  id: string,
): Promise<MovementRow | undefined> {
  const { rows } = await tx.query<MovementRow>(
    `SELECT ${MOVEMENT_COLUMNS} FROM goal_movements WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, id],
  );
  return rows[0];
}

/** Quanto falta aportar do planejado da reserva no ciclo; 0 sem planejado ou já aportado. */
export async function missingContribution(
  tx: Tx,
  workspaceId: string,
  goalId: string,
  cycleId: string,
): Promise<number> {
  const { rows } = await tx.query<{ missing: number }>(
    `SELECT GREATEST(planned_cents - deposited_cents, 0) AS missing
       FROM goal_cycle_totals
      WHERE workspace_id = $1 AND goal_id = $2 AND cycle_id = $3`,
    [workspaceId, goalId, cycleId],
  );
  return rows[0]?.missing ?? 0;
}

export interface InsertMovementFields {
  id: string | undefined;
  goal_id: string;
  kind: MovementKind;
  cycle_id: string | null;
  amount_cents: number;
  occurred_on: IsoDate;
  notes: string | null;
}

/** Grava o movimento e devolve o `id`. `id` repetido lança `goal_movements_pkey`. */
export async function insertMovement(
  tx: Tx,
  workspaceId: string,
  m: InsertMovementFields,
): Promise<string> {
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO goal_movements (id, workspace_id, goal_id, kind, cycle_id, amount_cents,
                                 occurred_on, notes)
     VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6, $7, $8)
     RETURNING id`,
    [
      m.id ?? null,
      workspaceId,
      m.goal_id,
      m.kind,
      m.cycle_id,
      m.amount_cents,
      m.occurred_on,
      m.notes,
    ],
  );
  return rows[0]!.id;
}

/**
 * Uma página de movimentos da reserva em `(occurred_on, created_at, id) DESC`, depois do `cursor`.
 * Busca `limit + 1` linhas: a sobra diz se há próxima página.
 */
export async function listMovements(
  tx: Tx,
  workspaceId: string,
  goalId: string,
  limit: number,
  cursor?: PageCursor,
): Promise<MovementRow[]> {
  const { rows } = await tx.query<MovementRow>(
    `SELECT ${MOVEMENT_COLUMNS}
       FROM goal_movements
      WHERE workspace_id = $1 AND goal_id = $2
        AND ($3::date IS NULL
             OR (occurred_on, created_at, id) < ($3::date, $4::timestamptz, $5::uuid))
      ORDER BY occurred_on DESC, created_at DESC, id DESC
      LIMIT $6`,
    [workspaceId, goalId, cursor?.o ?? null, cursor?.c ?? null, cursor?.i ?? null, limit + 1],
  );
  return rows;
}

/** Quantos movimentos a reserva tem ao todo. */
export async function countMovements(tx: Tx, workspaceId: string, goalId: string): Promise<number> {
  const { rows } = await tx.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM goal_movements WHERE workspace_id = $1 AND goal_id = $2',
    [workspaceId, goalId],
  );
  return rows[0]!.n;
}

/** Exclusão definitiva do movimento. */
export async function deleteMovement(tx: Tx, workspaceId: string, id: string): Promise<void> {
  await tx.query('DELETE FROM goal_movements WHERE workspace_id = $1 AND id = $2', [
    workspaceId,
    id,
  ]);
}

/**
 * Grava o planejado de todas as reservas no ciclo recém-criado e devolve quantas entraram. Só as
 * não arquivadas, com aporte e com o alvo não atingido. O planejado é o aporte mensal, sem passar
 * do que falta para o alvo menos o que os outros ciclos não fechados ainda vão aportar. Sem alvo, é o
 * aporte inteiro: `LEAST` ignora o `null`.
 */
export async function insertCyclePlans(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
): Promise<number> {
  const { rowCount } = await tx.query(
    `INSERT INTO goal_cycle_plans (workspace_id, goal_id, cycle_id, planned_cents)
     SELECT g.workspace_id, g.id, $2, LEAST(g.monthly_contribution_cents, g.remaining_cents - o.cents)
       FROM goal_status g
       LEFT JOIN (SELECT t.goal_id, SUM(GREATEST(t.planned_cents - t.deposited_cents, 0)) AS cents
                    FROM goal_cycle_totals t
                    JOIN cycles c ON c.workspace_id = t.workspace_id AND c.id = t.cycle_id
                   WHERE t.workspace_id = $1 AND c.status <> 'closed' AND c.id <> $2
                   GROUP BY t.goal_id) x ON x.goal_id = g.id
       CROSS JOIN LATERAL (SELECT COALESCE(x.cents, 0) AS cents) o
      WHERE g.workspace_id = $1 AND g.archived_at IS NULL
        AND g.monthly_contribution_cents > 0 AND (g.target_cents IS NULL OR g.remaining_cents > o.cents)
     ON CONFLICT (goal_id, cycle_id) DO NOTHING`,
    [workspaceId, cycleId],
  );
  return rowCount ?? 0;
}

/** Planejado e aportado da reserva no ciclo; zeros sem nenhum dos dois. */
export async function findCyclePlan(
  tx: Tx,
  workspaceId: string,
  goalId: string,
  cycleId: string,
): Promise<{ planned_cents: number; deposited_cents: number }> {
  const { rows } = await tx.query<{ planned_cents: number; deposited_cents: number }>(
    `SELECT planned_cents, deposited_cents FROM goal_cycle_totals
      WHERE workspace_id = $1 AND goal_id = $2 AND cycle_id = $3`,
    [workspaceId, goalId, cycleId],
  );
  return rows[0] ?? { planned_cents: 0, deposited_cents: 0 };
}
