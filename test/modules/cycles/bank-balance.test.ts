import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeAccount,
  makeCycle,
  makeGoal,
  makeGoalPlan,
  makePerson,
  makeRegisteredUser,
  makeTransaction,
  makeUser,
} from '../../helpers/factories.js';

interface Summary {
  bank_balance_cents: number | null;
  pending_income_cents: number;
  pending_expense_cents: number;
  projected_balance_cents: number;
  total_income_cents: number;
  total_expense_cents: number;
}

interface ErrorBody {
  error: { code: string; details?: { issue: string }[] };
}

describe('saldo no banco do ciclo (BE-194)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /** dez-26 aberto e jan-27 planejado; em dezembro, R$ 500,00 a receber e R$ 200,00 a pagar. */
  const setup = async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const dec = await makeCycle(ws, {
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      status: 'open',
    });
    const jan = await makeCycle(ws, { start_date: '2027-01-05', end_date: '2027-02-04' });
    const salary = await makeTransaction(ws, { cycle: dec, type: 'income', amount_cents: 50000 });
    const bill = await makeTransaction(ws, { cycle: dec, amount_cents: 20000 });
    return { ana, ws, dec, jan, salary, bill };
  };
  type Setup = Awaited<ReturnType<typeof setup>>;
  type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

  const call = async (
    s: Setup,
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

  /** Chama e confere que deu certo. */
  const ok = async (s: Setup, method: Method, path: string, payload?: object) => {
    const res = await call(s, method, path, payload);
    expect(res.statusCode, `${method} ${path}: ${res.body}`).toBeLessThan(300);
    return res;
  };

  const path = (cycle: { id: string }) => `/cycles/${cycle.id}/bank-balance`;
  const inform = async (s: Setup, cents: number, cycle = s.dec) =>
    (await ok(s, 'PUT', path(cycle), { balance_cents: cents })).json<Summary>();
  const adjust = async (s: Setup, cents: number) =>
    (await ok(s, 'POST', `${path(s.dec)}/adjust`, { amount_cents: cents })).json<Summary>();
  const summary = async (s: Setup, cycle: { id: string } = s.dec) =>
    (await ok(s, 'GET', `/cycles/${cycle.id}/summary`)).json<Summary>();
  /** `[no banco, projetado]`. */
  const balances = async (s: Setup, cycle: { id: string } = s.dec) => {
    const body = await summary(s, cycle);
    return [body.bank_balance_cents, body.projected_balance_cents];
  };

  it('o exemplo da issue: informar, pagar, desmarcar, receber e tirar à mão', async () => {
    const s = await setup();
    const before = await summary(s);
    expect(before).toMatchObject({ bank_balance_cents: null, projected_balance_cents: 30000 });

    expect(await inform(s, 100000)).toEqual({
      ...before,
      bank_balance_cents: 100000,
      projected_balance_cents: 130000,
    });

    await ok(s, 'POST', `/transactions/${s.bill.id}/settle`);
    expect(await balances(s)).toEqual([80000, 130000]);
    await ok(s, 'DELETE', `/transactions/${s.bill.id}/settle`);
    expect(await balances(s)).toEqual([100000, 130000]);

    await ok(s, 'POST', `/transactions/${s.salary.id}/settle`);
    expect(await balances(s)).toEqual([150000, 130000]);

    expect(await adjust(s, -5000)).toMatchObject({
      bank_balance_cents: 145000,
      projected_balance_cents: 125000,
    });
    expect(await adjust(s, 2000)).toMatchObject({ bank_balance_cents: 147000 });

    // Os totais do ciclo não contam o saldo.
    expect(await summary(s)).toMatchObject({
      total_income_cents: before.total_income_cents,
      total_expense_cents: before.total_expense_cents,
    });
  });

  it('o que já estava marcado não é descontado, e corrigir o saldo vale a partir de agora', async () => {
    const s = await setup();
    await ok(s, 'POST', `/transactions/${s.bill.id}/settle`);
    await inform(s, 100000);
    expect(await balances(s)).toEqual([100000, 150000]);
    await ok(s, 'POST', `/transactions/${s.salary.id}/settle`);
    await inform(s, 90000);
    expect(await balances(s)).toEqual([90000, 90000]);
  });

  it('editar e excluir um item já pago corrige o saldo', async () => {
    const s = await setup();
    await inform(s, 100000);
    await ok(s, 'POST', `/transactions/${s.bill.id}/settle`);
    await ok(s, 'PATCH', `/transactions/${s.bill.id}`, { amount_cents: 25000 });
    expect(await balances(s)).toEqual([75000, 125000]);
    await ok(s, 'DELETE', `/transactions/${s.bill.id}`);
    expect(await balances(s)).toEqual([100000, 150000]);
  });

  it('fatura: paga em parte, inteira e com outro valor', async () => {
    const s = await setup();
    const card = await makeAccount(s.ws, { name: 'Nubank', kind: 'credit_card' });
    const { rows } = await asOwner<{ id: string }>(
      `INSERT INTO account_statements (workspace_id, account_id, cycle_id) VALUES ($1, $2, $3)
       RETURNING id`,
      [s.ws.id, card.id, s.dec.id],
    );
    const settle = `/statements/${rows[0]!.id}/settle`;
    await inform(s, 100000);
    await makeTransaction(s.ws, { cycle: s.dec, account_id: card.id, amount_cents: 40000 });
    expect(await balances(s)).toEqual([100000, 90000]);

    await ok(s, 'POST', settle, { settled_amount_cents: 10000 });
    expect(await balances(s)).toEqual([90000, 90000]);
    await ok(s, 'POST', settle);
    expect(await balances(s)).toEqual([60000, 90000]);
    // Pagou a mais: o dinheiro saiu de verdade.
    await ok(s, 'DELETE', settle);
    await ok(s, 'POST', settle, { settled_amount_cents: 41000 });
    expect(await balances(s)).toEqual([59000, 89000]);
    await ok(s, 'DELETE', settle);
    expect(await balances(s)).toEqual([100000, 90000]);
  });

  it('pessoas: acerto recebido, com combinado, e acerto pago', async () => {
    const s = await setup();
    const lais = await makePerson(s.ws, { name: 'Laís' });
    const pai = await makePerson(s.ws, { name: 'Pai' });
    const owe = await makeTransaction(s.ws, { cycle: s.dec, type: 'income', amount_cents: 300000 });
    const pay = await makeTransaction(s.ws, { cycle: s.dec, amount_cents: 7000 });
    for (const [t, person] of [
      [owe, lais],
      [pay, pai],
    ] as const) {
      await asOwner('UPDATE transactions SET counterparty_person_id = $2 WHERE id = $1', [
        t.id,
        person.id,
      ]);
    }
    await ok(s, 'PUT', `/cycles/${s.dec.id}/people/${lais.id}/agreement`, {
      amount_cents: 100000,
    });
    await inform(s, 100000);
    // O que passa do combinado não conta como recebido.
    const projected = 100000 + 50000 + 100000 - 20000 - 7000;
    expect(await balances(s)).toEqual([100000, projected]);

    const settlement = (person: { id: string }, amount_cents: number) =>
      ok(s, 'POST', '/settlements', { person_id: person.id, cycle_id: s.dec.id, amount_cents });
    await settlement(lais, 60000);
    expect(await balances(s)).toEqual([160000, projected]);
    await settlement(pai, -7000);
    expect(await balances(s)).toEqual([153000, projected]);
  });

  it('receita e despesa com uma pessoa, marcadas no lançamento', async () => {
    const s = await setup();
    const pai = await makePerson(s.ws, { name: 'Pai' });
    await asOwner('UPDATE transactions SET counterparty_person_id = $2 WHERE id = $1', [
      s.salary.id,
      pai.id,
    ]);
    await inform(s, 100000);
    await ok(s, 'POST', `/transactions/${s.salary.id}/settle`);
    expect(await balances(s)).toEqual([150000, 130000]);
  });

  it('reservas: o aporte sai do banco e a retirada volta', async () => {
    const s = await setup();
    const goal = await makeGoal(s.ws, { initial_balance_cents: 90000 });
    await makeGoalPlan(s.ws, goal, s.dec, 30000);
    await inform(s, 100000);
    expect(await balances(s)).toEqual([100000, 100000]);
    const move = (payload: object) =>
      ok(s, 'POST', `/goals/${goal.id}/movements`, { cycle_id: s.dec.id, ...payload });
    await move({ fulfill_plan: true });
    expect(await balances(s)).toEqual([70000, 100000]);
    await move({ amount_cents: -10000 });
    expect((await balances(s))[0]).toBe(80000);
  });

  describe('de um ciclo para o outro', () => {
    /** Banco em R$ 800,00 em dezembro, e uma conta de janeiro já paga. */
    const withBalance = async () => {
      const s = await setup();
      await inform(s, 100000);
      await ok(s, 'POST', `/transactions/${s.bill.id}/settle`);
      const early = await makeTransaction(s.ws, { cycle: s.jan, amount_cents: 1000 });
      await ok(s, 'POST', `/transactions/${early.id}/settle`);
      return s;
    };

    it('planejado não tem saldo; abrir com close_current leva o de agora', async () => {
      const s = await withBalance();
      expect(await balances(s, s.jan)).toEqual([null, 0]);
      await ok(s, 'POST', `/cycles/${s.jan.id}/open`, { close_current: true });
      expect(await balances(s, s.jan)).toEqual([80000, 80000]);
      // O que fechou guarda o último valor.
      expect((await balances(s))[0]).toBe(80000);
    });

    it('fechar antes e abrir depois', async () => {
      const s = await withBalance();
      await ok(s, 'POST', `/cycles/${s.dec.id}/close`);
      await ok(s, 'POST', `/cycles/${s.jan.id}/open`);
      expect((await balances(s, s.jan))[0]).toBe(80000);
    });

    it('criar o ciclo já aberto', async () => {
      const s = await withBalance();
      const res = await ok(s, 'POST', '/cycles', {
        reference_month: '2027-02-01',
        status: 'open',
        close_current: true,
      });
      const { cycle } = res.json<{ cycle: { id: string } }>();
      expect(await balances(s, cycle)).toEqual([80000, 80000]);
    });

    it('reabrir e abrir de novo leva o saldo do ciclo que estava aberto', async () => {
      const s = await withBalance();
      await ok(s, 'POST', `/cycles/${s.jan.id}/open`, { close_current: true });
      await inform(s, 55000, s.jan);
      await ok(s, 'POST', `/cycles/${s.dec.id}/reopen`);
      await ok(s, 'POST', `/cycles/${s.dec.id}/open`, { close_current: true });
      expect((await balances(s))[0]).toBe(55000);
    });

    it('sem saldo informado, nada passa', async () => {
      const s = await setup();
      await ok(s, 'POST', `/cycles/${s.jan.id}/open`, { close_current: true });
      expect((await balances(s, s.jan))[0]).toBeNull();
    });
  });

  it('remover volta ao projetado sem o saldo, e repetir não falha', async () => {
    const s = await setup();
    await inform(s, 100000);
    for (let i = 0; i < 2; i++) {
      expect((await call(s, 'DELETE', path(s.dec))).statusCode).toBe(204);
      expect(await balances(s)).toEqual([null, 30000]);
    }
    const res = await call(s, 'POST', `${path(s.dec)}/adjust`, { amount_cents: 100 });
    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error.details).toEqual([{ issue: 'no_bank_balance' }]);
  });

  it('aceita saldo zero e negativo; recusa ajuste 0 e valor quebrado', async () => {
    const s = await setup();
    expect((await inform(s, 0)).bank_balance_cents).toBe(0);
    expect((await adjust(s, -100)).bank_balance_cents).toBe(-100);
    expect((await inform(s, -5000)).projected_balance_cents).toBe(25000);
    expect((await call(s, 'PUT', path(s.dec), { balance_cents: 1.5 })).statusCode).toBe(400);
    expect((await call(s, 'POST', `${path(s.dec)}/adjust`, { amount_cents: 0 })).statusCode).toBe(
      400,
    );
  });

  it('só o ciclo atual: planejado 422, fechado 409, inexistente e de outro espaço 404', async () => {
    const s = await setup();
    const other = await setup();
    const status = async (cycle: { id: string }) => {
      const res = await call(s, 'PUT', path(cycle), { balance_cents: 1 });
      return [res.statusCode, res.json<ErrorBody>().error.details?.[0]?.issue];
    };
    expect(await status(s.jan)).toEqual([422, 'not_open']);
    expect((await status(other.dec))[0]).toBe(404);
    await ok(s, 'POST', `/cycles/${s.dec.id}/close`);
    expect((await status(s.dec))[0]).toBe(409);
    expect((await call(s, 'DELETE', path(s.dec))).statusCode).toBe(409);
  });

  it('viewer vê e não muda', async () => {
    const s = await setup();
    await inform(s, 100000);
    const bia = await makeUser();
    await addMember(s.ws, bia, 'viewer');
    const seen = await call(s, 'GET', `/cycles/${s.dec.id}/summary`, undefined, bia);
    expect(seen.json<Summary>().bank_balance_cents).toBe(100000);
    const res = await call(s, 'PUT', path(s.dec), { balance_cents: 1 }, bia);
    expect(res.statusCode).toBe(403);
  });

  it('dois ajustes ao mesmo tempo somam os dois', async () => {
    const s = await setup();
    await inform(s, 100000);
    await Promise.all([adjust(s, -1000), adjust(s, -2000), adjust(s, 500)]);
    expect((await balances(s))[0]).toBe(97500);
  });

  it('o histórico mostra o saldo, sem o campo interno', async () => {
    const s = await setup();
    await inform(s, 100000);
    await ok(s, 'POST', `/transactions/${s.bill.id}/settle`);
    await adjust(s, -5000);
    const { rows } = await asOwner<{ before: object; after: object }>(
      `SELECT before, after FROM audit_log WHERE table_name = 'cycles' AND action = 'UPDATE'
        ORDER BY id`,
    );
    expect(rows).toEqual([
      { before: { bank_balance_cents: null }, after: { bank_balance_cents: 100000 } },
      { before: { bank_balance_cents: 100000 }, after: { bank_balance_cents: 75000 } },
    ]);
  });
});
