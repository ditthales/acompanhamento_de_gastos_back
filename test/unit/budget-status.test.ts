import { describe, expect, it } from 'vitest';
import { budgetUsage } from '../../src/modules/budgets/status.js';

describe('budgetUsage (BE-122)', () => {
  it.each([
    // [limite, gasto, resta, percent, status]
    [60000, 0, 60000, 0, 'ok'],
    [60000, 47999, 12001, 0.8, 'ok'], // 79,998%: o percent arredonda, a situação não
    [60000, 48000, 12000, 0.8, 'near'],
    [60000, 52000, 8000, 0.867, 'near'],
    [60000, 60000, 0, 1, 'near'],
    [60000, 60001, -1, 1, 'over'],
    [60000, 90000, -30000, 1.5, 'over'],
    [60000, -500, 60500, 0, 'ok'],
    [0, 0, 0, 0, 'ok'],
    [0, 1, -1, 1, 'over'],
    [0, -500, 500, 0, 'ok'],
  ])('limite %i, gasto %i', (limit, spent, remaining_cents, percent, status) => {
    expect(budgetUsage(limit, spent)).toEqual({ remaining_cents, percent, status });
  });
});
