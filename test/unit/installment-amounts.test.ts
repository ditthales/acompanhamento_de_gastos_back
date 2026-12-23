import { describe, expect, it } from 'vitest';
import { ApiError } from '../../src/lib/errors.js';
import {
  amountOf,
  resolveAmounts,
  splitTotal,
  sumOf,
  type AmountsInput,
} from '../../src/modules/installments/amounts.js';

const failure = (input: AmountsInput) => {
  try {
    resolveAmounts(input);
  } catch (e) {
    return (e as ApiError).details?.[0];
  }
  return undefined;
};

describe('splitTotal (BE-130)', () => {
  it('a primeira leva a diferença; divisão exata não tem primeira diferente', () => {
    expect(splitTotal(10000, 3)).toEqual({
      installment_amount_cents: 3333,
      first_installment_amount_cents: 3334,
    });
    expect(splitTotal(336751, 12)).toEqual({
      installment_amount_cents: 28062,
      first_installment_amount_cents: 28069,
    });
    expect(splitTotal(12000, 3)).toEqual({
      installment_amount_cents: 4000,
      first_installment_amount_cents: null,
    });
  });

  it('para qualquer total e quantidade, a soma é o total e toda parcela é positiva', () => {
    const wrong: string[] = [];
    for (let total = 1; total <= 5000; total++) {
      for (let count = 1; count <= Math.min(48, total); count++) {
        const plan = splitTotal(total, count);
        let sum = 0;
        for (let n = 1; n <= count; n++) sum += amountOf(plan, n);
        if (sum !== total || sumOf(plan, count) !== total || plan.installment_amount_cents < 1) {
          wrong.push(`${total} em ${count}x`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it('menos de 1 centavo por parcela: total_too_small', () => {
    expect(failure({ count: 48, total: 47 })).toEqual({
      field: 'total_amount_cents',
      issue: 'total_too_small',
    });
  });
});

describe('resolveAmounts (BE-130)', () => {
  it('total e primeira: as outras dividem o resto', () => {
    expect(resolveAmounts({ count: 3, total: 10000, first: 4000 })).toEqual({
      installment_amount_cents: 3000,
      first_installment_amount_cents: 4000,
      total_amount_cents: 10000,
    });
  });

  it('resto que não divide: erro com a sugestão mais próxima, que soma o total', () => {
    const detail = failure({ count: 4, total: 10000, first: 3000 });
    expect(detail).toEqual({
      field: 'first_installment_amount_cents',
      issue: 'installments_do_not_match_total',
      suggestion: { first_installment_amount_cents: 3001, installment_amount_cents: 2333 },
    });
  });

  it('a sugestão sempre é aceita quando enviada de volta', () => {
    for (let total = 2; total <= 60; total++) {
      for (let count = 2; count <= Math.min(12, total); count++) {
        for (let first = 1; first <= total + 3; first++) {
          const suggestion = failure({ count, total, first })?.suggestion as
            | { first_installment_amount_cents: number; installment_amount_cents: number }
            | undefined;
          if (!suggestion) continue;
          const back = resolveAmounts({
            count,
            total,
            first: suggestion.first_installment_amount_cents,
            installment: suggestion.installment_amount_cents,
          });
          expect(sumOf(back, count)).toBe(total);
        }
      }
    }
  });

  it('primeira igual ou maior que o total: erro', () => {
    expect(failure({ count: 2, total: 100, first: 100 })).toMatchObject({
      issue: 'installments_do_not_match_total',
      suggestion: { first_installment_amount_cents: 99, installment_amount_cents: 1 },
    });
  });

  it('parcela e primeira: o total é calculado; só a parcela: todas iguais, sem total', () => {
    expect(resolveAmounts({ count: 3, installment: 3000, first: 4000 })).toEqual({
      installment_amount_cents: 3000,
      first_installment_amount_cents: 4000,
      total_amount_cents: 10000,
    });
    expect(resolveAmounts({ count: 3, installment: 3000 })).toEqual({
      installment_amount_cents: 3000,
      first_installment_amount_cents: null,
      total_amount_cents: null,
    });
  });

  it('total e parcela precisam bater', () => {
    const split = {
      installment_amount_cents: 3333,
      first_installment_amount_cents: 3334,
      total_amount_cents: 10000,
    };
    expect(resolveAmounts({ count: 3, total: 10000, installment: 3333, first: 3334 })).toEqual(
      split,
    );
    expect(resolveAmounts({ count: 3, total: 10000, installment: 3333 })).toEqual(split);
    expect(failure({ count: 3, total: 10000, installment: 4000 })).toEqual({
      field: 'installment_amount_cents',
      issue: 'installments_do_not_match_total',
      suggestion: { first_installment_amount_cents: 3334, installment_amount_cents: 3333 },
    });
  });

  it('uma parcela só: a primeira é a única', () => {
    const only = { installment_amount_cents: 500, first_installment_amount_cents: null };
    expect(resolveAmounts({ count: 1, total: 500 })).toMatchObject(only);
    expect(resolveAmounts({ count: 1, total: 500, first: 500 })).toMatchObject(only);
    expect(resolveAmounts({ count: 1, installment: 300, first: 500 })).toMatchObject(only);
    expect(failure({ count: 1, total: 500, first: 400 })).toMatchObject({
      issue: 'installments_do_not_match_total',
      suggestion: { first_installment_amount_cents: 500, installment_amount_cents: 500 },
    });
  });
});
