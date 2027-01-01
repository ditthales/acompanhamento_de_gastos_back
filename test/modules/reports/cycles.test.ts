import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, asOwnerUnguarded, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeCategory,
  makeCycle,
  makePerson,
  makeTransaction,
  makeUser,
  makeWorkspace,
} from '../../helpers/factories.js';

interface Comparison {
  share: string;
  cycles: {
    id: string;
    label: string;
    reference_month: string;
    status: string;
    income_cents: number;
    expense_cents: number;
    net_cents: number;
  }[];
  categories: {
    category_id: string | null;
    name: string;
    color: string | null;
    values_cents: number[];
    total_cents: number;
    average_cents: number;
  }[];
}

describe('GET {ws}/reports/cycles (BE-161)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const request = async (user: { id: string }, path: string) =>
    app.inject({ method: 'GET', url: `/v1/workspaces/${path}`, headers: await login(user) });

  /**
   * set-26 (fechado), nov-26 (fechado), dez-26 (atual) e jan-27 (planejado); outubro não tem ciclo.
   * Transporte > Gasolina e Uber, Mercado e um lançamento sem categoria. A Gasolina de nov é dividida
   * com a Bia (100,00 de 300,00).
   */
  const setup = async () => {
    const user = await makeUser();
    const ws = await makeWorkspace(user);
    const cycle = (month: string, end: string, status: 'closed' | 'open' | 'planned') =>
      makeCycle(ws, { start_date: `${month}-01`, end_date: `${month}-${end}`, status });
    const sep = await cycle('2026-09', '30', 'closed');
    const nov = await cycle('2026-11', '30', 'closed');
    const dec = await cycle('2026-12', '31', 'open');
    const jan = await cycle('2027-01', '31', 'planned');
    const transport = await makeCategory(ws, { name: 'Transporte', color: '#6FA8DC' });
    const fuel = await makeCategory(ws, { name: 'Gasolina', parent_id: transport.id });
    const uber = await makeCategory(ws, {
      name: 'Uber',
      parent_id: transport.id,
      color: '#000000',
    });
    const market = await makeCategory(ws, { name: 'Mercado', color: '#C27BA0' });

    const add = (
      c: typeof nov,
      amount_cents: number,
      category_id: string | null,
      type: 'expense' | 'income' = 'expense',
    ) => makeTransaction(ws, { cycle: c, amount_cents, category_id, type });
    await add(nov, 900000, null, 'income');
    const shared = await add(nov, 30000, fuel.id);
    await add(nov, 5000, uber.id);
    await add(dec, 950000, null, 'income');
    await add(dec, 10000, fuel.id);
    await add(dec, 40001, market.id);
    await add(dec, -1000, market.id);
    await add(dec, 1200, null);
    await add(jan, 60000, market.id);
    const bia = await makePerson(ws, { name: 'Bia' });
    await asOwnerUnguarded(
      `INSERT INTO transaction_shares (workspace_id, transaction_id, person_id, amount_cents)
       VALUES ($1, $2, $3, 10000)`,
      [ws.id, shared.id, bia.id],
    );
    const get = async (query = '') => {
      const res = await request(user, `${ws.id}/reports/cycles${query}`);
      expect(res.statusCode, res.body).toBe(200);
      return res.json<Comparison>();
    };
    return { user, ws, sep, nov, dec, jan, transport, fuel, uber, market, get };
  };

  const months = (r: Comparison) => r.cycles.map((c) => c.reference_month.slice(0, 7));
  const values = (r: Comparison) =>
    Object.fromEntries(r.categories.map((c) => [c.name, c.values_cents]));

  it('sem query: os já começados, do mais antigo para o mais novo, com a minha parte', async () => {
    const s = await setup();
    const res = await s.get();
    expect(res.share).toBe('mine');
    expect(res.cycles).toEqual([
      {
        id: s.sep.id,
        label: '2026-09',
        reference_month: '2026-09-01',
        status: 'closed',
        income_cents: 0,
        expense_cents: 0,
        net_cents: 0,
      },
      {
        id: s.nov.id,
        label: '2026-11',
        reference_month: '2026-11-01',
        status: 'closed',
        income_cents: 900000,
        expense_cents: 25000,
        net_cents: 875000,
      },
      {
        id: s.dec.id,
        label: '2026-12',
        reference_month: '2026-12-01',
        status: 'open',
        income_cents: 950000,
        expense_cents: 50201,
        net_cents: 899799,
      },
    ]);
    // Mercado só aparece em dezembro; Gasolina herda a cor de Transporte.
    expect(res.categories).toEqual([
      {
        category_id: s.market.id,
        name: 'Mercado',
        color: '#C27BA0',
        values_cents: [0, 0, 39001],
        total_cents: 39001,
        average_cents: 13000,
      },
      {
        category_id: s.fuel.id,
        name: 'Gasolina',
        color: '#6FA8DC',
        values_cents: [0, 20000, 10000],
        total_cents: 30000,
        average_cents: 10000,
      },
      {
        category_id: s.uber.id,
        name: 'Uber',
        color: '#000000',
        values_cents: [0, 5000, 0],
        total_cents: 5000,
        average_cents: 1667,
      },
      {
        category_id: null,
        name: 'Sem categoria',
        color: null,
        values_cents: [0, 0, 1200],
        total_cents: 1200,
        average_cents: 400,
      },
    ]);
  });

  it('last, from e to; mês sem ciclo não aparece', async () => {
    const s = await setup();
    expect(months(await s.get('?last=2'))).toEqual(['2026-11', '2026-12']);
    expect(months(await s.get('?last=24'))).toEqual(['2026-09', '2026-11', '2026-12']);
    expect(months(await s.get('?from=2026-10-01&to=2026-11-01'))).toEqual(['2026-11']);
    expect(await s.get('?from=2020-01-01&to=2020-06-01')).toEqual({
      share: 'mine',
      cycles: [],
      categories: [],
    });
  });

  it.each([
    ['from=2026-12-01&to=2026-11-01', 'to'],
    ['from=2026-11-01', 'to'],
    ['to=2026-11-01', 'from'],
    ['from=2026-11-01&to=2026-12-01&last=3', 'last'],
    ['from=2024-12-01&to=2026-12-01', 'to'],
    ['from=2026-11-15&to=2026-12-01', 'from'],
    ['last=0', 'last'],
    ['last=25', 'last'],
    ['share=nossa', 'share'],
  ])('%s: 400', async (query, field) => {
    const s = await setup();
    const res = await request(s.user, `${s.ws.id}/reports/cycles?${query}`);
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json<{ error: { details: { field: string }[] } }>().error.details[0]!.field).toBe(
      field,
    );
  });

  it('ciclo planejado entra com from e to, mas não na média', async () => {
    const s = await setup();
    const res = await s.get('?from=2026-12-01&to=2027-01-01');
    expect(res.categories[0]).toMatchObject({
      name: 'Mercado',
      values_cents: [39001, 60000],
      total_cents: 99001,
      average_cents: 39001,
    });
    const planned = await s.get('?from=2027-01-01&to=2027-01-01');
    expect(planned.categories[0]).toMatchObject({ total_cents: 60000, average_cents: 0 });
  });

  it('group_by=parent soma as filhas na categoria-pai', async () => {
    const s = await setup();
    const res = await s.get('?group_by=parent&last=2');
    expect(values(res)).toEqual({
      Transporte: [25000, 10000],
      Mercado: [0, 39001],
      'Sem categoria': [0, 1200],
    });
  });

  it('share=total usa o valor cheio', async () => {
    const s = await setup();
    const res = await s.get('?share=total&last=2');
    expect(res.cycles[0]).toMatchObject({ expense_cents: 35000, net_cents: 865000 });
    expect(values(res)).toMatchObject({ Gasolina: [30000, 10000] });
  });

  it('cada valor bate com category-totals do ciclo', async () => {
    const s = await setup();
    for (const share of ['mine', 'total']) {
      for (const group of ['category', 'parent']) {
        const query = `share=${share}&group_by=${group}`;
        const compared = await s.get(`?from=2026-09-01&to=2027-01-01&${query}`);
        for (const [i, cycle] of compared.cycles.entries()) {
          const res = await request(
            s.user,
            `${s.ws.id}/cycles/${cycle.id}/category-totals?${query}`,
          );
          const totals = res.json<{
            total_cents: number;
            items: { name: string; amount_cents: number; my_amount_cents: number }[];
          }>();
          expect(cycle.expense_cents).toBe(totals.total_cents);
          expect(
            Object.fromEntries(
              compared.categories
                .filter((c) => c.values_cents[i] !== 0)
                .map((c) => [c.name, c.values_cents[i]]),
            ),
          ).toEqual(
            Object.fromEntries(
              totals.items.map((t) => [
                t.name,
                share === 'mine' ? t.my_amount_cents : t.amount_cents,
              ]),
            ),
          );
        }
      }
    }
  });

  it('viewer pode ler; quem não é do espaço recebe 404', async () => {
    const s = await setup();
    const viewer = await makeUser();
    await addMember(s.ws, viewer, 'viewer');
    expect((await request(viewer, `${s.ws.id}/reports/cycles`)).statusCode).toBe(200);
    expect((await request(await makeUser(), `${s.ws.id}/reports/cycles`)).statusCode).toBe(404);
  });

  it('24 ciclos com 100 lançamentos cada: até 300 ms', async () => {
    const user = await makeUser();
    const ws = await makeWorkspace(user);
    const category = await makeCategory(ws);
    await asOwner(
      `INSERT INTO cycles (workspace_id, label, reference_month, start_date, end_date)
       SELECT $1, to_char(m, 'YYYY-MM'), m::date, m::date, (m + interval '1 month -1 day')::date
         FROM generate_series('2017-01-01'::timestamp, '2026-12-01', '1 month') m`,
      [ws.id],
    );
    await asOwner(
      `INSERT INTO transactions (workspace_id, cycle_id, type, category_id, description,
                                 amount_cents, occurred_on)
       SELECT $1, c.id, 'expense', $2, 'Compra', 1000, c.start_date
         FROM cycles c, generate_series(1, 100)`,
      [ws.id, category.id],
    );
    await asOwner('ANALYZE transactions, cycles');
    const times: number[] = [];
    for (let i = 0; i < 3; i++) {
      const start = performance.now();
      const res = await request(
        user,
        `${ws.id}/reports/cycles?from=2025-01-01&to=2026-12-01&share=total`,
      );
      times.push(performance.now() - start);
      const body = res.json<Comparison>();
      expect(body.cycles).toHaveLength(24);
      expect(body.categories[0]!.total_cents).toBe(24 * 100 * 1000);
    }
    expect(Math.min(...times)).toBeLessThan(300);
  });
});
