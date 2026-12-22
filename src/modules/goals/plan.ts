// Aporte planejado de cada reserva em cada ciclo (`goal_cycle_plans`).
import type { Tx } from '../../db/tx.js';
import { deleteOpenPlans, listOpenCycleDeposits, upsertPlan, type GoalRow } from './repository.js';

/**
 * Planejado de cada ciclo não fechado, em ordem de mês: o aporte mensal, sem passar do que falta
 * para o alvo, já descontado o que os ciclos anteriores ainda vão aportar. Nunca menor que o já
 * aportado no ciclo. `remainingCents` é o que falta hoje, com esses aportes já contados no saldo.
 */
export function planContributions(
  monthlyCents: number,
  remainingCents: number,
  depositedCents: readonly number[],
): number[] {
  let left = remainingCents;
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
