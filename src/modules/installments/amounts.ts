// Valores das parcelas (BE-130): a soma das parcelas é sempre igual ao total da compra. Funções
// puras, cobertas por `test/unit/installment-amounts.test.ts`.
import { businessRule } from '../../lib/errors.js';

/** Os valores do plano. `first_installment_amount_cents` nulo = igual às outras. */
export interface PlanAmounts {
  installment_amount_cents: number;
  first_installment_amount_cents: number | null;
}

/**
 * Divide o total em `count` parcelas: cada uma leva `total ÷ count` para baixo, e a primeira leva
 * também a diferença. R$ 100,00 em 3x = 33,34 + 33,33 + 33,33.
 */
export function splitTotal(total: number, count: number): PlanAmounts {
  if (total < count) throw businessRule('total_too_small', { field: 'total_amount_cents' });
  const amount = Math.floor(total / count);
  return withFirst(amount, total - amount * (count - 1));
}

/** Valor da parcela `n` (a partir de 1). */
export const amountOf = (plan: PlanAmounts, n: number | null): number =>
  n === 1
    ? (plan.first_installment_amount_cents ?? plan.installment_amount_cents)
    : plan.installment_amount_cents;

/** Soma das `count` parcelas do plano. */
export const sumOf = (plan: PlanAmounts, count: number): number =>
  amountOf(plan, 1) + (count - 1) * plan.installment_amount_cents;

/** A primeira igual às outras é gravada como nula. */
const withFirst = (amount: number, first: number): PlanAmounts => ({
  installment_amount_cents: amount,
  first_installment_amount_cents: first === amount ? null : first,
});

export interface AmountsInput {
  count: number;
  total?: number | undefined;
  /** Valor das parcelas (da segunda em diante, quando a primeira é diferente). */
  installment?: number | undefined;
  first?: number | undefined;
}

export type ResolvedAmounts = PlanAmounts & { total_amount_cents: number | null };

/**
 * Valores do plano a partir do que foi informado:
 *
 * - Só o total: `splitTotal`.
 * - Total e primeira: as outras dividem o resto em partes iguais; se não der,
 *   `422 installments_do_not_match_total`, com a sugestão mais próxima.
 * - Parcela e primeira: o total é a soma.
 * - Só a parcela: todas iguais, sem total.
 * - Total e parcela (com ou sem a primeira): precisam bater, senão o mesmo `422`.
 */
export function resolveAmounts({
  count,
  total,
  installment,
  first,
}: AmountsInput): ResolvedAmounts {
  if (total === undefined) {
    if (installment === undefined) {
      throw businessRule('amount_required', { field: 'installment_amount_cents' });
    }
    if (first === undefined) {
      return { ...withFirst(installment, installment), total_amount_cents: null };
    }
    // Com uma parcela só, a primeira é a única.
    const amounts = withFirst(count === 1 ? first : installment, first);
    return { ...amounts, total_amount_cents: sumOf(amounts, count) };
  }

  const split = splitTotal(total, count);
  let amounts = split;
  if (installment !== undefined) {
    // Sem a primeira, vale a divisão do total ou todas iguais.
    amounts =
      first === undefined && installment === split.installment_amount_cents
        ? split
        : withFirst(installment, first ?? installment);
  } else if (first !== undefined) {
    amounts = withFirst(count === 1 ? first : Math.floor((total - first) / (count - 1)), first);
  }

  if (amounts.installment_amount_cents < 1 || sumOf(amounts, count) !== total) {
    throw businessRule('installments_do_not_match_total', {
      field: first === undefined ? 'installment_amount_cents' : 'first_installment_amount_cents',
      suggestion: suggest(total, count, first, split),
    });
  }
  return { ...amounts, total_amount_cents: total };
}

/** Valores que somam o total, com a primeira o mais perto possível da informada. */
function suggest(total: number, count: number, first: number | undefined, split: PlanAmounts) {
  let amounts = split;
  if (first !== undefined && count > 1) {
    const rest = count - 1;
    const amount = Math.min(
      Math.max(1, Math.round((total - first) / rest)),
      Math.floor((total - 1) / rest),
    );
    amounts = withFirst(amount, total - amount * rest);
  }
  return {
    first_installment_amount_cents: amountOf(amounts, 1),
    installment_amount_cents: amounts.installment_amount_cents,
  };
}
