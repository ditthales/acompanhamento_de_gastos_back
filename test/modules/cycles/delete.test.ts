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
  makeGoal,
  makePerson,
  makeRegisteredUser,
  makeTransaction,
  makeUser,
} from '../../helpers/factories.js';

/** Tabelas com conteúdo de um ciclo. */
const CYCLE_TABLES = [
  'transactions',
  'account_statements',
  'settlements',
  'person_cycle_agreements',
  'budgets',
  'budget_closures',
  'goal_cycle_plans',
  'goal_movements',
];

const EMPTY = {
  manual_transactions_count: 0,
  manual_expense_cents: 0,
  manual_income_cents: 0,
  settled_count: 0,
  settlements_count: 0,
  goal_movements_count: 0,
  adjustments_count: 0,
};

interface Item {
  item_kind: string;
  item_id: string;
  label: string;
}

describe('DELETE {ws}/cycles/{id} (BE-179)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /** dez-26 aberto; cartão, conta corrente, um recorrente, uma prestação, uma reserva e a Mãe. */
  const setup = async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const dec = await makeCycle(ws, {
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      status: 'open',
    });
    const card = await makeAccount(ws, {
      name: 'Nubank',
      kind: 'credit_card',
      closing_day: 3,
      due_day: 10,
    });
    const checking = await makeAccount(ws, { name: 'Corrente', kind: 'checking' });
    const mae = await makePerson(ws, { name: 'Mãe' });
    const s = { ana, ws, dec, card, checking, mae };
    await call(s, 'POST', '/recurring-templates', {
      type: 'expense',
      description: 'Condomínio',
      amount_cents: 65000,
      day_of_month: 10,
      starts_on_month: '2027-01-01',
    });
    await call(s, 'POST', '/installment-plans', {
      description: 'Notebook',
      account_id: checking.id,
      installments_count: 12,
      installment_amount_cents: 28063,
      first_reference_month: '2026-12-01',
    });
    return s;
  };
  type S = Awaited<ReturnType<typeof setup>>;
  type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

  const send = async (
    s: Pick<S, 'ana' | 'ws'>,
    method: Method,
    path: string,
    payload?: object,
    user: { id: string } = s.ana,
  ) =>
    app.inject({
      method,
      url: `/v1/workspaces/${s.ws.id}${path}`,
      headers: await login(user),
      ...(payload ? { payload } : {}),
    });

  const call = async <T>(
    s: Pick<S, 'ana' | 'ws'>,
    method: Method,
    path: string,
    payload?: object,
  ) => {
    const res = await send(s, method, path, payload);
    expect(res.statusCode, res.body).toBeLessThan(300);
    return (res.body ? res.json() : undefined) as T;
  };

  /** Cria pela API, para o ciclo nascer com tudo o que é automático. */
  const newCycle = async (s: S, reference_month: string) =>
    (
      await call<{ cycle: { id: string }; generated: Record<string, number> }>(
        s,
        'POST',
        '/cycles',
        { reference_month, status: 'planned' },
      )
    ).cycle;

  const preview = (s: S, id: string) => call(s, 'GET', `/cycles/${id}/deletion-preview`);
  const remove = (s: S, id: string) => send(s, 'DELETE', `/cycles/${id}`);
  const checklist = async (s: S, id: string) => {
    const body = await call<{ expenses: Item[]; incomes: Item[] }>(
      s,
      'GET',
      `/cycles/${id}/checklist`,
    );
    return [...body.expenses, ...body.incomes];
  };

  const leftovers = async (cycleId: string) => {
    const counts: Record<string, number> = {};
    for (const table of CYCLE_TABLES) {
      const { rows } = await asOwner<{ n: number }>(
        `SELECT count(*)::int AS n FROM ${table} WHERE cycle_id = $1`,
        [cycleId],
      );
      counts[table] = rows[0]!.n;
    }
    return counts;
  };

  it('só com itens automáticos: prévia zerada; some, e recriar o mês gera tudo de novo', async () => {
    const s = await setup();
    const jan = await newCycle(s, '2027-01-01');
    const before = (await checklist(s, jan.id)).map((i) => i.label).sort();
    expect(before).toEqual(expect.arrayContaining(['Condomínio', 'Notebook', 'Nubank']));
    // Recorrente apagado só neste ciclo: a linha dele ainda aponta para o ciclo.
    const item = (await checklist(s, jan.id)).find((i) => i.label === 'Condomínio')!;
    await call(s, 'DELETE', `/transactions/${item.item_id}`);

    expect(await preview(s, jan.id)).toEqual(EMPTY);
    const res = await remove(s, jan.id);
    expect(res.statusCode, res.body).toBe(204);

    expect((await send(s, 'GET', `/cycles/${jan.id}`)).statusCode).toBe(404);
    expect((await remove(s, jan.id)).statusCode).toBe(404);
    const { items } = await call<{ items: { id: string }[] }>(s, 'GET', '/cycles');
    expect(items.map((c) => c.id)).toEqual([s.dec.id]);

    const again = await newCycle(s, '2027-01-01');
    expect((await checklist(s, again.id)).map((i) => i.label).sort()).toEqual(before);
  });

  it('com o que foi feito à mão: a prévia conta sem apagar, e a exclusão leva tudo', async () => {
    const s = await setup();
    const jan = await newCycle(s, '2027-01-01');
    const goal = await makeGoal(s.ws, { name: 'Viagem' });
    const category = await makeCategory(s.ws, { name: 'Mercado' });
    const manual = (body: object) =>
      call<{ id: string }>(s, 'POST', '/transactions', {
        cycle_id: jan.id,
        occurred_on: '2027-01-10',
        account_id: s.checking.id,
        ...body,
      });
    await manual({ type: 'expense', description: 'Mercado', amount_cents: 30000 });
    await manual({ type: 'expense', description: 'Farmácia', amount_cents: 5000 });
    await manual({ type: 'income', description: 'Freela', amount_cents: 80000 });
    const items = await checklist(s, jan.id);
    const id = (label: string) => items.find((i) => i.label === label)!.item_id;
    // Pago à mão conta só como lançamento; o recorrente pago e a fatura paga, como pagos.
    await call(s, 'POST', `/transactions/${id('Farmácia')}/settle`);
    await call(s, 'POST', `/transactions/${id('Condomínio')}/settle`);
    await call(s, 'POST', `/statements/${id('Nubank')}/settle`, { settled_amount_cents: 100 });
    await call(s, 'POST', '/settlements', {
      person_id: s.mae.id,
      cycle_id: jan.id,
      amount_cents: 10000,
      settled_on: '2027-01-12',
    });
    await call(s, 'POST', `/goals/${goal.id}/movements`, {
      cycle_id: jan.id,
      amount_cents: 20000,
      occurred_on: '2027-01-12',
    });
    await call(s, 'PUT', `/cycles/${jan.id}/people/${s.mae.id}/agreement`, { amount_cents: 5000 });
    await asOwner(
      `INSERT INTO budgets (workspace_id, category_id, cycle_id, amount_cents)
       VALUES ($1, $2, $3, 50000)`,
      [s.ws.id, category.id, jan.id],
    );
    // Fechada com o valor real e com data ajustada: um ajuste só (BE-197).
    await asOwner(
      `UPDATE account_statements
          SET custom_dates = true, closed_on = closing_date, closed_amount_cents = 100
        WHERE id = $1`,
      [id('Nubank')],
    );
    const other = await makeTransaction(s.ws, { cycle: s.dec, amount_cents: 1234 });

    const stored = await leftovers(jan.id);
    expect(await preview(s, jan.id)).toEqual({
      manual_transactions_count: 3,
      manual_expense_cents: 35000,
      manual_income_cents: 80000,
      settled_count: 2,
      settlements_count: 1,
      goal_movements_count: 1,
      adjustments_count: 3,
    });
    expect(await leftovers(jan.id)).toEqual(stored);

    expect((await remove(s, jan.id)).statusCode).toBe(204);
    expect(await leftovers(jan.id)).toEqual(Object.fromEntries(CYCLE_TABLES.map((t) => [t, 0])));
    // O ciclo atual, os cadastros e a reserva continuam.
    const labels = (await checklist(s, s.dec.id)).map((i) => i.label);
    expect(labels).toContain('Notebook');
    expect((await send(s, 'GET', `/transactions/${other.id}`)).statusCode).toBe(200);
    expect((await send(s, 'GET', `/goals/${goal.id}`)).statusCode).toBe(200);
  });

  it('ciclo atual e ciclo fechado: 422 not_planned, sem mudar nada; reaberto pode', async () => {
    const s = await setup();
    const nov = await makeCycle(s.ws, {
      start_date: '2026-11-05',
      end_date: '2026-12-04',
      status: 'closed',
    });
    for (const cycle of [s.dec, nov]) {
      for (const [method, path] of [
        ['GET', `/cycles/${cycle.id}/deletion-preview`],
        ['DELETE', `/cycles/${cycle.id}`],
      ] as const) {
        const res = await send(s, method, path);
        expect(res.statusCode).toBe(422);
        expect(res.json()).toMatchObject({
          error: { code: 'BUSINESS_RULE', details: [{ issue: 'not_planned' }] },
        });
      }
      expect((await send(s, 'GET', `/cycles/${cycle.id}`)).statusCode).toBe(200);
    }

    await call(s, 'POST', `/cycles/${nov.id}/reopen`);
    expect((await remove(s, nov.id)).statusCode).toBe(204);
  });

  describe('o que veio de um ciclo fechado', () => {
    /** Fecha dez com jan de destino: a Mãe devendo R$ 90,00 e R$ 60,00 da fatura por pagar. */
    const carried = async () => {
      const s = await setup();
      const jan = await newCycle(s, '2027-01-01');
      await asOwner(
        `INSERT INTO account_statements (workspace_id, account_id, cycle_id) VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING`,
        [s.ws.id, s.card.id, s.dec.id],
      );
      const buy = await makeTransaction(s.ws, {
        cycle: s.dec,
        account_id: s.card.id,
        amount_cents: 10000,
      });
      await asOwner(
        `INSERT INTO transaction_shares (workspace_id, transaction_id, person_id, amount_cents)
         VALUES ($1, $2, $3, 9000)`,
        [s.ws.id, buy.id, s.mae.id],
      );
      const statement = (await checklist(s, s.dec.id)).find((i) => i.label === 'Nubank')!;
      await call(s, 'POST', `/statements/${statement.item_id}/settle`, {
        settled_amount_cents: 4000,
      });
      await call(s, 'POST', `/cycles/${s.dec.id}/close`);
      expect(await carryovers(s)).toEqual([
        { to: jan.id, amount: 6000 },
        { to: jan.id, amount: 9000 },
      ]);
      return { ...s, jan };
    };
    const carryovers = async (s: S) =>
      (
        await asOwner<{ to: string; amount: number }>(
          `SELECT to_cycle_id AS to, amount_cents::int AS amount FROM balance_carryovers
            WHERE workspace_id = $1 ORDER BY amount_cents`,
          [s.ws.id],
        )
      ).rows;

    it('passa para o próximo ciclo não fechado', async () => {
      const s = await carried();
      const feb = await newCycle(s, '2027-02-01');

      expect((await remove(s, s.jan.id)).statusCode).toBe(204);

      expect(await carryovers(s)).toEqual([
        { to: feb.id, amount: 6000 },
        { to: feb.id, amount: 9000 },
      ]);
    });

    it('sem próximo ciclo, espera e entra no próximo que for criado', async () => {
      const s = await carried();

      expect((await remove(s, s.jan.id)).statusCode).toBe(204);
      expect(await carryovers(s)).toEqual([]);

      const again = await newCycle(s, '2027-01-01');
      expect(await carryovers(s)).toEqual([
        { to: again.id, amount: 6000 },
        { to: again.id, amount: 9000 },
      ]);
    });
  });

  it('viewer: 403; ciclo de outro espaço ou inexistente: 404', async () => {
    const s = await setup();
    const jan = await newCycle(s, '2027-01-01');
    const bia = await makeUser();
    await addMember(s.ws, bia, 'viewer');
    expect((await send(s, 'DELETE', `/cycles/${jan.id}`, undefined, bia)).statusCode).toBe(403);
    expect(
      (await send(s, 'GET', `/cycles/${jan.id}/deletion-preview`, undefined, bia)).statusCode,
    ).toBe(403);

    const eva = await makeRegisteredUser();
    const theirs = await makeCycle(
      { id: eva.workspaceId },
      { start_date: '2027-01-05', end_date: '2027-02-04' },
    );
    for (const id of [theirs.id, randomUUID()]) {
      expect((await remove(s, id)).statusCode).toBe(404);
      expect((await send(s, 'GET', `/cycles/${id}/deletion-preview`)).statusCode).toBe(404);
    }
    expect((await send(s, 'GET', `/cycles/${jan.id}`)).statusCode).toBe(200);
  });
});
