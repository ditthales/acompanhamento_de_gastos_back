import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeCycle,
  makePerson,
  makeRegisteredUser,
  makeTransaction,
  type TestCycle,
} from '../../helpers/factories.js';

interface Item {
  item_kind: string;
  item_id: string;
  amount_cents: number;
  pending_cents: number;
  is_settled: boolean;
  agreed_cents: number | null;
  carried_in_cents: number;
  forecast_in_cents: number;
}

interface ErrorBody {
  error: { code: string; details?: { issue: string }[] };
}

describe('PUT e DELETE {ws}/cycles/{id}/people/{personId}/agreement (BE-114)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /** nov-26 aberto, dez-26 planejado, e a Laís devendo R$ 2.300,00 em novembro. */
  const setup = async (withDec = true) => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const nov = await makeCycle(ws, {
      start_date: '2026-11-05',
      end_date: '2026-12-04',
      status: 'open',
    });
    const dec = withDec
      ? await makeCycle(ws, { start_date: '2026-12-05', end_date: '2027-01-04' })
      : undefined;
    const lais = await makePerson(ws, { name: 'Laís' });
    await owe(ws, nov, lais.id, 230000);
    return { ana, ws, nov, dec: dec!, lais };
  };
  type Setup = Awaited<ReturnType<typeof setup>>;

  const owe = async (ws: { id: string }, cycle: TestCycle, personId: string, cents: number) => {
    const t = await makeTransaction(ws, { cycle, amount_cents: cents });
    // Pago na hora: só o que a pessoa me deve conta no resumo.
    await asOwner('UPDATE transactions SET settled_at = now() WHERE id = $1', [t.id]);
    await asOwner(
      `INSERT INTO transaction_shares (workspace_id, transaction_id, person_id, amount_cents)
       VALUES ($1, $2, $3, $4)`,
      [ws.id, t.id, personId, cents],
    );
  };

  const call = async (
    s: Setup,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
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

  const agreementPath = (cycle: { id: string }, personId: string) =>
    `/cycles/${cycle.id}/people/${personId}/agreement`;

  const agree = async (s: Setup, cycle: { id: string }, cents: number) => {
    const res = await call(s, 'PUT', agreementPath(cycle, s.lais.id), { amount_cents: cents });
    expect(res.statusCode, res.body).toBe(200);
    return res.json<Record<string, unknown>>();
  };

  const receive = async (s: Setup, cycle: { id: string }, cents: number) => {
    const res = await call(s, 'POST', '/settlements', {
      person_id: s.lais.id,
      cycle_id: cycle.id,
      amount_cents: cents,
    });
    expect(res.statusCode, res.body).toBe(201);
  };

  const close = async (s: Setup, cycle: { id: string }) =>
    expect((await call(s, 'POST', `/cycles/${cycle.id}/close`)).statusCode).toBe(200);

  /** O item da Laís no checklist do ciclo; confere também que o resumo bate com ele. */
  const item = async (s: Setup, cycle: { id: string }) => {
    const list = (await call(s, 'GET', `/cycles/${cycle.id}/checklist`)).json<{
      incomes: Item[];
      expenses: Item[];
    }>();
    // Quem pagou a mais tem dois itens: o recebido, quitado, e o que eu devo.
    const items = [...list.expenses, ...list.incomes].filter((i) => i.item_id === s.lais.id);
    const found = items.find((i) => !i.is_settled) ?? items[0];
    const summary = (await call(s, 'GET', `/cycles/${cycle.id}/summary`)).json<{
      projected_balance_cents: number;
    }>();
    const signed = !found ? 0 : found.pending_cents * (found.item_kind === 'payable' ? -1 : 1);
    expect(summary.projected_balance_cents).toBe(signed);
    return found;
  };

  it('o exemplo inteiro: combinar, receber e fechar, conferindo os dois ciclos', async () => {
    const s = await setup();
    await owe(s.ws, s.dec, s.lais.id, 50000);

    expect(await agree(s, s.nov, 140000)).toEqual({
      person_id: s.lais.id,
      cycle_id: s.nov.id,
      agreed_cents: 140000,
      balance_cents: 230000,
      forecast_in_cents: 0,
      pending_cents: 140000,
      deferred_cents: 90000,
    });
    expect(await item(s, s.nov)).toMatchObject({
      item_kind: 'receivable',
      amount_cents: 230000,
      pending_cents: 140000,
      is_settled: false,
      agreed_cents: 140000,
    });
    const dec = {
      item_kind: 'receivable',
      amount_cents: 140000,
      pending_cents: 140000,
      agreed_cents: null,
    };
    expect(await item(s, s.dec)).toMatchObject({
      ...dec,
      forecast_in_cents: 90000,
      carried_in_cents: 0,
    });

    await receive(s, s.nov, 140000);
    expect(await item(s, s.nov)).toMatchObject({
      amount_cents: 230000,
      pending_cents: 0,
      is_settled: true,
    });
    expect(await item(s, s.dec)).toMatchObject({ ...dec, forecast_in_cents: 90000 });

    await close(s, s.nov);
    expect(await item(s, s.nov)).toMatchObject({ amount_cents: 140000, pending_cents: 0 });
    expect(await item(s, s.dec)).toMatchObject({
      ...dec,
      forecast_in_cents: 0,
      carried_in_cents: 90000,
    });
  });

  describe('total de receitas do ciclo (BE-186)', () => {
    const summary = async (s: Setup, cycle: { id: string }) =>
      (await call(s, 'GET', `/cycles/${cycle.id}/summary`)).json<Record<string, number>>();

    it('conta só o combinado, e o resto entra uma vez só, no próximo ciclo', async () => {
      const s = await setup();
      await makeTransaction(s.ws, { cycle: s.nov, type: 'income', amount_cents: 500000 });
      await makeTransaction(s.ws, { cycle: s.nov, amount_cents: 650000 });
      const before = await summary(s, s.nov);
      expect(before).toMatchObject({ total_income_cents: 730000, deferred_income_cents: 0 });

      await agree(s, s.nov, 100000);

      expect(await summary(s, s.nov)).toEqual({
        ...before,
        pending_income_cents: 600000,
        projected_balance_cents: -50000,
        total_income_cents: 600000,
        deferred_income_cents: 130000,
      });
      expect(await summary(s, s.dec)).toMatchObject({
        total_income_cents: 130000,
        deferred_income_cents: 0,
      });

      // Dois combinados seguidos: 1.000 + 400 + 900, a dívida inteira, sem repetir.
      const jan = await makeCycle(s.ws, { start_date: '2027-01-05', end_date: '2027-02-04' });
      await agree(s, s.dec, 40000);
      expect(await summary(s, s.dec)).toMatchObject({
        total_income_cents: 40000,
        deferred_income_cents: 90000,
      });
      expect(await summary(s, jan)).toMatchObject({ total_income_cents: 90000 });
    });

    it('receber o combinado não muda o total; receber a mais soma só o excedente', async () => {
      const s = await setup();
      await agree(s, s.nov, 100000);

      await receive(s, s.nov, 100000);
      expect(await summary(s, s.nov)).toMatchObject({
        pending_income_cents: 0,
        total_income_cents: 100000,
        deferred_income_cents: 130000,
      });

      await receive(s, s.nov, 30000);
      expect(await summary(s, s.nov)).toMatchObject({
        total_income_cents: 130000,
        deferred_income_cents: 100000,
      });
    });

    it('fechar não muda o total, e o que eu devo a alguém não entra no desconto', async () => {
      const s = await setup();
      const mae = await makePerson(s.ws, { name: 'Mãe' });
      const bought = await call(s, 'POST', '/transactions', {
        type: 'expense',
        cycle_id: s.nov.id,
        description: 'Farmácia',
        amount_cents: 7000,
        occurred_on: '2026-11-10',
        paid_by_person_id: mae.id,
      });
      expect(bought.statusCode, bought.body).toBe(201);
      const path = agreementPath(s.nov, mae.id);
      expect((await call(s, 'PUT', path, { amount_cents: 1000 })).statusCode).toBe(200);
      await agree(s, s.nov, 100000);
      await receive(s, s.nov, 100000);
      const open = { total_income_cents: 100000, deferred_income_cents: 130000 };
      expect(await summary(s, s.nov)).toMatchObject(open);

      await close(s, s.nov);

      expect(await summary(s, s.nov)).toMatchObject({ ...open, deferred_income_cents: 0 });
      expect(await summary(s, s.dec)).toMatchObject({ total_income_cents: 130000 });
    });
  });

  it('recebimento parcial: falta o resto do combinado, e a previsão não muda', async () => {
    const s = await setup();
    await agree(s, s.nov, 140000);
    await receive(s, s.nov, 50000);

    expect(await item(s, s.nov)).toMatchObject({ amount_cents: 230000, pending_cents: 90000 });
    expect(await item(s, s.dec)).toMatchObject({ pending_cents: 90000, forecast_in_cents: 90000 });
  });

  it('receber mais que o combinado reduz a previsão', async () => {
    const s = await setup();
    await agree(s, s.nov, 140000);
    await receive(s, s.nov, 200000);

    expect(await item(s, s.nov)).toMatchObject({ amount_cents: 230000, pending_cents: 0 });
    expect(await item(s, s.dec)).toMatchObject({ pending_cents: 30000 });
  });

  it('compra nova aumenta o que passa para frente, não o combinado', async () => {
    const s = await setup();
    await agree(s, s.nov, 140000);
    await owe(s.ws, s.nov, s.lais.id, 10000);

    expect(await item(s, s.nov)).toMatchObject({ amount_cents: 240000, pending_cents: 140000 });
    expect(await item(s, s.dec)).toMatchObject({ pending_cents: 100000 });
  });

  it('PUT troca o combinado; maior que o saldo conta o saldo; 0 empurra tudo', async () => {
    const s = await setup();

    expect(await agree(s, s.nov, 999999)).toMatchObject({
      agreed_cents: 999999,
      pending_cents: 230000,
      deferred_cents: 0,
    });
    expect(await item(s, s.dec)).toBeUndefined();

    expect(await agree(s, s.nov, 0)).toMatchObject({ pending_cents: 0, deferred_cents: 230000 });
    expect(await item(s, s.nov)).toMatchObject({ amount_cents: 230000, is_settled: true });
    expect(await item(s, s.dec)).toMatchObject({ pending_cents: 230000 });
  });

  it('saldo negativo: o combinado fica guardado e não tem efeito', async () => {
    const s = await setup();
    await receive(s, s.nov, 250000);

    expect(await agree(s, s.nov, 140000)).toMatchObject({
      balance_cents: -20000,
      pending_cents: -20000,
      deferred_cents: 0,
    });
    expect(await item(s, s.nov)).toMatchObject({
      item_kind: 'payable',
      pending_cents: 20000,
      agreed_cents: 140000,
    });
    expect(await item(s, s.dec)).toBeUndefined();
  });

  it('remover o combinado volta ao normal, e repetir dá 204', async () => {
    const s = await setup();
    await agree(s, s.nov, 140000);

    for (let i = 0; i < 2; i++) {
      const res = await call(s, 'DELETE', agreementPath(s.nov, s.lais.id));
      expect(res.statusCode).toBe(204);
      expect(res.body).toBe('');
    }

    expect(await item(s, s.nov)).toMatchObject({ pending_cents: 230000, agreed_cents: null });
    expect(await item(s, s.dec)).toBeUndefined();
  });

  it('sem ciclo seguinte: deferred_cents aparece e nada quebra', async () => {
    const s = await setup(false);

    expect(await agree(s, s.nov, 140000)).toMatchObject({
      pending_cents: 140000,
      deferred_cents: 90000,
    });
    expect(await item(s, s.nov)).toMatchObject({ pending_cents: 140000 });
  });

  it('a previsão pula ciclo fechado e segue adiante (BE-184)', async () => {
    const s = await setup();
    const jan = await makeCycle(s.ws, { start_date: '2027-01-05', end_date: '2027-02-04' });
    const feb = await makeCycle(s.ws, { start_date: '2027-02-05', end_date: '2027-03-04' });
    await owe(s.ws, jan, s.lais.id, 50000);
    await close(s, s.dec);
    await agree(s, s.nov, 140000);

    // Combinado em janeiro: o que veio (90000) e o próprio (50000) menos 20000 vão para fevereiro.
    expect(await agree(s, jan, 20000)).toMatchObject({
      balance_cents: 50000,
      forecast_in_cents: 90000,
      pending_cents: 20000,
      deferred_cents: 120000,
    });
    expect(await item(s, s.dec)).toBeUndefined();
    expect(await item(s, jan)).toMatchObject({ amount_cents: 140000, pending_cents: 20000 });
    expect(await item(s, feb)).toMatchObject({ pending_cents: 120000, forecast_in_cents: 120000 });
  });

  it('o resto segue pelos ciclos planejados enquanto houver combinado (BE-184)', async () => {
    const s = await setup();
    const cycles = [s.dec];
    for (const [start_date, end_date] of [
      ['2027-01-05', '2027-02-04'],
      ['2027-02-05', '2027-03-04'],
      ['2027-03-05', '2027-04-04'],
    ] as const) {
      cycles.push(await makeCycle(s.ws, { start_date, end_date }));
    }
    const [dec, jan, feb, mar] = cycles as [TestCycle, TestCycle, TestCycle, TestCycle];
    await owe(s.ws, s.nov, s.lais.id, 270000); // 5.000,00 em novembro
    await owe(s.ws, dec, s.lais.id, 10000);
    await owe(s.ws, jan, s.lais.id, 20000);

    await agree(s, s.nov, 140000);
    await agree(s, dec, 140000);
    // Já pago em dezembro: o saldo do próprio ciclo fica negativo, e o resto segue igual.
    await receive(s, dec, 140000);
    expect(await item(s, dec)).toMatchObject({ pending_cents: 0, forecast_in_cents: 360000 });
    expect(await item(s, jan)).toMatchObject({ pending_cents: 250000, forecast_in_cents: 230000 });
    // Sem combinado em janeiro, espera-se tudo lá e nada segue.
    expect(await item(s, feb)).toBeUndefined();

    // Fevereiro não tem saldo próprio: o combinado dele vale sobre o que chega.
    await agree(s, feb, 50000);
    expect(await agree(s, jan, 140000)).toMatchObject({ deferred_cents: 110000 });
    expect(await item(s, feb)).toMatchObject({ pending_cents: 50000, forecast_in_cents: 110000 });
    expect(await item(s, mar)).toMatchObject({ pending_cents: 60000, forecast_in_cents: 60000 });

    // Um combinado que cobre tudo zera a sequência, e a sobra dele não abate o ciclo seguinte.
    await agree(s, jan, 900000);
    await owe(s.ws, feb, s.lais.id, 70000);
    expect(await item(s, feb)).toMatchObject({ forecast_in_cents: 0, pending_cents: 50000 });
    expect(await item(s, mar)).toMatchObject({ pending_cents: 20000 });
  });

  it('fechar os ciclos em ordem não muda o que os seguintes mostram (BE-184)', async () => {
    const s = await setup();
    const jan = await makeCycle(s.ws, { start_date: '2027-01-05', end_date: '2027-02-04' });
    await owe(s.ws, s.dec, s.lais.id, 10000);
    await agree(s, s.nov, 100000);
    await agree(s, s.dec, 100000);
    expect(await item(s, jan)).toMatchObject({ pending_cents: 40000, forecast_in_cents: 40000 });

    await receive(s, s.nov, 100000);
    await close(s, s.nov);
    expect(await item(s, jan)).toMatchObject({ pending_cents: 40000, forecast_in_cents: 40000 });

    await receive(s, s.dec, 100000);
    await close(s, s.dec);
    expect(await item(s, jan)).toMatchObject({ pending_cents: 40000, carried_in_cents: 40000 });
  });

  it('combinado num ciclo em que a pessoa só tem previsão vale, e sem saldo nenhum é guardado', async () => {
    const s = await setup();
    expect(await agree(s, s.dec, 40000)).toMatchObject({
      balance_cents: 0,
      forecast_in_cents: 0,
      pending_cents: 0,
      deferred_cents: 0,
    });

    await agree(s, s.nov, 140000);

    expect(await item(s, s.dec)).toMatchObject({
      amount_cents: 90000,
      pending_cents: 40000,
      agreed_cents: 40000,
    });
  });

  it('fechar passa o saldo real, não o combinado', async () => {
    const s = await setup();
    await agree(s, s.nov, 140000);

    await close(s, s.nov);

    expect(await item(s, s.dec)).toMatchObject({
      pending_cents: 230000,
      carried_in_cents: 230000,
      forecast_in_cents: 0,
    });
  });

  it('erros: "eu", arquivada, ciclo fechado, valores e ids inválidos, papel', async () => {
    const s = await setup();
    const put = (cycleId: string, personId: string, amount: unknown = 1000) =>
      call(s, 'PUT', agreementPath({ id: cycleId }, personId), { amount_cents: amount });
    const me = await asOwner<{ id: string }>(
      'SELECT id FROM people WHERE workspace_id = $1 AND is_self',
      [s.ws.id],
    );
    const old = await makePerson(s.ws, { name: 'Antiga', archived: true });

    for (const [personId, issue] of [
      [me.rows[0]!.id, 'self_person'],
      [old.id, 'person_archived'],
    ] as const) {
      const res = await put(s.nov.id, personId);
      expect(res.statusCode).toBe(422);
      expect(res.json<ErrorBody>().error).toMatchObject({
        code: 'BUSINESS_RULE',
        details: [{ issue }],
      });
    }
    expect((await call(s, 'DELETE', agreementPath(s.nov, old.id))).statusCode).toBe(204);

    for (const bad of [-1, 1.5, '10', null]) {
      expect((await put(s.nov.id, s.lais.id, bad)).statusCode, String(bad)).toBe(400);
    }

    // De outro workspace ou inexistente: 404 nos dois métodos.
    const bia = await makeRegisteredUser();
    const biaWs = { id: bia.workspaceId };
    const biaCycle = await makeCycle(biaWs, { start_date: '2026-12-05', end_date: '2027-01-04' });
    const biaPerson = await makePerson(biaWs, { name: 'Zé' });
    for (const [c, p] of [
      [biaCycle.id, s.lais.id],
      [s.nov.id, biaPerson.id],
    ] as const) {
      expect((await put(c, p)).statusCode).toBe(404);
      expect((await call(s, 'DELETE', agreementPath({ id: c }, p))).statusCode).toBe(404);
    }

    await addMember(s.ws, bia, 'viewer');
    for (const method of ['PUT', 'DELETE'] as const) {
      const body = method === 'PUT' ? { amount_cents: 1 } : undefined;
      const res = await call(s, method, agreementPath(s.nov, s.lais.id), body, bia);
      expect(res.statusCode).toBe(403);
    }

    await agree(s, s.nov, 140000);
    await close(s, s.nov);
    for (const res of [
      await put(s.nov.id, s.lais.id),
      await call(s, 'DELETE', agreementPath(s.nov, s.lais.id)),
    ]) {
      expect(res.statusCode).toBe(409);
      expect(res.json<ErrorBody>().error.code).toBe('CYCLE_CLOSED');
    }
    expect((await asOwner('SELECT 1 FROM person_cycle_agreements')).rowCount).toBe(1);
  });
});
