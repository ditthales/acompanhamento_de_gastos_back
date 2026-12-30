import { describe, expect, it } from 'vitest';
import { expectedDate, suggestedContribution } from '../../src/modules/goals/forecast.js';
import { planContributions } from '../../src/modules/goals/plan.js';

describe('expectedDate (BE-124)', () => {
  it.each([
    ['2026-12-01', 18, '2028-06-01'],
    ['2026-12-01', 1, '2027-01-01'],
    ['2026-12-01', 0, null], // já chegou
    ['2026-12-01', null, null], // sem aporte mensal
    ['9999-11-01', 1, '9999-12-01'],
    ['9999-11-01', 2, null],
    ['2026-12-01', 1_000_000_000_000, null],
  ])('%s + %s meses = %s', (base, months, expected) => {
    expect(expectedDate(base, months)).toBe(expected);
  });
});

describe('suggestedContribution (BE-124)', () => {
  it.each([
    ['distante: 18 meses', '2028-06-30', 900000, 50000],
    ['arredonda para cima', '2027-03-01', 100000, 33334],
    ['mês que vem', '2027-01-15', 900000, 900000],
    ['neste mês: tudo o que falta', '2026-12-31', 900000, 900000],
    ['já passada', '2026-11-30', 900000, null],
    ['sem data', null, 900000, null],
    ['sem alvo', '2028-06-01', null, null],
    ['alvo atingido', '2028-06-01', 0, 0],
    ['alvo atingido e data passada', '2026-01-01', 0, 0],
  ])('%s', (_name, target, remaining, expected) => {
    expect(suggestedContribution('2026-12-01', target, remaining)).toBe(expected);
  });
});

describe('planContributions (BE-124)', () => {
  it.each([
    ['o aporte mensal em cada ciclo', 50000, 900000, [0, 0], [50000, 50000]],
    ['não passa do que falta', 50000, 70000, [0, 0, 0], [50000, 20000, 0]],
    ['conta o que já foi aportado no ciclo', 50000, 900000, [20000, 0], [50000, 50000]],
    ['último aporte com parte já feita', 50000, 10000, [20000, 0], [30000, 0]],
    ['nunca menor que o já aportado', 50000, 900000, [80000, 0], [80000, 50000]],
    ['alvo atingido', 50000, 0, [30000, 0], [30000, 0]],
    ['sem aporte mensal', 0, 900000, [0, 1000], [0, 1000]],
    ['sem alvo, o aporte inteiro', 50000, null, [0, 80000, 0], [50000, 80000, 50000]],
    ['sem ciclos', 50000, 900000, [], []],
  ])('%s', (_name, monthly, remaining, deposited, expected) => {
    expect(planContributions(monthly, remaining, deposited)).toEqual(expected);
  });
});
