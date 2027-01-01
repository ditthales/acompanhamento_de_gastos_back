import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import {
  makeAccount,
  makeCycle,
  makePerson,
  makeRegisteredUser,
  makeTransaction,
} from '../../helpers/factories.js';

interface Item {
  item_kind: string;
  item_id: string;
  label: string;
  due_date: string | null;
  amount_cents: number;
  pending_cents: number;
  is_settled: boolean;
}
interface Checklist {
  incomes: Item[];
  expenses: Item[];
}
interface Entry {
  transaction_id: string;
  description: string;
  due_date: string | null;
  amount_cents: number;
  is_settled: boolean;
}
interface Tx {
  id: string;
  is_settled: boolean;
  settled_at: string | null;
}

describe('receitas e despesas com uma pessoa entram na conta dela (BE-168)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const setup = async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const dec = await makeCycle(ws, {
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      status: 'open',
    });
    const jan = await makeCycle(ws, { start_date: '2027-01-05', end_date: '2027-02-04' });
    const pai = await makePerson(ws, { name: 'Pai' });
    return { ana, ws, dec, jan, pai };
  };
  type Setup = Awaited<ReturnType<typeof setup>>;

  const call = async (
    s: Setup,
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    payload?: object,
  ) =>
    app.inject({
      method,
      url: `/v1/workspaces/${s.ws.id}${path}`,
      headers: await login(s.ana),
      ...(payload ? { payload } : {}),
    });

  /** Lançamento com o Pai em dez-26, pendente se tem vencimento. */
  const post = async (s: Setup, body: object = {}) => {
    const res = await call(s, 'POST', '/transactions', {
      type: 'income',
      description: 'Mesada',
      amount_cents: 100000,
      occurred_on: '2026-12-10',
      due_date: '2026-12-10',
      cycle_id: s.dec.id,
      counterparty_person_id: s.pai.id,
      ...body,
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json<Tx>().id;
  };

  /** Parte do Pai numa compra que eu paguei. */
  const share = async (s: Setup, cents: number) => {
    const t = await makeTransaction(s.ws, { cycle: s.dec, amount_cents: cents });
    await asOwner(
      `INSERT INTO transaction_shares (workspace_id, transaction_id, person_id, amount_cents)
       VALUES ($1, $2, $3, $4)`,
      [s.ws.id, t.id, s.pai.id, cents],
    );
    await asOwner('UPDATE transactions SET settled_at = now() WHERE id = $1', [t.id]);
  };

  /** Checklist do ciclo, conferido com o resumo. */
  const checklist = async (s: Setup, cycle: { id: string } = s.dec) => {
    const list = (await call(s, 'GET', `/cycles/${cycle.id}/checklist`)).json<Checklist>();
    const sum = (items: Item[], k: 'amount_cents' | 'pending_cents') =>
      items.reduce((n, i) => n + i[k], 0);
    const summary = (await call(s, 'GET', `/cycles/${cycle.id}/summary`)).json<{
      deferred_income_cents: number;
    }>();
    expect(summary).toMatchObject({
      pending_income_cents: sum(list.incomes, 'pending_cents'),
      pending_expense_cents: sum(list.expenses, 'pending_cents'),
      // O item vale tudo o que ela deve; o que passa do combinado não é receita deste ciclo (D-031).
      total_income_cents: sum(list.incomes, 'amount_cents') - summary.deferred_income_cents,
      total_expense_cents: sum(list.expenses, 'amount_cents'),
    });
    return list;
  };

  const statement = async (s: Setup, cycle: { id: string } = s.dec) => {
    const body = (await call(s, 'GET', `/people/${s.pai.id}/balances?cycle_id=${cycle.id}`)).json<{
      cycles: { cycle_id: string }[];
      detail: { incomes: Entry[]; expenses: Entry[] };
    }>();
    return { cycle: body.cycles.find((c) => c.cycle_id === cycle.id), detail: body.detail };
  };

  const listed = async (s: Setup, id: string) =>
    (await call(s, 'GET', `/transactions/${id}`)).json<Tx>();
  const settle = (s: Setup, body: object = { settle_balance: true }) =>
    call(s, 'POST', '/settlements', { person_id: s.pai.id, cycle_id: s.dec.id, ...body });

  it('receita, parte e despesa com a pessoa viram um item só, pelo saldo', async () => {
    const s = await setup();
    await post(s);
    await share(s, 20000);

    let list = await checklist(s);
    expect(list.incomes).toHaveLength(1);
    expect(list.incomes[0]).toMatchObject({
      item_kind: 'receivable',
      label: 'Pai',
      due_date: '2026-12-10',
      amount_cents: 120000,
      pending_cents: 120000,
      is_settled: false,
    });

    await post(s, { type: 'expense', description: 'Plano de saúde', amount_cents: 30000 });
    list = await checklist(s);
    expect(list.incomes).toHaveLength(1);
    expect(list.incomes[0]).toMatchObject({ amount_cents: 90000, pending_cents: 90000 });
    expect(list.expenses.map((i) => i.label)).toEqual(['Compra']);

    const { cycle, detail } = await statement(s);
    expect(cycle).toMatchObject({ owed_cents: 120000, i_owe_cents: 30000, balance_cents: 90000 });
    expect(detail.incomes).toEqual([
      expect.objectContaining({ description: 'Mesada', amount_cents: 100000, is_settled: false }),
    ]);
    expect(detail.expenses).toEqual([
      expect.objectContaining({ description: 'Plano de saúde', due_date: '2026-12-10' }),
    ]);
  });

  it('despesa com a pessoa: a pagar, com o vencimento; marcada, continua no total', async () => {
    const s = await setup();
    const id = await post(s, { type: 'expense', description: 'Aluguel', amount_cents: 30000 });
    expect((await checklist(s)).expenses).toEqual([
      expect.objectContaining({
        item_kind: 'payable',
        due_date: '2026-12-10',
        amount_cents: 30000,
        pending_cents: 30000,
      }),
    ]);

    expect((await call(s, 'POST', `/transactions/${id}/settle`)).statusCode).toBe(200);
    const list = await checklist(s);
    expect(list.incomes).toEqual([]);
    expect(list.expenses).toEqual([
      expect.objectContaining({
        item_kind: 'payable',
        due_date: null,
        amount_cents: 30000,
        pending_cents: 0,
        is_settled: true,
      }),
    ]);
  });

  it('marcar e desmarcar a receita: vale como recebido, e o total não muda', async () => {
    const s = await setup();
    const id = await post(s);
    await share(s, 20000);

    await call(s, 'POST', `/transactions/${id}/settle`);
    expect((await checklist(s)).incomes).toEqual([
      expect.objectContaining({ due_date: null, amount_cents: 120000, pending_cents: 20000 }),
    ]);
    expect((await statement(s)).cycle).toMatchObject({
      received_cents: 100000,
      paid_cents: 0,
      settled_cents: 100000,
      balance_cents: 20000,
    });

    await call(s, 'DELETE', `/transactions/${id}/settle`);
    expect((await checklist(s)).incomes[0]).toMatchObject({ pending_cents: 120000 });
  });

  it('acerto que zera a conta quita o lançamento, sem contar de novo', async () => {
    const s = await setup();
    const id = await post(s);
    expect((await settle(s)).statusCode).toBe(201);

    expect(await listed(s, id)).toMatchObject({ is_settled: true, settled_at: null });
    expect((await statement(s)).detail.incomes[0]!.is_settled).toBe(true);
    const pending = await call(s, 'GET', `/transactions?cycle_id=${s.dec.id}&pending_only=true`);
    expect(pending.json<{ items: Tx[] }>().items).toEqual([]);

    // Marcar de novo, pela rota ou pela edição, não muda nada.
    expect((await call(s, 'POST', `/transactions/${id}/settle`)).statusCode).toBe(200);
    await call(s, 'PATCH', `/transactions/${id}`, { settled: true });
    expect(await listed(s, id)).toMatchObject({ is_settled: true, settled_at: null });
    expect((await checklist(s)).incomes).toEqual([
      expect.objectContaining({ amount_cents: 100000, pending_cents: 0, is_settled: true }),
    ]);

    const undo = await call(s, 'DELETE', `/transactions/${id}/settle`);
    expect(undo.statusCode).toBe(422);
    expect(undo.body).toContain('settled_with_person');
  });

  it('dinheiro pago nos dois sentidos: um item em cada lista', async () => {
    const s = await setup();
    await post(s);
    await post(s, {
      type: 'expense',
      description: 'Remédio',
      amount_cents: 30000,
      due_date: undefined,
    });

    const list = await checklist(s);
    expect(list.incomes).toEqual([
      expect.objectContaining({ item_kind: 'receivable', pending_cents: 100000 }),
    ]);
    expect(list.expenses).toEqual([
      expect.objectContaining({ item_kind: 'payable', amount_cents: 30000, pending_cents: 0 }),
    ]);
  });

  it('no cartão quem recebe é a fatura, e "eu" não devo a mim', async () => {
    const s = await setup();
    const card = await makeAccount(s.ws, {
      name: 'Inter',
      kind: 'credit_card',
      closing_day: 3,
      due_day: 10,
    });
    await post(s, { type: 'expense', account_id: card.id, due_date: undefined });
    const { rows } = await asOwner<{ id: string }>(
      'SELECT id FROM people WHERE workspace_id = $1 AND is_self',
      [s.ws.id],
    );
    await post(s, { description: 'Freela', counterparty_person_id: rows[0]!.id });

    const list = await checklist(s);
    expect(list.expenses.map((i) => i.item_kind)).toEqual(['statement']);
    expect(list.incomes.map((i) => [i.item_kind, i.label])).toEqual([['transaction', 'Freela']]);
    expect((await statement(s)).cycle).toBeUndefined();
  });

  it('despesa que outra pessoa pagou conta só na conta de quem pagou', async () => {
    const s = await setup();
    const mae = await makePerson(s.ws, { name: 'Mãe' });
    await post(s, {
      type: 'expense',
      amount_cents: 5000,
      due_date: undefined,
      paid_by_person_id: mae.id,
    });
    const list = await checklist(s);
    expect(list.expenses.map((i) => [i.label, i.pending_cents])).toEqual([['Mãe', 5000]]);
    expect(list.incomes).toEqual([]);
  });

  it('fechar o ciclo passa a receita não paga para o seguinte, e ela não aparece como paga', async () => {
    const s = await setup();
    const id = await post(s);
    const close = await call(s, 'POST', `/cycles/${s.dec.id}/close`);
    expect(close.json()).toMatchObject({
      pending_items: [],
      carryovers: [{ kind: 'person', label: 'Pai', amount_cents: 100000 }],
    });
    expect(await listed(s, id)).toMatchObject({ is_settled: false });
    expect((await checklist(s, s.jan)).incomes).toEqual([
      expect.objectContaining({ label: 'Pai', pending_cents: 100000 }),
    ]);
  });

  it('o combinado desconta só o que ela pagou, e não o que eu paguei a ela', async () => {
    const s = await setup();
    await post(s);
    await post(s, { type: 'expense', amount_cents: 30000, due_date: undefined });
    await call(s, 'PUT', `/cycles/${s.dec.id}/people/${s.pai.id}/agreement`, {
      amount_cents: 60000,
    });
    expect((await checklist(s)).incomes[0]).toMatchObject({ pending_cents: 60000 });
    await settle(s, { amount_cents: 50000 });
    expect((await checklist(s)).incomes[0]).toMatchObject({ pending_cents: 10000 });
    expect((await checklist(s, s.jan)).incomes[0]).toMatchObject({ pending_cents: 40000 });
  });

  it('recorrente com pessoa entra na conta dela, e o filtro por pessoa traz o lançamento', async () => {
    const s = await setup();
    const res = await call(s, 'POST', '/recurring-templates', {
      type: 'income',
      description: 'Mesada',
      amount_cents: 100000,
      day_of_month: 10,
      counterparty_person_id: s.pai.id,
      starts_on_month: '2026-12-01',
      apply_to_open_cycles: true,
    });
    expect(res.statusCode, res.body).toBe(201);

    for (const cycle of [s.dec, s.jan]) {
      expect((await checklist(s, cycle)).incomes).toEqual([
        expect.objectContaining({ item_kind: 'receivable', label: 'Pai', pending_cents: 100000 }),
      ]);
    }
    const found = await call(s, 'GET', `/transactions?person_id=${s.pai.id}`);
    expect(found.json<{ items: Tx[] }>().items).toHaveLength(2);
  });
});
