import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../src/app.js';
import { buildTestApp, login } from '../helpers/app.js';
import { asOwner, resetDb } from '../helpers/db.js';
import {
  addMember,
  makeAccount,
  makeCategory,
  makeCycle,
  makePerson,
  makeRegisteredUser,
  makeUser,
} from '../helpers/factories.js';

interface Line {
  category_id: string | null;
  code: string | null;
  name: string;
  color: string | null;
  amount_cents: number;
  my_amount_cents: number;
  percent: number;
}

interface Totals {
  share: string;
  items: Line[];
  total_cents: number;
  positive_balance_cents: number;
}

describe('GET {ws}/cycles/{id}/category-totals (BE-060)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const get = async (user: { id: string }, workspaceId: string, id: string, query = '') =>
    app.inject({
      method: 'GET',
      url: `/v1/workspaces/${workspaceId}/cycles/${id}/category-totals${query}`,
      headers: await login(user),
    });

  const insertTx = async (
    ws: { id: string },
    cycleId: string,
    t: {
      type?: 'expense' | 'income';
      account_id: string;
      category_id?: string | null;
      description: string;
      amount_cents: number;
      settled?: boolean;
    },
  ) =>
    (
      await asOwner<{ id: string }>(
        `INSERT INTO transactions (workspace_id, cycle_id, type, account_id, category_id,
                                   description, amount_cents, occurred_on, settled_at)
         VALUES ($1, $2, $3::entry_type, $4, $5, $6, $7, '2026-12-10',
                 CASE WHEN $8 THEN now() END)
         RETURNING id`,
        [
          ws.id,
          cycleId,
          t.type ?? 'expense',
          t.account_id,
          t.category_id ?? null,
          t.description,
          t.amount_cents,
          t.settled ?? true,
        ],
      )
    ).rows[0]!.id;

  /**
   * Ciclo dez-26 com despesas em 3 contas (cartão, corrente e CAIXA): Gasolina 200,00 (CAIXA) e
   * Uber 50,00 (cartão), filhas de Transporte; jantar de 300,00 dividido 60/40 com a Parceira;
   * mercado 150,00; 12,00 sem categoria; e um salário de 9.000,00 recebido.
   */
  const setup = async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const dec = await makeCycle(ws, {
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      status: 'open',
    });
    const nubank = await makeAccount(ws, { name: 'Nubank', kind: 'credit_card', closing_day: 3 });
    const itau = await makeAccount(ws, { name: 'Itaú', kind: 'checking' });
    const caixa = await makeAccount(ws, { name: 'CAIXA', kind: 'cash' });
    const transporte = await makeCategory(ws, {
      name: 'Transporte',
      code: 'ZTR',
      color: '#6FA8DC',
    });
    const gasolina = await makeCategory(ws, { name: 'Gasolina', parent_id: transporte.id });
    const uber = await makeCategory(ws, {
      name: 'Uber',
      parent_id: transporte.id,
      color: '#000000',
    });
    const comer = await makeCategory(ws, { name: 'Comer fora', code: 'ZCF', color: '#E06666' });
    const mercado = await makeCategory(ws, { name: 'Mercado', code: 'ZAM', color: '#C27BA0' });
    const salario = await makeCategory(ws, { name: 'Salário', scope: 'income' });

    await insertTx(ws, dec.id, {
      account_id: caixa.id,
      category_id: gasolina.id,
      description: 'Posto',
      amount_cents: 20000,
    });
    await insertTx(ws, dec.id, {
      account_id: nubank.id,
      category_id: uber.id,
      description: 'Uber',
      amount_cents: 5000,
    });
    const jantar = await insertTx(ws, dec.id, {
      account_id: itau.id,
      category_id: comer.id,
      description: 'Jantar',
      amount_cents: 30000,
    });
    await insertTx(ws, dec.id, {
      account_id: nubank.id,
      category_id: mercado.id,
      description: 'Mercado',
      amount_cents: 15000,
    });
    await insertTx(ws, dec.id, { account_id: itau.id, description: 'Avulso', amount_cents: 1200 });
    await insertTx(ws, dec.id, {
      type: 'income',
      account_id: itau.id,
      category_id: salario.id,
      description: 'Salário',
      amount_cents: 900000,
    });
    const parceira = await makePerson(ws, { name: 'Parceira' });
    await asOwner(
      `INSERT INTO transaction_shares (workspace_id, transaction_id, person_id, amount_cents)
       VALUES ($1, $2, $3, 12000)`,
      [ws.id, jantar, parceira.id],
    );
    return { ana, ws, dec, itau, transporte, gasolina, uber, comer, mercado };
  };

  it('por categoria: todas as contas entram (inclusive CAIXA), receitas não', async () => {
    const s = await setup();

    const res = await get(s.ana, s.ana.workspaceId, s.dec.id);

    expect(res.statusCode).toBe(200);
    const body = res.json<Totals>();
    expect(body.share).toBe('total');
    expect(body.total_cents).toBe(71200);
    expect(body.items).toEqual([
      {
        category_id: s.comer.id,
        code: 'ZCF',
        name: 'Comer fora',
        color: '#E06666',
        amount_cents: 30000,
        my_amount_cents: 18000,
        percent: 0.421,
      },
      {
        category_id: s.gasolina.id,
        code: null,
        name: 'Gasolina',
        color: '#6FA8DC',
        amount_cents: 20000,
        my_amount_cents: 20000,
        percent: 0.281,
      },
      {
        category_id: s.mercado.id,
        code: 'ZAM',
        name: 'Mercado',
        color: '#C27BA0',
        amount_cents: 15000,
        my_amount_cents: 15000,
        percent: 0.211,
      },
      {
        category_id: s.uber.id,
        code: null,
        name: 'Uber',
        color: '#000000',
        amount_cents: 5000,
        my_amount_cents: 5000,
        percent: 0.07,
      },
      {
        category_id: null,
        code: null,
        name: 'Sem categoria',
        color: null,
        amount_cents: 1200,
        my_amount_cents: 1200,
        percent: 0.017,
      },
    ]);
  });

  it('group_by=parent: Gasolina e Uber viram uma linha Transporte', async () => {
    const s = await setup();

    const body = (await get(s.ana, s.ana.workspaceId, s.dec.id, '?group_by=parent')).json<Totals>();

    expect(body.items.map((i) => [i.name, i.amount_cents])).toEqual([
      ['Comer fora', 30000],
      ['Transporte', 25000],
      ['Mercado', 15000],
      ['Sem categoria', 1200],
    ]);
    expect(body.items[1]).toMatchObject({
      category_id: s.transporte.id,
      code: 'ZTR',
      color: '#6FA8DC',
      my_amount_cents: 25000,
    });
    expect(body.total_cents).toBe(71200);
  });

  it('share=mine: usa a minha parte no total, no percent e na ordem', async () => {
    const s = await setup();

    const body = (await get(s.ana, s.ana.workspaceId, s.dec.id, '?share=mine')).json<Totals>();

    expect(body.share).toBe('mine');
    expect(body.total_cents).toBe(59200);
    expect(body.items.map((i) => [i.name, i.my_amount_cents, i.percent])).toEqual([
      ['Gasolina', 20000, 0.338],
      ['Comer fora', 18000, 0.304],
      ['Mercado', 15000, 0.253],
      ['Uber', 5000, 0.084],
      ['Sem categoria', 1200, 0.02],
    ]);
    // amount_cents continua sendo o valor cheio
    expect(body.items[1]!.amount_cents).toBe(30000);
  });

  it('positive_balance_cents = saldo projetado do resumo; negativo vira 0', async () => {
    const s = await setup();
    await insertTx(s.ws, s.dec.id, {
      type: 'income',
      account_id: s.itau.id,
      description: 'Freela',
      amount_cents: 100000,
      settled: false,
    });
    await insertTx(s.ws, s.dec.id, {
      account_id: s.itau.id,
      description: 'Aluguel',
      amount_cents: 40000,
      settled: false,
    });

    // a receber: Freela 1.000,00 + Parceira 120,00; a pagar: Aluguel 400,00
    expect(
      (await get(s.ana, s.ana.workspaceId, s.dec.id)).json<Totals>().positive_balance_cents,
    ).toBe(72000);

    await insertTx(s.ws, s.dec.id, {
      account_id: s.itau.id,
      description: 'IPVA',
      amount_cents: 300000,
      settled: false,
    });
    expect(
      (await get(s.ana, s.ana.workspaceId, s.dec.id)).json<Totals>().positive_balance_cents,
    ).toBe(0);
  });

  it('ciclo sem despesas: lista vazia, total 0; viewer pode ler', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const jan = await makeCycle(ws, { start_date: '2027-01-05', end_date: '2027-02-04' });
    const viewer = await makeUser();
    await addMember(ws, viewer, 'viewer');

    const res = await get(viewer, ana.workspaceId, jan.id);

    expect(res.statusCode).toBe(200);
    expect(res.json<Totals>()).toEqual({
      share: 'total',
      items: [],
      total_cents: 0,
      positive_balance_cents: 0,
      budget_reserved_cents: 0,
    });
  });

  it('query inválida: 400; outro workspace ou inexistente: 404', async () => {
    const { ana, dec } = await setup();
    const bia = await makeRegisteredUser();
    const other = await makeCycle(
      { id: bia.workspaceId },
      { start_date: '2026-12-05', end_date: '2027-01-04' },
    );

    for (const q of ['?group_by=pai', '?share=minha', '?foo=1']) {
      expect((await get(ana, ana.workspaceId, dec.id, q)).statusCode, q).toBe(400);
    }
    expect((await get(ana, ana.workspaceId, other.id)).statusCode).toBe(404);
    expect((await get(ana, ana.workspaceId, randomUUID())).statusCode).toBe(404);
  });
});
