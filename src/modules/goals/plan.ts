// Aporte planejado de cada reserva em cada ciclo (`goal_cycle_plans`).
import type { Tx } from '../../db/tx.js';
import { businessRule, notFound } from '../../lib/errors.js';
import { writableCycle } from '../cycles/agreement.js';
import {
  deleteOpenPlans,
  findCyclePlan,
  findGoalForUpdate,
  insertCyclePlans,
  listOpenCycleDeposits,
  upsertPlan,
  type GoalRow,
} from './repository.js';
import type { GoalPlanBody, PutGoalPlanInput } from './schemas.js';

/**
 * Planejado de cada ciclo não fechado, em ordem de mês: o aporte mensal, sem passar do que falta
 * para o alvo, já descontado o que os ciclos anteriores ainda vão aportar. Nunca menor que o já
 * aportado no ciclo. `remainingCents` é o que falta hoje, com esses aportes já contados no saldo;
 * `null`, sem alvo, não limita.
 */
export function planContributions(
  monthlyCents: number,
  remainingCents: number | null,
  depositedCents: readonly number[],
): number[] {
  let left = remainingCents ?? Infinity;
  return depositedCents.map((deposited) => {
    const planned = Math.max(deposited, Math.min(monthlyCents, deposited + left));
    left -= planned - deposited;
    return planned;
  });
}

/**
 * Grava (ou ajusta) o planejado da reserva em todos os ciclos não fechados. Quem chama trava antes
 * as mudanças de estado dos ciclos (`lockCycleTransitions`), para nenhum fechar no meio.
 */
export async function applyGoalToOpenCycles(
  tx: Tx,
  workspaceId: string,
  goal: GoalRow,
): Promise<void> {
  const cycles = await listOpenCycleDeposits(tx, workspaceId, goal.id);
  const planned = planContributions(
    goal.monthly_contribution_cents,
    goal.remaining_cents,
    cycles.map((c) => c.deposited_cents),
  );
  await deleteOpenPlans(tx, workspaceId, goal.id);
  for (const [i, cycle] of cycles.entries()) {
    if (planned[i]! > 0) await upsertPlan(tx, workspaceId, goal.id, cycle.id, planned[i]!);
  }
}

/**
 * Aporte de cada reserva ativa no ciclo recém-criado (BE-126); devolve quantas entraram. Roda com
 * as mudanças de estado dos ciclos travadas (`lockCycleTransitions`), como em `createCycle`.
 */
export async function applyGoalPlans(
  tx: Tx,
  { wsId, cycleId }: { wsId: string; cycleId: string },
): Promise<number> {
  return insertCyclePlans(tx, wsId, cycleId);
}

/**
 * `PUT {ws}/cycles/{id}/goals/{goalId}/plan` (BE-126): muda o planejado só daquele ciclo; os
 * outros ficam como estão. Vale qualquer valor a partir de 0, mesmo acima do que falta.
 */
export async function putGoalPlan(
  tx: Tx,
  workspaceId: string,
  cycleId: string,
  goalId: string,
  input: PutGoalPlanInput,
): Promise<GoalPlanBody> {
  const goal = await findGoalForUpdate(tx, workspaceId, goalId);
  if (!goal) throw notFound();
  await writableCycle(tx, workspaceId, cycleId);
  if (goal.archived_at) throw businessRule('archived_reference', { field: 'goal_id' });
  await upsertPlan(tx, workspaceId, goalId, cycleId, input.planned_cents);
  const plan = await findCyclePlan(tx, workspaceId, goalId, cycleId);
  return {
    goal_id: goalId,
    cycle_id: cycleId,
    ...plan,
    pending_cents: Math.max(plan.planned_cents - plan.deposited_cents, 0),
  };
}
