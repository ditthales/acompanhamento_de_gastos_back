import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import {
  makeAccount,
  makeCycle,
  makeInstallmentPlan,
  makePerson,
  makeRegisteredUser,
  makeSplitRule,
} from '../../helpers/factories.js';

interface Plan {
  id: string;
  installment_amount_cents: number;
  first_installment_amount_cents: number | null;
  total_amount_cents: number | null;
  status: { outstanding_cents: number; my_installment_cents: number };
}

interface Result {
  plan: Plan;
  updated: number;
}

interface ErrorBody {
  error: { code: string; details: Record<string, unknown>[] };
}

describe('Primeira parcela com valor próprio (BE-130)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /** Ciclos dez-26 (aberto), jan-27 e fev-27; cartão Inter; regra "Casal" (eu 60%, Parceira 40%). */
  const setup = async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const dec = await makeCycle(ws, {
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      status: 'open',
    });
    const jan = await makeCycle(ws, { start_date: '2027-01-05', end_date: '2027-02-04' });
    const feb = await makeCycle(ws, { start_date: '2027-02-05', end_date: '2027-03-04' });
    const inter = await makeAccount(ws, { name: 'Inter', kind: 'credit_card', closing_day: 3 });
    const parceira = await makePerson(ws, { name: 'Parceira' });
    const me = (
      await asOwner<{ id: string }>('SELECT id FROM people WHERE workspace_id = $1 AND is_self', [
        ws.id,
      ])
    ).rows[0]!;
    const casal = await makeSplitRule(ws, {
      method: 'percent',
      participants: [
        { person_id: me.id, percent: 60 },
        { person_id: parceira.id, percent: 40 },
      ],
    });
    const headers = await login(ana);
    const call = async (method: 'GET' | 'POST' | 'PATCH', path: string, payload?: object) =>
      app.inject({
        method,
        url: `/v1/workspaces/${ws.id}/${path}`,
        headers,
        ...(payload ? { payload } : {}),
      });
    const create = async (body: object) => {
      const res = await call('POST', 'installment-plans', {
        description: 'Sofá',
        account_id: inter.id,
        installments_count: 3,
        first_reference_month: '2026-12-01',
        ...body,
      });
      expect(res.statusCode).toBe(201);
      return res.json<Result>().plan;
    };
    return { ws, dec, jan, feb, inter, casal, call, create };
  };

  const amounts = async (planId: string) =>
    (
      await asOwner<{ amount_cents: number }>(
        `SELECT amount_cents FROM transactions
          WHERE installment_plan_id = $1 AND deleted_at IS NULL ORDER BY installment_number`,
        [planId],
      )
    ).rows.map((r) => r.amount_cents);

  it('R$ 100,00 em 3x: gera 33,34 + 33,33 + 33,33, com as partes de cada valor', async () => {
    const s = await setup();

    const plan = await s.create({ total_amount_cents: 10000, split_rule_id: s.casal.id });

    expect(plan).toMatchObject({
      installment_amount_cents: 3333,
      first_installment_amount_cents: 3334,
      total_amount_cents: 10000,
      status: { outstanding_cents: 6666, my_installment_cents: 2000 },
    });
    expect(await amounts(plan.id)).toEqual([3334, 3333, 3333]);
    const { rows } = await asOwner<{ amount_cents: number }>(
      `SELECT sh.amount_cents FROM transaction_shares sh JOIN transactions t ON t.id = sh.transaction_id
        WHERE t.installment_plan_id = $1 ORDER BY t.installment_number`,
      [plan.id],
    );
    expect(rows.map((r) => r.amount_cents)).toEqual([1334, 1333, 1333]);
  });

  it('primeira informada: as outras dividem o resto, ou 422 com a sugestão', async () => {
    const s = await setup();

    const plan = await s.create({
      total_amount_cents: 10000,
      first_installment_amount_cents: 5000,
    });
    expect(await amounts(plan.id)).toEqual([5000, 2500, 2500]);

    const res = await s.call('POST', 'installment-plans', {
      description: 'Mesa',
      account_id: s.inter.id,
      installments_count: 3,
      first_reference_month: '2026-12-01',
      total_amount_cents: 10000,
      first_installment_amount_cents: 5001,
    });
    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error).toMatchObject({
      code: 'BUSINESS_RULE',
      details: [
        {
          field: 'first_installment_amount_cents',
          issue: 'installments_do_not_match_total',
          suggestion: { first_installment_amount_cents: 5000, installment_amount_cents: 2500 },
        },
      ],
    });
  });

  it('total menor que 1 centavo por parcela: 422 total_too_small', async () => {
    const s = await setup();
    const res = await s.call('POST', 'installment-plans', {
      description: 'Bala',
      account_id: s.inter.id,
      installments_count: 3,
      first_reference_month: '2026-12-01',
      total_amount_cents: 2,
    });
    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error.details).toEqual([
      { field: 'total_amount_cents', issue: 'total_too_small' },
    ]);
  });

  it('saldo antes da primeira é o total; lista, credores e projeção usam a primeira no mês dela', async () => {
    const s = await setup();
    const plan = await s.create({ total_amount_cents: 10000 });

    const before = await s.call('GET', `installment-plans/${plan.id}?month=2026-11-01`);
    expect(before.json<Plan>().status).toMatchObject({
      state: 'not_started',
      outstanding_cents: 10000,
    });

    const monthly = async (month: string) => {
      const list = await s.call('GET', `installment-plans?month=${month}`);
      const byAccount = await s.call('GET', `installments/by-account?month=${month}`);
      const { totals } = list.json<{ totals: Record<string, unknown> }>();
      const [account] = byAccount.json<{ items: Record<string, unknown>[] }>().items;
      expect(account).toMatchObject({
        monthly_cents: totals.monthly_cents,
        outstanding_cents: totals.outstanding_cents,
      });
      return [totals.monthly_cents, totals.my_monthly_cents, totals.outstanding_cents];
    };
    expect(await monthly('2026-12-01')).toEqual([3334, 3334, 6666]);
    expect(await monthly('2027-01-01')).toEqual([3333, 3333, 3333]);
    expect(await monthly('2027-02-01')).toEqual([3333, 3333, 0]);

    const projection = await s.call('GET', 'installments/projection?from=2026-11-01&months=5');
    const items = projection.json<{ items: { total_cents: number; ending_cents: number }[] }>()
      .items;
    expect(items.map((i) => i.total_cents)).toEqual([0, 3334, 3333, 3333, 0]);
    expect(items.map((i) => i.ending_cents)).toEqual([0, 0, 0, 3333, 0]);
  });

  it('plano de antes da mudança: nada muda ao editar outro campo', async () => {
    const s = await setup();
    const old = await makeInstallmentPlan(s.ws, {
      account_id: s.inter.id,
      first_reference_month: '2026-12-01',
      installments_count: 3,
      installment_amount_cents: 3333,
      total_amount_cents: 10000,
    });

    const res = await s.call('PATCH', `installment-plans/${old.id}`, { description: 'Estante' });

    expect(res.json<Result>().plan).toMatchObject({
      installment_amount_cents: 3333,
      first_installment_amount_cents: null,
      total_amount_cents: 10000,
    });
    expect(await amounts(old.id)).toEqual([3333, 3333, 3333]);
  });

  it('PATCH de total e de quantidade com um ciclo fechado no meio: a parcela fechada fica', async () => {
    const s = await setup();
    const plan = await s.create({ total_amount_cents: 10000 });
    // Fecha jan-27, que tem a 2ª parcela.
    await asOwner(`UPDATE cycles SET status = 'closed', closed_at = now() WHERE id = $1`, [
      s.jan.id,
    ]);

    const total = await s.call('PATCH', `installment-plans/${plan.id}`, {
      total_amount_cents: 20000,
    });
    expect(total.json<Result>()).toMatchObject({
      updated: 2,
      plan: { installment_amount_cents: 6666, first_installment_amount_cents: 6668 },
    });
    expect(await amounts(plan.id)).toEqual([6668, 3333, 6666]);

    // Só a quantidade: as parcelas mantêm o valor e o total acompanha.
    const count = await s.call('PATCH', `installment-plans/${plan.id}`, { installments_count: 4 });
    expect(count.json<Result>()).toMatchObject({
      updated: 0,
      plan: {
        installment_amount_cents: 6666,
        first_installment_amount_cents: 6668,
        total_amount_cents: 26666,
      },
    });

    const both = await s.call('PATCH', `installment-plans/${plan.id}`, {
      installments_count: 3,
      total_amount_cents: 10000,
    });
    expect(both.json<Result>().plan).toMatchObject({
      installment_amount_cents: 3333,
      first_installment_amount_cents: 3334,
    });
    expect(await amounts(plan.id)).toEqual([3334, 3333, 3333]);
  });

  it('PATCH da primeira e da parcela mantém o total igual à soma', async () => {
    const s = await setup();
    const plan = await s.create({ total_amount_cents: 10000 });
    const patch = async (body: object) =>
      (await s.call('PATCH', `installment-plans/${plan.id}`, body)).json<Result>().plan;

    expect(await patch({ first_installment_amount_cents: 4000 })).toMatchObject({
      installment_amount_cents: 3000,
      first_installment_amount_cents: 4000,
      total_amount_cents: 10000,
    });
    expect(await patch({ installment_amount_cents: 3500 })).toMatchObject({
      installment_amount_cents: 3500,
      first_installment_amount_cents: null,
      total_amount_cents: 10500,
    });
    // Sem total, a primeira muda sozinha e o total passa a ser a soma.
    await patch({ total_amount_cents: null });
    expect(await patch({ first_installment_amount_cents: 4000 })).toMatchObject({
      installment_amount_cents: 3500,
      first_installment_amount_cents: 4000,
      total_amount_cents: 11000,
    });
    expect(await amounts(plan.id)).toEqual([4000, 3500, 3500]);
  });
});
