import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeCategory,
  makeCycle,
  makePerson,
  makeTransaction,
  makeUser,
  makeWorkspace,
} from '../../helpers/factories.js';

interface Budgets {
  items: {
    category_id: string;
    name: string;
    spent_cents: number;
    percent: number;
    status: string;
    is_override: boolean;
  }[];
  totals: { limit_cents: number; spent_cents: number; remaining_cents: number };
}

describe('GET {ws}/cycles/{id}/budgets (BE-122)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const setup = async () => {
    const ana = await makeUser();
    const ws = await makeWorkspace(ana);
    const cycle = await makeCycle(ws, {
      start_date: '2026-11-05',
      end_date: '2026-12-04',
      status: 'open',
    });
    const transporte = await makeCategory(ws, { name: 'Transporte', code: 'T', color: '#F6B26B' });
    const gasolina = await makeCategory(ws, { name: 'Gasolina', parent_id: transporte.id });
    const uber = await makeCategory(ws, { name: 'Uber', parent_id: transporte.id });
    const comer = await makeCategory(ws, { name: 'Comer fora' });
    return { ana, ws, cycle, transporte, gasolina, uber, comer };
  };
  type Setup = Awaited<ReturnType<typeof setup>>;

  const get = async (s: Setup, path: string, user: { id: string } = s.ana) =>
    app.inject({
      method: 'GET',
      url: `/v1/workspaces/${s.ws.id}/cycles/${path}`,
      headers: await login(user),
    });

  const budgets = async (s: Setup) => {
    const res = await get(s, `${s.cycle.id}/budgets`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json<Budgets>();
  };

  const limit = (s: Setup, category: { id: string }, amount: number, cycle?: { id: string }) =>
    asOwner(
      `INSERT INTO budgets (workspace_id, category_id, cycle_id, amount_cents)
       VALUES ($1, $2, $3, $4)`,
      [s.ws.id, category.id, cycle?.id ?? null, amount],
    );

  const spend = (s: Setup, category: { id: string }, amount_cents: number) =>
    makeTransaction(s.ws, { cycle: s.cycle, category_id: category.id, amount_cents });

  it('devolve limite, gasto, resto e situação; o limite do ciclo vence o padrão', async () => {
    const s = await setup();
    await limit(s, s.transporte, 90000);
    await limit(s, s.transporte, 60000, s.cycle);
    await spend(s, s.gasolina, 40000);
    await spend(s, s.uber, 12000);

    expect(await budgets(s)).toEqual({
      items: [
        {
          category_id: s.transporte.id,
          name: 'Transporte',
          code: 'T',
          color: '#F6B26B',
          parent_id: null,
          limit_cents: 60000,
          is_override: true,
          spent_cents: 52000,
          remaining_cents: 8000,
          reserved_cents: 8000,
          is_closed: false,
          percent: 0.867,
          status: 'near',
        },
      ],
      totals: {
        limit_cents: 60000,
        spent_cents: 52000,
        remaining_cents: 8000,
        reserved_cents: 8000,
      },
    });
  });

  it('ordena por situação e, em cada uma, pelo maior percent', async () => {
    const s = await setup();
    for (const [name, spent] of [
      ['A 10%', 1000],
      ['B 100%', 10000],
      ['C 150%', 15000],
      ['D 80%', 8000],
      ['E 200%', 20000],
      ['F 79,99%', 7999],
    ] as const) {
      const category = await makeCategory(s.ws, { name });
      await limit(s, category, 10000);
      await spend(s, category, spent);
    }

    expect((await budgets(s)).items.map((i) => [i.name, i.status])).toEqual([
      ['E 200%', 'over'],
      ['C 150%', 'over'],
      ['B 100%', 'near'],
      ['D 80%', 'near'],
      ['F 79,99%', 'ok'],
      ['A 10%', 'ok'],
    ]);
  });

  it('limite 0: sem gasto está ok, com gasto passou', async () => {
    const s = await setup();
    await limit(s, s.comer, 0);
    await limit(s, s.uber, 0);
    await spend(s, s.uber, 700);

    expect((await budgets(s)).items).toMatchObject([
      { name: 'Uber', percent: 1, status: 'over', remaining_cents: -700 },
      { name: 'Comer fora', percent: 0, status: 'ok', remaining_cents: 0 },
    ]);
  });

  it('totais sem repetição: a filha só entra se o pai não tem limite', async () => {
    const s = await setup();
    await limit(s, s.gasolina, 40000);
    await limit(s, s.comer, 10000);
    await spend(s, s.gasolina, 30000);
    await spend(s, s.uber, 5000);
    await spend(s, s.comer, 12000);
    expect((await budgets(s)).totals).toEqual({
      limit_cents: 50000,
      spent_cents: 42000,
      remaining_cents: 8000,
      reserved_cents: 10000,
    });

    await limit(s, s.transporte, 60000);
    const body = await budgets(s);
    expect(body.items).toHaveLength(3);
    expect(body.totals).toEqual({
      limit_cents: 70000,
      spent_cents: 47000,
      remaining_cents: 23000,
      reserved_cents: 25000,
    });
  });

  it('estorno maior que o gasto: gasto negativo, percent 0', async () => {
    const s = await setup();
    await limit(s, s.comer, 10000);
    await spend(s, s.comer, 500);
    await spend(s, s.comer, -2000);

    expect((await budgets(s)).items).toMatchObject([
      { spent_cents: -1500, remaining_cents: 11500, percent: 0, status: 'ok' },
    ]);
  });

  it('o gasto bate com category-totals?share=mine', async () => {
    const s = await setup();
    const lais = await makePerson(s.ws);
    const all = [s.transporte, s.gasolina, s.uber, s.comer];
    for (const [i, category] of all.entries()) {
      await limit(s, category, 10000);
      const t = await spend(s, category, 1000 * (i + 1));
      await asOwner(
        `INSERT INTO transaction_shares (workspace_id, transaction_id, person_id, amount_cents)
         VALUES ($1, $2, $3, 333)`,
        [s.ws.id, t.id, lais.id],
      );
    }
    const spent = new Map((await budgets(s)).items.map((i) => [i.category_id, i.spent_cents]));
    const mine = async (query: string) => {
      const res = await get(s, `${s.cycle.id}/category-totals?share=mine${query}`);
      return new Map(
        res
          .json<{ items: { category_id: string; my_amount_cents: number }[] }>()
          .items.map((i) => [i.category_id, i.my_amount_cents]),
      );
    };

    const byCategory = await mine('');
    for (const c of [s.gasolina, s.uber, s.comer]) {
      expect(spent.get(c.id)).toBe(byCategory.get(c.id));
    }
    expect(spent.get(s.transporte.id)).toBe((await mine('&group_by=parent')).get(s.transporte.id));
  });

  it('sem limites: lista vazia e totais 0; viewer pode ler', async () => {
    const s = await setup();
    await spend(s, s.comer, 500);
    const viewer = await makeUser();
    await addMember(s.ws, viewer, 'viewer');

    const res = await get(s, `${s.cycle.id}/budgets`, viewer);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      items: [],
      totals: { limit_cents: 0, spent_cents: 0, remaining_cents: 0, reserved_cents: 0 },
    });
  });

  it('ciclo inexistente ou de outro espaço: 404', async () => {
    const s = await setup();
    const other = await makeCycle(await makeWorkspace(await makeUser()), {
      start_date: '2026-11-05',
      end_date: '2026-12-04',
    });

    for (const id of [randomUUID(), other.id]) {
      expect((await get(s, `${id}/budgets`)).statusCode).toBe(404);
    }
  });
});
