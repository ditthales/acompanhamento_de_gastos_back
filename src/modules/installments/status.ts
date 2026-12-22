// Situação de um parcelamento num mês de referência (BE-080 a BE-082). Função pura, coberta por
// `test/unit/plan-status.test.ts`; para planos ativos, bate com `installment_status()` do banco.
import { monthsBetween, type IsoDate } from '../../lib/dates.js';
import { amountOf, sumOf } from './amounts.js';
import type { PlanRow } from './repository.js';
import type { InstallmentPlanBody } from './schemas.js';

export type PlanStatusBody = InstallmentPlanBody['status'];

/**
 * Situação do plano no mês de referência, com a mesma conta de `installment_status()`:
 * `atual = meses(mês − primeira) + 1`, `restantes = total − atual`, `saldo = restantes × parcela`.
 * Fora do intervalo, `current_number` é nulo; `remaining` e `outstanding_cents` são 0, ou o total
 * (com o valor próprio da primeira, BE-130) em `not_started`. Cancelado não deve nada.
 */
export function planStatus(
  plan: Pick<
    PlanRow,
    | 'installment_amount_cents'
    | 'first_installment_amount_cents'
    | 'installments_count'
    | 'first_reference_month'
    | 'cancelled_at'
  >,
  referenceMonth: IsoDate,
  myRatio: number,
): PlanStatusBody {
  const count = plan.installments_count;
  const current = monthsBetween(referenceMonth, plan.first_reference_month) + 1;

  let state: PlanStatusBody['state'];
  let currentNumber: number | null = null;
  let remaining = 0;
  if (plan.cancelled_at) {
    state = 'cancelled';
  } else if (current < 1) {
    state = 'not_started';
    remaining = count;
  } else if (current > count) {
    state = 'finished';
  } else {
    state = 'active';
    currentNumber = current;
    remaining = count - current;
  }
  // A primeira só entra no saldo enquanto ainda está por vir.
  const outstanding =
    state === 'not_started' ? sumOf(plan, count) : remaining * plan.installment_amount_cents;

  return {
    reference_month: referenceMonth,
    state,
    current_number: currentNumber,
    remaining,
    outstanding_cents: outstanding,
    my_ratio: myRatio,
    my_installment_cents: Math.round(amountOf(plan, currentNumber) * myRatio),
    my_outstanding_cents: Math.round(outstanding * myRatio),
    responsibility: myRatio >= 1 ? 'mine' : myRatio <= 0 ? 'others' : 'shared',
  };
}
