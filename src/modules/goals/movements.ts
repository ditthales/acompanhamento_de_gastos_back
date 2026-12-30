// Aportes e retiradas de uma reserva (BE-125) e ajustes do saldo (BE-215).
import type { Tx } from '../../db/tx.js';
import { decodeCursor, encodeCursor } from '../../lib/cursor.js';
import { businessRule, notFound } from '../../lib/errors.js';
import { assertCycleWritable } from '../cycles/guard.js';
import { findCycleContaining } from '../cycles/repository.js';
import { todayForUser } from '../settlements/repository.js';
import {
  countMovements as countMovementRows,
  deleteMovement as deleteMovementRow,
  findGoal,
  findGoalForUpdate,
  findMovement,
  insertMovement,
  listMovements as listMovementRows,
  missingContribution,
  type MovementRow,
} from './repository.js';
import type {
  CreateMovementInput,
  CreateMovementResultBody,
  GoalBody,
  ListMovementsInput,
  MovementBody,
  MovementListBody,
} from './schemas.js';
import { getGoal } from './service.js';

export function toMovement(row: MovementRow): MovementBody {
  return {
    id: row.id,
    goal_id: row.goal_id,
    kind: row.kind,
    cycle_id: row.cycle_id,
    amount_cents: row.amount_cents,
    occurred_on: row.occurred_on,
    notes: row.notes,
    created_at: row.created_at.toISOString(),
  };
}

/** O saldo não pode ficar negativo; `balance_cents` diz quanto há hoje. */
function assertBalance(balanceCents: number, changeCents: number, field?: string): void {
  if (changeCents < 0 && balanceCents + changeCents < 0) {
    throw businessRule('insufficient_goal_balance', {
      ...(field ? { field } : {}),
      balance_cents: balanceCents,
    });
  }
}

/**
 * `POST {ws}/goals/{id}/movements`: aporte (+) ou retirada (−). Com `fulfill_plan`, aporta o que
 * falta do planejado no ciclo; nada faltando: `422 nothing_to_contribute`. Sem `cycle_id`, vale o
 * ciclo que contém a data.
 *
 * A reserva fica travada do cálculo do saldo até o fim da transação, então duas retiradas ao mesmo
 * tempo não deixam o saldo negativo.
 */
export async function createMovement(
  tx: Tx,
  workspaceId: string,
  goalId: string,
  input: CreateMovementInput,
): Promise<CreateMovementResultBody> {
  const goal = await findGoalForUpdate(tx, workspaceId, goalId);
  if (!goal) throw notFound();
  if (goal.archived_at) throw businessRule('archived_reference', { field: 'goal_id' });

  const occurredOn = input.occurred_on ?? (await todayForUser(tx));
  const cycleId = input.cycle_id ?? (await findCycleContaining(tx, workspaceId, occurredOn))?.id;
  if (!cycleId) throw businessRule('no_cycle_for_date', { field: 'occurred_on' });
  await assertCycleWritable(tx, workspaceId, cycleId);

  const amount =
    input.amount_cents ?? (await missingContribution(tx, workspaceId, goalId, cycleId));
  if (amount === 0) throw businessRule('nothing_to_contribute', { field: 'fulfill_plan' });
  assertBalance(goal.balance_cents, amount, 'amount_cents');

  const id = await insertMovement(tx, workspaceId, {
    id: input.id,
    goal_id: goalId,
    kind: 'transfer',
    cycle_id: cycleId,
    amount_cents: amount,
    occurred_on: occurredOn,
    notes: input.notes ?? null,
  });
  return {
    movement: toMovement((await findMovement(tx, workspaceId, id))!),
    goal: await getGoal(tx, workspaceId, goalId),
  };
}

/**
 * `PUT {ws}/goals/{id}/balance` (BE-215): informa quanto há na reserva agora. A diferença para o saldo
 * calculado vira um ajuste com a data de hoje, fora de qualquer ciclo; sem diferença, nada é gravado.
 */
export async function setBalance(
  tx: Tx,
  workspaceId: string,
  goalId: string,
  balanceCents: number,
): Promise<GoalBody> {
  const goal = await findGoalForUpdate(tx, workspaceId, goalId);
  if (!goal) throw notFound();
  if (goal.archived_at) throw businessRule('archived_reference', { field: 'goal_id' });
  if (balanceCents !== goal.balance_cents) {
    await insertMovement(tx, workspaceId, {
      id: undefined,
      goal_id: goalId,
      kind: 'adjustment',
      cycle_id: null,
      amount_cents: balanceCents - goal.balance_cents,
      occurred_on: await todayForUser(tx),
      notes: null,
    });
  }
  return getGoal(tx, workspaceId, goalId);
}

/** `GET {ws}/goals/{id}/movements`: uma página, do mais recente para o mais antigo. */
export async function listMovements(
  tx: Tx,
  workspaceId: string,
  goalId: string,
  query: ListMovementsInput,
): Promise<MovementListBody> {
  const cursor = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
  if (!(await findGoal(tx, workspaceId, goalId))) throw notFound();
  const rows = await listMovementRows(tx, workspaceId, goalId, query.limit, cursor);
  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  return {
    items: page.map(toMovement),
    next_cursor:
      rows.length > query.limit && last
        ? encodeCursor({ o: last.occurred_on, c: last.created_at_text, i: last.id })
        : null,
  };
}

/** Quantos movimentos a reserva tem, em todas as páginas. */
export const countMovements = (tx: Tx, workspaceId: string, goalId: string): Promise<number> =>
  countMovementRows(tx, workspaceId, goalId);

/**
 * `DELETE {ws}/goal-movements/{id}`: apaga de vez um movimento lançado errado, também de reserva
 * arquivada. O ajuste não tem ciclo, então nenhum o trava. Apagar o que deixaria o saldo negativo: `422 insufficient_goal_balance`.
 */
export async function deleteMovement(tx: Tx, workspaceId: string, id: string): Promise<void> {
  const found = await findMovement(tx, workspaceId, id);
  if (!found) throw notFound();
  const goal = (await findGoalForUpdate(tx, workspaceId, found.goal_id))!;
  // Outra exclusão do mesmo movimento pode ter terminado enquanto esta esperava a trava.
  const row = await findMovement(tx, workspaceId, id);
  if (!row) throw notFound();
  if (row.cycle_id) await assertCycleWritable(tx, workspaceId, row.cycle_id);
  assertBalance(goal.balance_cents, -row.amount_cents);
  await deleteMovementRow(tx, workspaceId, id);
}
