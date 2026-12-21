// Regras de negócio. Recebe o `tx` da transação e chama o repositório.
import type { Tx } from '../../db/tx.js';
import { addMonths, monthsBetween, type IsoDate } from '../../lib/dates.js';
import { businessRule } from '../../lib/errors.js';
import { currentReferenceMonth } from '../cycles/repository.js';
import { validateRefs } from '../transactions/refs.js';
import { findPlan, insertPlan, type PlanRow } from './repository.js';
import type {
  CreateInstallmentPlanInput,
  CreateInstallmentPlanResultBody,
  InstallmentPlanBody,
} from './schemas.js';
import { syncInstallments } from './sync.js';

type PlanStatusBody = InstallmentPlanBody['status'];

/**
 * Situação do plano no mês de referência, com a mesma conta de `installment_status()`:
 * `atual = meses(mês − primeira) + 1`, `restantes = total − atual`, `saldo = restantes × parcela`.
 * Fora do intervalo, `current_number` é nulo; `remaining` e `outstanding_cents` são 0, ou o total
 * em `not_started`. Cancelado não deve nada.
 */
export function planStatus(
  plan: Pick<
    PlanRow,
    'installment_amount_cents' | 'installments_count' | 'first_reference_month' | 'cancelled_at'
  >,
  referenceMonth: IsoDate,
  myRatio: number,
): PlanStatusBody {
  const amount = plan.installment_amount_cents;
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
  const outstanding = remaining * amount;

  return {
    reference_month: referenceMonth,
    state,
    current_number: currentNumber,
    remaining,
    outstanding_cents: outstanding,
    my_ratio: myRatio,
    my_installment_cents: Math.round(amount * myRatio),
    my_outstanding_cents: Math.round(outstanding * myRatio),
    responsibility: myRatio >= 1 ? 'mine' : myRatio <= 0 ? 'others' : 'shared',
  };
}

/** Linha do banco → objeto Plano, com a situação no mês de referência. */
export function toPlanBody(row: PlanRow, referenceMonth: IsoDate): InstallmentPlanBody {
  return {
    id: row.id,
    description: row.description,
    account_id: row.account_id,
    account_name: row.account_name,
    category_id: row.category_id,
    split_rule_id: row.split_rule_id,
    installment_amount_cents: row.installment_amount_cents,
    installments_count: row.installments_count,
    first_reference_month: row.first_reference_month,
    last_reference_month: addMonths(row.first_reference_month, row.installments_count - 1),
    total_amount_cents: row.total_amount_cents,
    purchase_date: row.purchase_date,
    cancelled_at: row.cancelled_at ? row.cancelled_at.toISOString() : null,
    status: planStatus(row, referenceMonth, Number(row.my_ratio)),
  };
}

/** Mês da parcela 1: o informado, ou o da compra antiga ("estou na 6ª em dez/26"). */
function resolveFirstMonth(input: CreateInstallmentPlanInput): IsoDate {
  if (
    input.current_installment !== undefined &&
    input.current_installment > input.installments_count
  ) {
    throw businessRule('current_out_of_range', { field: 'current_installment' });
  }
  if (input.first_reference_month) return input.first_reference_month;
  if (input.current_installment === undefined || !input.current_reference_month) {
    throw businessRule('start_required', { field: 'first_reference_month' });
  }
  return addMonths(input.current_reference_month, -(input.current_installment - 1));
}

/**
 * Registra o parcelamento (BE-081) e gera as parcelas nos ciclos que já existem e aceitam escrita
 * (BE-087). As demais nascem quando cada ciclo for criado (BE-052).
 */
export async function createPlan(
  tx: Tx,
  workspaceId: string,
  input: CreateInstallmentPlanInput,
): Promise<CreateInstallmentPlanResultBody> {
  const amount =
    input.installment_amount_cents ??
    (input.total_amount_cents !== undefined
      ? Math.round(input.total_amount_cents / input.installments_count)
      : undefined);
  if (amount === undefined) {
    throw businessRule('amount_required', { field: 'installment_amount_cents' });
  }
  const firstMonth = resolveFirstMonth(input);

  // A conta arquivada tem um `issue` próprio; as demais referências seguem BE-071.
  const refs = {
    type: 'expense' as const,
    account_id: input.account_id,
    category_id: input.category_id ?? null,
    counterparty_person_id: null,
    split_rule_id: input.split_rule_id ?? null,
  };
  const account = await validateRefs(
    tx,
    workspaceId,
    refs,
    new Set(['category_id', 'split_rule_id']),
  );
  if (account?.archived) throw businessRule('account_archived', { field: 'account_id' });

  const id = await insertPlan(tx, workspaceId, {
    id: input.id,
    description: input.description,
    account_id: input.account_id,
    category_id: refs.category_id,
    split_rule_id: refs.split_rule_id,
    installment_amount_cents: amount,
    installments_count: input.installments_count,
    first_reference_month: firstMonth,
    total_amount_cents: input.total_amount_cents ?? null,
    purchase_date: input.purchase_date ?? null,
  });
  const { created } = await syncInstallments(tx, { wsId: workspaceId, planId: id });

  const row = (await findPlan(tx, workspaceId, id))!;
  const month = await currentReferenceMonth(tx, workspaceId);
  return { plan: toPlanBody(row, month), generated_transactions: created };
}
