import { describe, expect, it } from 'vitest';
import { planStatus } from '../../src/modules/installments/status.js';

describe('planStatus (BE-080)', () => {
  // 10x de R$ 280,63 com a 1ª em 2026-07: em dez/26 está na 6ª.
  const plan = {
    installment_amount_cents: 28063,
    first_installment_amount_cents: null,
    installments_count: 10,
    first_reference_month: '2026-07-01',
    cancelled_at: null,
  };

  it('ativo: parcela atual, restantes depois dela e saldo', () => {
    expect(planStatus(plan, '2026-12-01', 1)).toEqual({
      reference_month: '2026-12-01',
      state: 'active',
      current_number: 6,
      remaining: 4,
      outstanding_cents: 112252,
      my_ratio: 1,
      my_installment_cents: 28063,
      my_outstanding_cents: 112252,
      responsibility: 'mine',
    });
  });

  it('última parcela: restantes 0, ainda ativo', () => {
    expect(planStatus(plan, '2027-04-01', 1)).toMatchObject({
      state: 'active',
      current_number: 10,
      remaining: 0,
      outstanding_cents: 0,
    });
  });

  it('antes da 1ª: not_started, deve tudo', () => {
    expect(planStatus(plan, '2026-06-01', 1)).toMatchObject({
      state: 'not_started',
      current_number: null,
      remaining: 10,
      outstanding_cents: 280630,
    });
  });

  it('primeira com valor próprio: conta no saldo só enquanto está por vir (BE-130)', () => {
    const uneven = { ...plan, first_installment_amount_cents: 30000 };
    expect(planStatus(uneven, '2026-06-01', 1).outstanding_cents).toBe(30000 + 9 * 28063);
    expect(planStatus(uneven, '2026-07-01', 0.5)).toMatchObject({
      current_number: 1,
      outstanding_cents: 9 * 28063,
      my_installment_cents: 15000,
    });
    expect(planStatus(uneven, '2026-12-01', 1)).toMatchObject({
      outstanding_cents: 4 * 28063,
      my_installment_cents: 28063,
    });
    expect(planStatus(uneven, '2027-04-01', 1).outstanding_cents).toBe(0);
  });

  it('depois da última: finished, não deve nada', () => {
    expect(planStatus(plan, '2027-05-01', 1)).toMatchObject({
      state: 'finished',
      current_number: null,
      remaining: 0,
      outstanding_cents: 0,
    });
  });

  it('cancelado: cancelled, não deve nada, mesmo no meio do intervalo', () => {
    expect(planStatus({ ...plan, cancelled_at: new Date() }, '2026-12-01', 1)).toMatchObject({
      state: 'cancelled',
      current_number: null,
      remaining: 0,
      outstanding_cents: 0,
    });
  });

  it('proporção 0,6: arredonda a minha parte; 0 é "others"', () => {
    expect(planStatus(plan, '2026-12-01', 0.6)).toMatchObject({
      my_installment_cents: 16838,
      my_outstanding_cents: 67351,
      responsibility: 'shared',
    });
    expect(planStatus(plan, '2026-12-01', 0)).toMatchObject({
      my_installment_cents: 0,
      my_outstanding_cents: 0,
      responsibility: 'others',
    });
  });
});
