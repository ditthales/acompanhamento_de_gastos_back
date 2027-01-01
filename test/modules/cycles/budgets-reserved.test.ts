import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeAccount,
  makeCategory,
  makeCycle,
  makePerson,
  makeTransaction,
  makeUser,
  makeWorkspace,
} from '../../helpers/factories.js';

interface Budgets {
  items: { name: string; reserved_cents: number; is_closed: boolean }[];
  totals: { reserved_cents: number };
}
interface Item {
  item_kind: string;
  item_id: string;
  label: string;
  pending_cents: number;
}

/** O orçamento nas despesas do ciclo: o maior entre o limite e o gasto, até ser fechado (D-019). */
describe('reserva dos orçamentos no ciclo (BE-167)', () => {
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
    const next = await makeCycle(ws, { start_date: '2026-12-05', end_date: '2027-01-04' });
    const card = await makeAccount(ws, { name: 'Roxo', kind: 'credit_card' });
    await asOwner(
      `INSERT INTO account_statements (workspace_id, account_id, cycle_id, closing_date, due_date)
       VALUES ($1, $2, $3, '2026-11-20', '2026-11-28')`,
      [ws.id, card.id, cycle.id],
    );
    const transporte = await makeCategory(ws, { name: 'Transporte' });
    const gasolina = await makeCategory(ws, { name: 'Gasolina', parent_id: transporte.id });
    const uber = await makeCategory(ws, { name: 'Uber', parent_id: transporte.id });
    return { ana, ws, cycle, next, card, transporte, gasolina, uber };
  };
  type Setup = Awaited<ReturnType<typeof setup>>;

  const request = async (
    s: Setup,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    { user = s.ana, payload }: { user?: { id: string }; payload?: object } = {},
  ) =>
    app.inject({
      method,
      url: `/v1/workspaces/${s.ws.id}/${path}`,
      headers: await login(user),
      ...(payload && { payload }),
    });

  const get = async <T>(s: Setup, path: string, cycle = s.cycle): Promise<T> => {
    const res = await request(s, 'GET', `cycles/${cycle.id}/${path}`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json<T>();
  };

  const limit = async (
    s: Setup,
    category: { id: string },
    amount_cents: number,
    cycle_id: string | null = null,
  ) => {
    const res = await request(s, 'PUT', `budgets/${category.id}`, {
      payload: { amount_cents, cycle_id },
    });
    expect(res.statusCode, res.body).toBe(200);
  };

  const act = (s: Setup, action: 'close' | 'reopen', category = s.gasolina, cycle = s.cycle) =>
    request(s, 'POST', `cycles/${cycle.id}/budgets/${category.id}/${action}`);

  const spend = (s: Setup, amount_cents: number, category = s.gasolina, onCard = true) =>
    makeTransaction(s.ws, {
      cycle: s.cycle,
      category_id: category.id,
      amount_cents,
      account_id: onCard ? s.card.id : null,
    });

  /** Despesas do ciclo no resumo, conferindo que o checklist soma o mesmo. */
  const expense = async (s: Setup, cycle = s.cycle) => {
    const summary = await get<{
      pending_expense_cents: number;
      total_expense_cents: number;
      projected_balance_cents: number;
      budget_reserved_cents: number;
    }>(s, 'summary', cycle);
    const { expenses } = await get<{ expenses: Item[] }>(s, 'checklist', cycle);
    const sum = (items: Item[]) => items.reduce((total, i) => total + i.pending_cents, 0);
    expect(sum(expenses)).toBe(summary.pending_expense_cents);
    expect(sum(expenses.filter((i) => i.item_kind === 'budget'))).toBe(
      summary.budget_reserved_cents,
    );
    return summary;
  };

  const reserved = async (s: Setup, cycle = s.cycle) => {
    const { items, totals } = await get<Budgets>(s, 'budgets', cycle);
    return {
      ...Object.fromEntries(items.map((i) => [i.name, i.reserved_cents])),
      total: totals.reserved_cents,
    };
  };

  it('conta o maior entre o limite e o gasto, sem somar o gasto do cartão duas vezes', async () => {
    const s = await setup();
    await limit(s, s.gasolina, 30000);
    expect(await expense(s)).toMatchObject({
      pending_expense_cents: 30000,
      total_expense_cents: 30000,
      projected_balance_cents: -30000,
      budget_reserved_cents: 30000,
    });

    await spend(s, 10000);
    expect(await expense(s)).toMatchObject({
      pending_expense_cents: 30000,
      total_expense_cents: 30000,
      budget_reserved_cents: 20000,
    });

    await spend(s, 25000);
    expect(await expense(s)).toMatchObject({
      pending_expense_cents: 35000,
      total_expense_cents: 35000,
      budget_reserved_cents: 0,
    });
  });

  it('o item do checklist traz a categoria, o limite e o gasto, e some quando se esgota', async () => {
    const s = await setup();
    await limit(s, s.gasolina, 30000);
    await spend(s, 10000);
    const budgetItems = async () =>
      (await get<{ expenses: Item[] }>(s, 'checklist')).expenses.filter(
        (i) => i.item_kind === 'budget',
      );
    expect(await budgetItems()).toEqual([
      {
        item_kind: 'budget',
        item_id: s.gasolina.id,
        category_id: s.gasolina.id,
        label: 'Gasolina',
        type: 'expense',
        due_date: null,
        amount_cents: 20000,
        pending_cents: 20000,
        is_settled: false,
        limit_cents: 30000,
        spent_cents: 10000,
      },
    ]);
    await spend(s, 20000);
    expect(await budgetItems()).toEqual([]);
  });

  it('o gasto já pago fora do cartão também consome a reserva', async () => {
    const s = await setup();
    await limit(s, s.gasolina, 30000);
    const { id } = await spend(s, 10000, s.gasolina, false);
    await asOwner(`UPDATE transactions SET settled_at = now() WHERE id = $1`, [id]);
    expect(await expense(s)).toMatchObject({
      pending_expense_cents: 20000,
      total_expense_cents: 30000,
    });
  });

  it('estorno devolve a reserva', async () => {
    const s = await setup();
    await limit(s, s.gasolina, 30000);
    await spend(s, -5000);
    expect(await expense(s)).toMatchObject({
      pending_expense_cents: 30000,
      budget_reserved_cents: 35000,
    });
  });

  it('gasto dividido consome só a minha parte', async () => {
    const s = await setup();
    await limit(s, s.gasolina, 30000);
    const bia = await makePerson(s.ws, { name: 'Bia' });
    const { id } = await spend(s, 20000);
    await asOwner(
      `INSERT INTO transaction_shares (workspace_id, transaction_id, person_id, amount_cents)
       VALUES ($1, $2, $3, 12000)`,
      [s.ws.id, id, bia.id],
    );
    // Fatura 200 + reserva 220 − a receber 120 = 300, o limite.
    expect(await expense(s)).toMatchObject({
      budget_reserved_cents: 22000,
      projected_balance_cents: -30000,
    });
  });

  it('fechar deixa só o gasto, e reabrir volta ao maior dos dois; repetir não muda nada', async () => {
    const s = await setup();
    await limit(s, s.gasolina, 30000);
    await spend(s, 10000);

    for (let i = 0; i < 2; i++) {
      const res = await act(s, 'close');
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json<Budgets>()).toMatchObject({
        items: [{ name: 'Gasolina', reserved_cents: 0, is_closed: true, remaining_cents: 20000 }],
        totals: { reserved_cents: 0 },
      });
    }
    expect(await expense(s)).toMatchObject({ pending_expense_cents: 10000 });
    // Só neste ciclo: o padrão continua reservado no próximo.
    expect(await reserved(s, s.next)).toEqual({ Gasolina: 30000, total: 30000 });
    // Gasto novo depois de fechado conta pelo valor real.
    await spend(s, 5000);
    expect(await expense(s)).toMatchObject({ pending_expense_cents: 15000 });

    for (let i = 0; i < 2; i++) {
      const res = await act(s, 'reopen');
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json<Budgets>().items).toMatchObject([
        { reserved_cents: 15000, is_closed: false },
      ]);
    }
    expect(await expense(s)).toMatchObject({ pending_expense_cents: 30000 });
  });

  it('pai e filha com limite não reservam duas vezes', async () => {
    const s = await setup();
    await limit(s, s.transporte, 60000);
    await limit(s, s.gasolina, 30000);
    expect(await reserved(s)).toEqual({ Transporte: 30000, Gasolina: 30000, total: 60000 });

    // Uber gastou 500 dos 600: a gasolina ainda precisa dos 300 dela.
    await spend(s, 50000, s.uber);
    expect(await reserved(s)).toEqual({ Transporte: 0, Gasolina: 30000, total: 30000 });
    expect(await expense(s)).toMatchObject({ pending_expense_cents: 80000 });

    // Sem a filha, o que resta do pai volta a contar inteiro.
    await act(s, 'close');
    expect(await reserved(s)).toEqual({ Transporte: 10000, Gasolina: 0, total: 10000 });
    await act(s, 'close', s.transporte);
    expect(await expense(s)).toMatchObject({ pending_expense_cents: 50000 });
  });

  it('fechar o ciclo encerra a reserva sem virar pendência, e reabrir a devolve', async () => {
    const s = await setup();
    await limit(s, s.gasolina, 30000);
    await limit(s, s.uber, 8000);
    await act(s, 'close', s.uber);
    await spend(s, 10000);

    const closed = await request(s, 'POST', `cycles/${s.cycle.id}/close`);
    expect(closed.statusCode, closed.body).toBe(200);
    expect(closed.json<{ pending_items: Item[] }>().pending_items).toMatchObject([
      { item_kind: 'statement' },
    ]);
    expect(await expense(s)).toMatchObject({
      total_expense_cents: 10000,
      budget_reserved_cents: 0,
    });
    for (const action of ['close', 'reopen'] as const) {
      const res = await act(s, action);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ error: { code: 'CYCLE_CLOSED' } });
    }

    await request(s, 'POST', `cycles/${s.cycle.id}/reopen`);
    expect(await reserved(s)).toEqual({ Gasolina: 20000, Uber: 0, total: 20000 });
  });

  it('mudar o limite não reabre; remover o limite apaga o fechamento', async () => {
    const s = await setup();
    await limit(s, s.gasolina, 30000);
    await limit(s, s.gasolina, 40000, s.cycle.id);
    await act(s, 'close');
    await limit(s, s.gasolina, 50000, s.cycle.id);
    expect(await reserved(s)).toEqual({ Gasolina: 0, total: 0 });

    // Sem o limite do ciclo, vale o padrão: continua fechado.
    await request(s, 'DELETE', `budgets/${s.gasolina.id}?cycle_id=${s.cycle.id}`);
    expect(await reserved(s)).toEqual({ Gasolina: 0, total: 0 });

    await request(s, 'DELETE', `budgets/${s.gasolina.id}`);
    await limit(s, s.gasolina, 10000);
    expect(await reserved(s)).toEqual({ Gasolina: 10000, total: 10000 });
  });

  it('category-totals traz a reserva à parte, e os itens continuam reais', async () => {
    const s = await setup();
    await limit(s, s.gasolina, 30000);
    await spend(s, 10000);
    expect(await get(s, 'category-totals')).toMatchObject({
      items: [{ name: 'Gasolina', amount_cents: 10000 }],
      total_cents: 10000,
      budget_reserved_cents: 20000,
    });
  });

  it('404 sem limite, ciclo inexistente ou de outro espaço; 403 para quem só visualiza', async () => {
    const s = await setup();
    expect((await act(s, 'close')).statusCode).toBe(404);
    await limit(s, s.gasolina, 30000);
    expect((await act(s, 'close', s.gasolina, { ...s.cycle, id: randomUUID() })).statusCode).toBe(
      404,
    );

    const bia = await makeUser();
    const path = `cycles/${s.cycle.id}/budgets/${s.gasolina.id}/close`;
    expect((await request(s, 'POST', path, { user: bia })).statusCode).toBe(404);
    await addMember(s.ws, bia, 'viewer');
    expect((await request(s, 'POST', path, { user: bia })).statusCode).toBe(403);
    expect(await reserved(s)).toEqual({ Gasolina: 30000, total: 30000 });
  });
});
