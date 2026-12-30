// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import type { Tx } from '../../db/tx.js';
import type { IsoDate } from '../../lib/dates.js';
import { businessRule, notFound } from '../../lib/errors.js';
import { lockCycleTransitions } from '../cycles/carryover.js';
import { currentReferenceMonth } from '../cycles/repository.js';
import { expectedDate, suggestedContribution } from './forecast.js';
import { applyGoalToOpenCycles } from './plan.js';
import {
  archiveGoal as archiveGoalRow,
  deleteOpenPlans,
  findGoal,
  findGoalForUpdate,
  insertGoal,
  listGoals as listGoalRows,
  updateGoal as updateGoalRow,
  type GoalRow,
} from './repository.js';
import type {
  CreateGoalInput,
  GoalBody,
  GoalListBody,
  ListGoalsInput,
  UpdateGoalInput,
} from './schemas.js';

/** Linha do banco → `Goal` da API. `month` é o do ciclo aberto (ou o corrente). */
function toGoal(row: GoalRow, month: IsoDate): GoalBody {
  return {
    ...row,
    expected_date: expectedDate(month, row.months_left),
    suggested_contribution_cents: suggestedContribution(
      month,
      row.target_date,
      row.remaining_cents,
    ),
    archived_at: row.archived_at ? row.archived_at.toISOString() : null,
  };
}

/** `GET {ws}/goals` (BE-124). */
export async function listGoals(
  tx: Tx,
  workspaceId: string,
  query: ListGoalsInput,
): Promise<GoalListBody> {
  const month = await currentReferenceMonth(tx, workspaceId);
  const rows = await listGoalRows(tx, workspaceId, query.include_archived);
  return { items: rows.map((r) => toGoal(r, month)) };
}

/** `GET {ws}/goals/{id}` (BE-124): a reserva, arquivada ou não. Inexistente: `404`. */
export async function getGoal(tx: Tx, workspaceId: string, goalId: string): Promise<GoalBody> {
  const row = await findGoal(tx, workspaceId, goalId);
  if (!row) throw notFound();
  return toGoal(row, await currentReferenceMonth(tx, workspaceId));
}

/**
 * `POST {ws}/goals` (BE-124): cria a reserva e, com `apply_to_open_cycles` (padrão), já põe o
 * aporte nos ciclos não fechados. Nome repetido entre as ativas: `409 DUPLICATE_NAME`.
 */
export async function createGoal(
  tx: Tx,
  workspaceId: string,
  input: CreateGoalInput,
): Promise<GoalBody> {
  if (input.apply_to_open_cycles) await lockCycleTransitions(tx, workspaceId);
  const id = await insertGoal(tx, workspaceId, {
    id: input.id,
    name: input.name,
    target_cents: input.target_cents,
    initial_balance_cents: input.initial_balance_cents,
    monthly_contribution_cents: input.monthly_contribution_cents,
    target_date: input.target_cents === null ? null : (input.target_date ?? null),
    color: input.color ?? null,
    notes: input.notes ?? null,
  });
  if (input.apply_to_open_cycles) {
    await applyGoalToOpenCycles(tx, workspaceId, (await findGoal(tx, workspaceId, id))!);
  }
  return getGoal(tx, workspaceId, id);
}

/**
 * `PATCH {ws}/goals/{id}` (BE-124): edita ou restaura (`archived: false`).
 *
 * Com `apply_to_open_cycles` (padrão), recalcula o planejado dos ciclos não fechados, mas só se
 * mudou algo que entra na conta (alvo, saldo inicial, aporte) ou se a reserva foi restaurada: trocar
 * o nome não desfaz o planejado que alguém ajustou num ciclo. Reserva arquivada não tem planejado.
 * Saldo inicial que deixaria o saldo negativo: `422 insufficient_goal_balance`.
 */
export async function updateGoal(
  tx: Tx,
  workspaceId: string,
  goalId: string,
  input: UpdateGoalInput,
): Promise<GoalBody> {
  const { archived, apply_to_open_cycles: apply, ...fields } = input;
  if (apply) await lockCycleTransitions(tx, workspaceId);
  const cur = await findGoalForUpdate(tx, workspaceId, goalId);
  if (!cur) throw notFound();

  const target = fields.target_cents === undefined ? cur.target_cents : fields.target_cents;
  await updateGoalRow(tx, workspaceId, goalId, {
    ...fields,
    // Sem alvo não há até quando chegar a ele.
    ...(target === null ? { target_date: null } : {}),
    archived_at: archived === false ? null : undefined,
  });
  const next = (await findGoal(tx, workspaceId, goalId))!;
  if (next.balance_cents < 0) {
    throw businessRule('insufficient_goal_balance', {
      field: 'initial_balance_cents',
      balance_cents: cur.balance_cents,
    });
  }

  const replan =
    next.target_cents !== cur.target_cents ||
    next.initial_balance_cents !== cur.initial_balance_cents ||
    next.monthly_contribution_cents !== cur.monthly_contribution_cents ||
    (cur.archived_at !== null && next.archived_at === null);
  if (apply && replan && !next.archived_at) await applyGoalToOpenCycles(tx, workspaceId, next);

  return toGoal(next, await currentReferenceMonth(tx, workspaceId));
}

/**
 * `DELETE {ws}/goals/{id}` (BE-124): arquiva. Os movimentos ficam. O planejado sai dos ciclos não
 * fechados, mesmo onde já houve aporte: o que faltava dele não pode mais ser aportado, e o item do
 * checklist fica quitado com o valor aportado. Já arquivada: nada muda.
 */
export async function archiveGoal(tx: Tx, workspaceId: string, goalId: string): Promise<void> {
  await lockCycleTransitions(tx, workspaceId);
  if (!(await findGoalForUpdate(tx, workspaceId, goalId))) throw notFound();
  await archiveGoalRow(tx, workspaceId, goalId);
  await deleteOpenPlans(tx, workspaceId, goalId);
}
