import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeAccount,
  makeCycle,
  makeInstallmentPlan,
  makePerson,
  makeRegisteredUser,
  makeSplitRule,
  makeUser,
} from '../../helpers/factories.js';

interface Item {
  account_id: string;
  account_name: string;
  kind: string;
  plans_count: number;
  outstanding_cents: number;
  monthly_cents: number;
  my_outstanding_cents: number;
}

interface Body {
  reference_month: string;
  items: Item[];
}

interface ErrorBody {
  error: { code: string; details?: { field?: string; issue: string }[] };
}

describe('GET {ws}/installments/by-account (BE-086)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /**
   * Ciclo dez-26 aberto. Inter (cartão) com 3 planos ativos em dez; Nu empréstimo com 1. Regra
   * "100% Mãe".
   */
  const setup = async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    await makeCycle(ws, { start_date: '2026-12-05', end_date: '2027-01-04', status: 'open' });
    const inter = await makeAccount(ws, { name: 'Inter', kind: 'credit_card', closing_day: 3 });
    const loan = await makeAccount(ws, { name: 'Nu empréstimo', kind: 'loan', due_day: 15 });
    const mae = await makePerson(ws, { name: 'Mãe' });
    const soMae = await makeSplitRule(ws, {
      method: 'percent',
      participants: [{ person_id: mae.id, percent: 100 }],
    });
    const plan = (account: string, count: number, amount: number, first: string, rule?: string) =>
      makeInstallmentPlan(ws, {
        account_id: account,
        installments_count: count,
        installment_amount_cents: amount,
        first_reference_month: first,
        split_rule_id: rule ?? null,
      });
    // Inter: 6/10 de 10000 (faltam 4), 1/3 de 5000 (faltam 2), 2/4 de 3000 da Mãe (faltam 2).
    await plan(inter.id, 10, 10000, '2026-07-01');
    await plan(inter.id, 3, 5000, '2026-12-01');
    await plan(inter.id, 4, 3000, '2026-11-01', soMae.id);
    // Nu empréstimo: 1/24 de 35000 (faltam 23).
    await plan(loan.id, 24, 35000, '2026-12-01');
    return { ana, ws, inter, loan, plan };
  };

  const get = async (user: { id: string }, wsId: string, query = '') =>
    app.inject({
      method: 'GET',
      url: `/v1/workspaces/${wsId}/installments/by-account${query}`,
      headers: await login(user),
    });

  it('agrupa por conta, do maior saldo ao menor; "100% Mãe" fora da minha parte', async () => {
    const s = await setup();

    const res = await get(s.ana, s.ws.id);

    expect(res.statusCode).toBe(200);
    expect(res.json<Body>()).toEqual({
      reference_month: '2026-12-01',
      items: [
        {
          account_id: s.loan.id,
          account_name: 'Nu empréstimo',
          kind: 'loan',
          person_id: null,
          person_name: null,
          plans_count: 1,
          outstanding_cents: 23 * 35000,
          monthly_cents: 35000,
          my_outstanding_cents: 23 * 35000,
        },
        {
          account_id: s.inter.id,
          account_name: 'Inter',
          kind: 'credit_card',
          person_id: null,
          person_name: null,
          plans_count: 3,
          outstanding_cents: 40000 + 10000 + 6000,
          monthly_cents: 18000,
          my_outstanding_cents: 40000 + 10000,
        },
      ],
    });
  });

  it('max_remaining=2 conta só os planos com até 2 parcelas restantes', async () => {
    const s = await setup();

    const body = (await get(s.ana, s.ws.id, '?max_remaining=2')).json<Body>();

    expect(body.items).toEqual([
      expect.objectContaining({
        account_id: s.inter.id,
        plans_count: 2,
        outstanding_cents: 16000,
        monthly_cents: 8000,
        my_outstanding_cents: 10000,
      }),
    ]);
  });

  it('max_remaining=0 pega só quem está na última parcela', async () => {
    const s = await setup();
    await s.plan(s.inter.id, 6, 7000, '2026-07-01'); // 6/6 em dez

    const body = (await get(s.ana, s.ws.id, '?max_remaining=0')).json<Body>();

    expect(body.items).toEqual([
      expect.objectContaining({ plans_count: 1, outstanding_cents: 0, monthly_cents: 7000 }),
    ]);
  });

  it('planos terminados, não iniciados e cancelados no mês não entram', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    await makeCycle(ws, { start_date: '2026-12-05', end_date: '2027-01-04', status: 'open' });
    const inter = await makeAccount(ws, { name: 'Inter', kind: 'credit_card', closing_day: 3 });
    await makeInstallmentPlan(ws, {
      account_id: inter.id,
      installments_count: 2,
      first_reference_month: '2026-01-01',
    });
    await makeInstallmentPlan(ws, { account_id: inter.id, first_reference_month: '2027-01-01' });
    await makeInstallmentPlan(ws, {
      account_id: inter.id,
      first_reference_month: '2026-12-01',
      cancelled: true,
    });

    expect((await get(ana, ws.id)).json<Body>().items).toEqual([]);
  });

  it('month escolhe a "foto"', async () => {
    const s = await setup();

    const body = (await get(s.ana, s.ws.id, '?month=2027-02-01')).json<Body>();

    // Em fev-27: Inter 8/10 (faltam 2) e 4/4 da Mãe (faltam 0); o 3x terminou em fev (faltam 0).
    expect(body.reference_month).toBe('2027-02-01');
    expect(body.items.find((i) => i.account_id === s.inter.id)).toMatchObject({
      plans_count: 3,
      outstanding_cents: 20000,
    });
  });

  it('sem max_remaining, a soma bate com o saldo devedor total de GET installment-plans', async () => {
    const s = await setup();

    const byAccount = (await get(s.ana, s.ws.id)).json<Body>();
    const plans = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${s.ws.id}/installment-plans`,
      headers: await login(s.ana),
    });

    const sum = (k: 'outstanding_cents' | 'my_outstanding_cents' | 'monthly_cents') =>
      byAccount.items.reduce((acc, i) => acc + i[k], 0);
    const totals = plans.json<{ totals: Record<string, number> }>().totals;
    expect(sum('outstanding_cents')).toBe(totals.outstanding_cents);
    expect(sum('my_outstanding_cents')).toBe(totals.my_outstanding_cents);
    expect(sum('monthly_cents')).toBe(totals.monthly_cents);
  });

  it('não soma planos de outro workspace', async () => {
    const ana = await makeRegisteredUser();
    const other = await makeRegisteredUser();
    const card = await makeAccount({ id: other.workspaceId }, { name: 'Alheio' });
    await makeInstallmentPlan(
      { id: other.workspaceId },
      { account_id: card.id, first_reference_month: '2026-12-01' },
    );

    expect((await get(ana, ana.workspaceId, '?month=2026-12-01')).json<Body>().items).toEqual([]);
  });

  it.each([
    ['max_remaining negativo', '?max_remaining=-1', 'max_remaining'],
    ['max_remaining não inteiro', '?max_remaining=1.5', 'max_remaining'],
    ['month fora do dia 1', '?month=2026-12-02', 'month'],
  ])('%s → 400', async (_name, query, field) => {
    const ana = await makeRegisteredUser();

    const res = await get(ana, ana.workspaceId, query);

    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().error.details?.map((d) => d.field)).toContain(field);
  });

  it('viewer lê; sem acesso ao workspace → 404', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const viewer = await makeUser();
    const stranger = await makeUser();
    await addMember(ws, viewer, 'viewer');

    expect((await get(viewer, ws.id)).statusCode).toBe(200);
    const denied = await get(stranger, ws.id);
    expect(denied.statusCode).toBe(404);
    expect(denied.json<ErrorBody>().error.code).toBe('WORKSPACE_NOT_FOUND');
  });

  it('usa o ciclo aberto como mês padrão', async () => {
    const s = await setup();
    await asOwner(`UPDATE cycles SET status = 'planned' WHERE workspace_id = $1`, [s.ws.id]);
    await makeCycle(s.ws, { start_date: '2027-01-05', end_date: '2027-02-04', status: 'open' });

    expect((await get(s.ana, s.ws.id)).json<Body>().reference_month).toBe('2027-01-01');
  });
});
