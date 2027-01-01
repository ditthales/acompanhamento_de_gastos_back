import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeAccount,
  makeCategory,
  makeCycle,
  makeInstallmentPlan,
  makePerson,
  makeRecurringTemplate,
  makeTransaction,
  makeUser,
  makeWorkspace,
} from '../../helpers/factories.js';

interface Budget {
  category_id: string | null;
  name: string;
  limit_cents: number;
  spent_cents: number;
  reserved_cents: number;
  is_override: boolean;
  is_closed: boolean;
}
interface Budgets {
  items: Budget[];
  totals: { limit_cents: number; spent_cents: number; reserved_cents: number };
}
interface Transactions {
  items: { description: string }[];
  totals: { my_expense_cents: number };
}

/** O orçamento sem categoria: só os gastos avulsos do ciclo que não têm outro orçamento (D-057). */
describe('orçamento geral (BE-217)', () => {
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
    const transporte = await makeCategory(ws, { name: 'Transporte' });
    const gasolina = await makeCategory(ws, { name: 'Gasolina', parent_id: transporte.id });
    const uber = await makeCategory(ws, { name: 'Uber', parent_id: transporte.id });
    return { ana, ws, cycle, next, transporte, gasolina, uber };
  };
  type Setup = Awaited<ReturnType<typeof setup>>;

  const request = async (
    s: Pick<Setup, 'ana' | 'ws'>,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    payload?: object,
  ) =>
    app.inject({
      method,
      url: `/v1/workspaces/${s.ws.id}/${path}`,
      headers: await login(s.ana),
      ...(payload && { payload }),
    });

  const send = async <T>(s: Setup, ...args: ['GET' | 'POST' | 'PUT', string, object?]) => {
    const res = await request(s, ...args);
    expect(res.statusCode, res.body).toBe(200);
    return res.json<T>();
  };

  const limit = (s: Setup, target: string, amount_cents: number, cycle_id: string | null = null) =>
    send(s, 'PUT', `budgets/${target}`, { amount_cents, cycle_id });

  /** Gasto por orçamento, conferindo que a lista filtrada soma o mesmo que o geral. */
  const spent = async (s: Setup, cycle = s.cycle) => {
    const { items } = await send<Budgets>(s, 'GET', `cycles/${cycle.id}/budgets`);
    const list = await send<Transactions>(
      s,
      'GET',
      `transactions?cycle_id=${cycle.id}&budget=general`,
    );
    const general = items.find((i) => i.category_id === null);
    if (general) expect(list.totals.my_expense_cents).toBe(general.spent_cents);
    return Object.fromEntries(items.map((i) => [i.name, i.spent_cents]));
  };

  const spend = (s: Setup, description: string, amount_cents: number, category?: { id: string }) =>
    makeTransaction(s.ws, {
      cycle: s.cycle,
      description,
      amount_cents,
      category_id: category?.id ?? null,
    });

  /** As despesas do exemplo da issue. */
  const example = async (s: Setup) => {
    await spend(s, 'Posto', 10000, s.gasolina);
    await spend(s, 'Uber', 4000, s.uber);
    await spend(s, 'Farmácia', 6000);
    const dinner = await spend(s, 'Jantar', 20000);
    const bia = await makePerson(s.ws, { name: 'Bia' });
    await asOwner(
      `INSERT INTO transaction_shares (workspace_id, transaction_id, person_id, amount_cents)
       VALUES ($1, $2, $3, 10000)`,
      [s.ws.id, dinner.id, bia.id],
    );
    const rent = await spend(s, 'Aluguel', 150000);
    const template = await makeRecurringTemplate(s.ws, { starts_on_month: '2026-11-01' });
    await asOwner(`UPDATE transactions SET recurring_template_id = $2 WHERE id = $1`, [
      rent.id,
      template.id,
    ]);
    const tv = await spend(s, 'TV', 25000);
    const card = await makeAccount(s.ws, { kind: 'credit_card' });
    const plan = await makeInstallmentPlan(s.ws, {
      account_id: card.id,
      first_reference_month: '2026-10-01',
    });
    await asOwner(
      `UPDATE transactions SET installment_plan_id = $2, installment_number = 2 WHERE id = $1`,
      [tv.id, plan.id],
    );
    // Receita e excluído não contam.
    await makeTransaction(s.ws, { cycle: s.cycle, type: 'income', amount_cents: 500000 });
    const gone = await spend(s, 'Engano', 70000);
    await asOwner(`UPDATE transactions SET deleted_at = now() WHERE id = $1`, [gone.id]);
  };

  it('soma só os gastos avulsos sem outro orçamento e entra nas despesas do ciclo', async () => {
    const s = await setup();
    await example(s);
    await limit(s, s.gasolina.id, 30000);
    const path = `cycles/${s.cycle.id}`;
    const before = await send<Record<string, number>>(s, 'GET', `${path}/summary`);
    await limit(s, 'general', 100000);

    expect(await spent(s)).toEqual({ 'Gastos gerais': 20000, Gasolina: 10000 });
    const list = await send<Transactions>(
      s,
      'GET',
      `transactions?cycle_id=${s.cycle.id}&budget=general`,
    );
    expect(list.items.map((i) => i.description).sort()).toEqual(['Farmácia', 'Jantar', 'Uber']);

    const { items, totals } = await send<Budgets>(s, 'GET', `${path}/budgets`);
    expect(items.find((i) => i.category_id === null)).toEqual({
      category_id: null,
      name: 'Gastos gerais',
      code: null,
      color: null,
      parent_id: null,
      limit_cents: 100000,
      spent_cents: 20000,
      remaining_cents: 80000,
      reserved_cents: 80000,
      is_override: false,
      is_closed: false,
      percent: 0.2,
      status: 'ok',
    });
    expect(totals).toMatchObject({
      limit_cents: 130000,
      spent_cents: 30000,
      reserved_cents: 100000,
    });

    const after = await send<Record<string, number>>(s, 'GET', `${path}/summary`);
    expect(after.budget_reserved_cents).toBe(100000);
    expect(after.projected_balance_cents).toBe(before.projected_balance_cents! - 80000);
    const { expenses } = await send<{ expenses: { item_kind: string }[] }>(
      s,
      'GET',
      `${path}/checklist`,
    );
    expect(expenses.filter((i) => i.item_kind === 'budget')).toMatchObject([
      { label: 'Gasolina', category_id: s.gasolina.id, item_id: s.gasolina.id },
      {
        label: 'Gastos gerais',
        category_id: null,
        item_id: s.cycle.id,
        amount_cents: 80000,
        limit_cents: 100000,
        spent_cents: 20000,
      },
    ]);
    // O ciclo planejado reserva o valor inteiro.
    expect(
      await send<Record<string, number>>(s, 'GET', `cycles/${s.next.id}/summary`),
    ).toMatchObject({ projected_balance_cents: -130000 });
  });

  it('o limite de uma categoria, ou da principal, tira os gastos do geral; apagar devolve', async () => {
    const s = await setup();
    await limit(s, 'general', 100000);
    await example(s);
    expect(await spent(s)).toEqual({ 'Gastos gerais': 30000 });

    await limit(s, s.transporte.id, 50000);
    expect(await spent(s)).toEqual({ 'Gastos gerais': 16000, Transporte: 14000 });

    await request(s, 'DELETE', `budgets/${s.transporte.id}`);
    expect(await spent(s)).toEqual({ 'Gastos gerais': 30000 });

    // Só no próximo ciclo: neste, nada muda.
    await limit(s, s.transporte.id, 50000, s.next.id);
    expect(await spent(s)).toEqual({ 'Gastos gerais': 30000 });
    expect(await spent(s, s.next)).toEqual({ 'Gastos gerais': 0, Transporte: 0 });
  });

  it('orçamento de categoria fechado continua dono dos gastos dele', async () => {
    const s = await setup();
    await limit(s, 'general', 100000);
    await limit(s, s.gasolina.id, 30000);
    await spend(s, 'Posto', 10000, s.gasolina);
    await send(s, 'POST', `cycles/${s.cycle.id}/budgets/${s.gasolina.id}/close`);
    expect(await spent(s)).toEqual({ 'Gastos gerais': 0, Gasolina: 10000 });
  });

  it('exceção num ciclo, fechar e reabrir, e apagar', async () => {
    const s = await setup();
    await limit(s, 'general', 100000);
    await limit(s, 'general', 100000);
    await limit(s, 'general', 60000, s.cycle.id);
    await spend(s, 'Farmácia', 6000);
    const general = async (cycle = s.cycle) =>
      (await send<Budgets>(s, 'GET', `cycles/${cycle.id}/budgets`)).items;
    expect(await general()).toMatchObject([{ limit_cents: 60000, is_override: true }]);
    expect(await general(s.next)).toMatchObject([{ limit_cents: 100000, is_override: false }]);
    expect(await send(s, 'GET', 'budgets')).toMatchObject({
      items: [{ category_id: null, name: 'Gastos gerais', amount_cents: 100000 }],
    });

    const act = (action: string) =>
      send<Budgets>(s, 'POST', `cycles/${s.cycle.id}/budgets/general/${action}`);
    for (let i = 0; i < 2; i++) {
      expect((await act('close')).items).toMatchObject([{ is_closed: true, reserved_cents: 0 }]);
    }
    expect(await general(s.next)).toMatchObject([{ is_closed: false, reserved_cents: 100000 }]);
    expect((await act('reopen')).items).toMatchObject([
      { is_closed: false, reserved_cents: 54000 },
    ]);

    // Apagar os dois limites apaga também o fechamento.
    await act('close');
    for (const query of [`?cycle_id=${s.cycle.id}`, '']) {
      expect((await request(s, 'DELETE', `budgets/general${query}`)).statusCode).toBe(204);
    }
    expect(await general()).toEqual([]);
    const missing = await request(s, 'POST', `cycles/${s.cycle.id}/budgets/general/close`);
    expect(missing.statusCode).toBe(404);
    await limit(s, 'general', 20000);
    expect(await general()).toMatchObject([{ is_closed: false, reserved_cents: 14000 }]);
  });

  it('fechar o ciclo guarda o limite e o que conta nele', async () => {
    const s = await setup();
    await limit(s, 'general', 100000);
    await spend(s, 'Uber', 4000, s.uber);
    const closed = await request(s, 'POST', `cycles/${s.cycle.id}/close`);
    expect(closed.statusCode, closed.body).toBe(200);

    // Mudanças de agora não alteram o ciclo fechado.
    await limit(s, 'general', 5000);
    await limit(s, s.uber.id, 9000);
    const { items } = await send<Budgets>(s, 'GET', `cycles/${s.cycle.id}/budgets`);
    expect(items).toMatchObject([
      { category_id: null, limit_cents: 100000, spent_cents: 4000, reserved_cents: 0 },
    ]);
    expect(await spent(s)).toEqual({ 'Gastos gerais': 4000 });
    const late = await request(s, 'PUT', 'budgets/general', {
      amount_cents: 1,
      cycle_id: s.cycle.id,
    });
    expect(late.statusCode).toBe(409);
  });

  it('cada espaço tem o seu, e quem só visualiza não muda', async () => {
    const s = await setup();
    const other = await setup();
    await limit(s, 'general', 100000);
    await limit(other, 'general', 5000);
    await spend(other, 'Farmácia', 700);
    expect(await spent(s)).toEqual({ 'Gastos gerais': 0 });
    expect(await spent(other)).toEqual({ 'Gastos gerais': 700 });

    const viewer = await makeUser();
    await addMember(s.ws, viewer, 'viewer');
    const res = await request({ ana: viewer, ws: s.ws }, 'PUT', 'budgets/general', {
      amount_cents: 1,
    });
    expect(res.statusCode).toBe(403);
  });

  it('o histórico registra o limite e o fechamento', async () => {
    const s = await setup();
    await limit(s, 'general', 100000);
    await send(s, 'POST', `cycles/${s.cycle.id}/budgets/general/close`);
    const log = await send<{ items: { changes: object[] }[] }>(
      s,
      'GET',
      'audit-log?table=budgets&table=budget_closures',
    );
    expect(log.items.flatMap((e) => e.changes)).toMatchObject([
      { table: 'budget_closures', action: 'INSERT', item: { category_id: null } },
      { table: 'budgets', action: 'INSERT', item: { category_id: null, cycle_id: null } },
    ]);
  });

  it.each(['transactions?budget=outro', 'budgets/geral'])('%s: 400', async (path) => {
    const s = await setup();
    const res = await request(s, path.startsWith('budgets') ? 'PUT' : 'GET', path, {
      amount_cents: 1,
    });
    expect(res.statusCode).toBe(400);
  });
});
