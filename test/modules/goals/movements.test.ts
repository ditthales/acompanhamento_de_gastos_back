import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeCycle,
  makeGoal,
  makeGoalMovement,
  makeGoalPlan,
  makeUser,
  makeWorkspace,
} from '../../helpers/factories.js';

interface Movement {
  id: string;
  kind: string;
  cycle_id: string | null;
  amount_cents: number;
  occurred_on: string;
}

interface Result {
  movement: Movement;
  goal: { id: string; balance_cents: number; remaining_cents: number; months_left: number };
}

interface ErrorBody {
  error: {
    code: string;
    details?: { field?: string; issue: string; balance_cents?: number }[];
  };
}

describe('aportes e retiradas de uma reserva (BE-125)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /** Reserva com R$ 1.000,00 de R$ 10.000,00 e R$ 500,00 por mês; nov fechado, dez aberto. */
  const setup = async () => {
    const ana = await makeUser();
    const ws = await makeWorkspace(ana);
    const nov = await makeCycle(ws, {
      start_date: '2026-11-05',
      end_date: '2026-12-04',
      status: 'closed',
    });
    const dec = await makeCycle(ws, {
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      status: 'open',
    });
    const goal = await makeGoal(ws, { initial_balance_cents: 100000 });
    return { ana, ws, nov, dec, goal };
  };
  type Setup = Awaited<ReturnType<typeof setup>>;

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

  const post = (s: Setup, payload: object, goal: { id: string } = s.goal) =>
    call(s, 'POST', `/goals/${goal.id}/movements`, payload);

  const move = async (s: Setup, payload: object) => {
    const res = await post(s, { occurred_on: '2026-12-06', ...payload });
    expect(res.statusCode, res.body).toBe(201);
    return res.json<Result>();
  };

  const balance = async (goal: { id: string }) =>
    (
      await asOwner<{ balance: number }>(
        'SELECT balance_cents::int AS balance FROM goal_status WHERE id = $1',
        [goal.id],
      )
    ).rows[0]!.balance;

  const expectError = (
    res: Awaited<ReturnType<typeof call>>,
    status: number,
    code: string,
    issue?: string,
  ) => {
    expect(res.statusCode, res.body).toBe(status);
    const { error } = res.json<ErrorBody>();
    expect(error.code).toBe(code);
    if (issue) expect(error.details?.[0]?.issue).toBe(issue);
    return error.details?.[0];
  };

  it('aporta e retira: retirar aumenta o que falta e os meses restantes', async () => {
    const s = await setup();
    const id = randomUUID();

    const res = await post(s, { id, amount_cents: 200000, occurred_on: '2026-12-06' });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.headers.location).toBe(`/v1/workspaces/${s.ws.id}/goal-movements/${id}`);
    expect(res.json()).toMatchObject({
      movement: {
        id,
        goal_id: s.goal.id,
        cycle_id: s.dec.id,
        amount_cents: 200000,
        occurred_on: '2026-12-06',
        notes: null,
      },
      goal: { id: s.goal.id, balance_cents: 300000, remaining_cents: 700000, months_left: 14 },
    });

    expect(await move(s, { amount_cents: -70000, notes: 'Conserto do carro' })).toMatchObject({
      movement: { amount_cents: -70000, notes: 'Conserto do carro' },
      goal: { balance_cents: 230000, remaining_cents: 770000, months_left: 16 },
    });
  });

  it('apagar um movimento volta o saldo', async () => {
    const s = await setup();
    const { movement: deposit } = await move(s, { amount_cents: 50000 });
    const { movement: withdrawal } = await move(s, { amount_cents: -70000 });
    expect(await balance(s.goal)).toBe(80000);

    expect((await call(s, 'DELETE', `/goal-movements/${withdrawal.id}`)).statusCode).toBe(204);
    expect((await call(s, 'DELETE', `/goal-movements/${deposit.id}`)).statusCode).toBe(204);
    expect(await balance(s.goal)).toBe(100000);
    expectError(await call(s, 'DELETE', `/goal-movements/${deposit.id}`), 404, 'NOT_FOUND');
  });

  it('fulfill_plan aporta exatamente o que falta do planejado, e o item fica quitado', async () => {
    const s = await setup();
    await makeGoalPlan(s.ws, s.goal, s.dec, 50000);
    await move(s, { amount_cents: 20000 });
    await move(s, { amount_cents: -5000 }); // retirada não conta como aporte a menos

    const body = await move(s, { fulfill_plan: true, cycle_id: s.dec.id });
    expect(body.movement.amount_cents).toBe(30000);

    const checklist = await call(s, 'GET', `/cycles/${s.dec.id}/checklist`);
    expect(checklist.json<{ expenses: object[] }>().expenses).toMatchObject([
      { item_kind: 'goal_contribution', pending_cents: 0, is_settled: true, amount_cents: 50000 },
    ]);
    const again = await post(s, { fulfill_plan: true, cycle_id: s.dec.id });
    expectError(again, 422, 'BUSINESS_RULE', 'nothing_to_contribute');
  });

  it('fulfill_plan sem planejado no ciclo: nothing_to_contribute', async () => {
    const s = await setup();
    const res = await post(s, { fulfill_plan: true, cycle_id: s.dec.id });
    expectError(res, 422, 'BUSINESS_RULE', 'nothing_to_contribute');
  });

  it('retirada até o saldo passa; maior, não, e a resposta traz o saldo', async () => {
    const s = await setup();
    const over = await post(s, { amount_cents: -100001, occurred_on: '2026-12-06' });
    expect(expectError(over, 422, 'BUSINESS_RULE', 'insufficient_goal_balance')).toEqual({
      field: 'amount_cents',
      issue: 'insufficient_goal_balance',
      balance_cents: 100000,
    });
    expect((await move(s, { amount_cents: -100000 })).goal.balance_cents).toBe(0);
  });

  it('apagar um aporte que deixaria o saldo negativo é recusado', async () => {
    const s = await setup();
    const { movement } = await move(s, { amount_cents: 50000 });
    await move(s, { amount_cents: -120000 });

    const res = await call(s, 'DELETE', `/goal-movements/${movement.id}`);
    expect(expectError(res, 422, 'BUSINESS_RULE', 'insufficient_goal_balance')?.balance_cents).toBe(
      30000,
    );
    expect(await balance(s.goal)).toBe(30000);
  });

  it('duas retiradas ao mesmo tempo não deixam o saldo negativo', async () => {
    const s = await setup();
    const payload = { amount_cents: -70000, occurred_on: '2026-12-06' };

    const results = await Promise.all([post(s, payload), post(s, payload), post(s, payload)]);

    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 422, 422]);
    expect(await balance(s.goal)).toBe(30000);
  });

  it('marcar o item duas vezes ao mesmo tempo aporta uma vez só', async () => {
    const s = await setup();
    await makeGoalPlan(s.ws, s.goal, s.dec, 50000);
    const payload = { fulfill_plan: true, cycle_id: s.dec.id };

    const results = await Promise.all([post(s, payload), post(s, payload)]);

    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 422]);
    expect(await balance(s.goal)).toBe(150000);
  });

  it('data padrão é hoje no fuso do usuário, e o ciclo, o que contém a data', async () => {
    const s = await setup();
    const { rows } = await asOwner<{ today: string }>(
      `SELECT (now() AT TIME ZONE timezone)::date::text AS today FROM users WHERE id = $1`,
      [s.ana.id],
    );

    const res = await post(s, { amount_cents: 1000, cycle_id: s.dec.id });

    expect(res.json<Result>().movement).toMatchObject({
      occurred_on: rows[0]!.today,
      cycle_id: s.dec.id,
    });
    // cycle_id vence a data
    const other = await move(s, {
      amount_cents: 1000,
      occurred_on: '2026-11-10',
      cycle_id: s.dec.id,
    });
    expect(other.movement).toMatchObject({ occurred_on: '2026-11-10', cycle_id: s.dec.id });
  });

  it('sem ciclo para a data, ciclo inexistente e ciclo fechado', async () => {
    const s = await setup();
    const m = { amount_cents: 1000 };

    expectError(
      await post(s, { ...m, occurred_on: '2030-01-01' }),
      422,
      'BUSINESS_RULE',
      'no_cycle_for_date',
    );
    expectError(await post(s, { ...m, cycle_id: randomUUID() }), 422, 'INVALID_REFERENCE');
    expectError(await post(s, { ...m, cycle_id: s.nov.id }), 409, 'CYCLE_CLOSED');
    expectError(await post(s, { ...m, occurred_on: '2026-11-10' }), 409, 'CYCLE_CLOSED');

    const old = await makeGoalMovement(s.ws, s.goal, s.nov, 1000);
    expectError(await call(s, 'DELETE', `/goal-movements/${old.id}`), 409, 'CYCLE_CLOSED');
  });

  it('reserva arquivada: não recebe movimento, mas um errado pode ser apagado', async () => {
    const s = await setup();
    const goal = await makeGoal(s.ws, { archived: true });
    const movement = await makeGoalMovement(s.ws, goal, s.dec, 1000);

    const res = await post(s, { amount_cents: 1000, cycle_id: s.dec.id }, goal);
    expectError(res, 422, 'BUSINESS_RULE', 'archived_reference');
    expect((await call(s, 'DELETE', `/goal-movements/${movement.id}`)).statusCode).toBe(204);
  });

  it('pagina do mais recente para o mais antigo, sem repetir', async () => {
    const s = await setup();
    const ids: string[] = [];
    for (const [day, amount] of [
      ['06', 1],
      ['07', 2],
      ['07', 3],
      ['09', 4],
      ['08', 5],
    ] as const) {
      const { movement } = await move(s, { amount_cents: amount, occurred_on: `2026-12-${day}` });
      ids.push(movement.id);
    }
    await makeGoalMovement(s.ws, await makeGoal(s.ws), s.dec, 999);

    const seen: Movement[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query: string = `?limit=2${cursor ? `&cursor=${cursor}` : ''}`;
      const res = await call(s, 'GET', `/goals/${s.goal.id}/movements${query}`);
      expect(res.statusCode, res.body).toBe(200);
      const body = res.json<{ items: Movement[]; next_cursor: string | null }>();
      seen.push(...body.items);
      cursor = body.next_cursor;
      pages++;
    } while (cursor);

    expect(pages).toBe(3);
    expect(seen.map((m) => m.amount_cents)).toEqual([4, 5, 3, 2, 1]);
    expect(new Set(seen.map((m) => m.id))).toEqual(new Set(ids));
  });

  it('entrada inválida: 400; id repetido: 409', async () => {
    const s = await setup();
    for (const body of [
      {},
      { amount_cents: 0 },
      { amount_cents: 1.5 },
      { fulfill_plan: false },
      { amount_cents: 1, fulfill_plan: true },
      { amount_cents: 1, occurred_on: '2026-02-30' },
      { amount_cents: 1, foo: 1 },
    ]) {
      expectError(await post(s, body), 400, 'VALIDATION_ERROR');
    }
    for (const query of ['?limit=0', '?limit=501', '?cursor=x']) {
      const res = await call(s, 'GET', `/goals/${s.goal.id}/movements${query}`);
      expectError(res, 400, 'VALIDATION_ERROR');
    }
    const { movement } = await move(s, { amount_cents: 1 });
    const dup = await post(s, { id: movement.id, amount_cents: 1, cycle_id: s.dec.id });
    expectError(dup, 409, 'DUPLICATE_ID');
  });

  it('inexistente ou de outro espaço: 404; viewer lê e não grava', async () => {
    const s = await setup();
    const other = await makeWorkspace(await makeUser());
    const cycle = await makeCycle(other, { start_date: '2026-12-05', end_date: '2027-01-04' });
    const goal = await makeGoal(other);
    const foreign = await makeGoalMovement(other, goal, cycle, 1000);
    for (const id of [randomUUID(), goal.id]) {
      expectError(await post(s, { amount_cents: 1 }, { id }), 404, 'NOT_FOUND');
      expectError(await call(s, 'GET', `/goals/${id}/movements`), 404, 'NOT_FOUND');
    }
    expectError(await call(s, 'DELETE', `/goal-movements/${foreign.id}`), 404, 'NOT_FOUND');

    const { movement } = await move(s, { amount_cents: 1 });
    const viewer = await makeUser();
    await addMember(s.ws, viewer, 'viewer');
    const path = `/goals/${s.goal.id}/movements`;
    expect((await call(s, 'GET', path, undefined, viewer)).statusCode).toBe(200);
    expectError(await call(s, 'POST', path, { amount_cents: 1 }, viewer), 403, 'FORBIDDEN');
    expectError(
      await call(s, 'DELETE', `/goal-movements/${movement.id}`, undefined, viewer),
      403,
      'FORBIDDEN',
    );
  });

  describe('ajuste do saldo (BE-215, D-055)', () => {
    const adjust = async (s: Setup, balance_cents: number, goal: { id: string } = s.goal) => {
      const res = await call(s, 'PUT', `/goals/${goal.id}/balance`, { balance_cents });
      expect(res.statusCode, res.body).toBe(200);
      return res.json<Result['goal']>();
    };
    const history = async (s: Setup, goal: { id: string } = s.goal) =>
      (await call(s, 'GET', `/goals/${goal.id}/movements`)).json<{ items: Movement[] }>().items;

    it('rendimento e perda mudam o saldo e ficam no histórico, fora de qualquer ciclo', async () => {
      const s = await setup();
      expect(await adjust(s, 104250)).toMatchObject({
        id: s.goal.id,
        balance_cents: 104250,
        remaining_cents: 895750,
      });
      expect(await adjust(s, 104000)).toMatchObject({ balance_cents: 104000 });
      const { rows } = await asOwner<{ today: string }>(
        `SELECT (now() AT TIME ZONE timezone)::date::text AS today FROM users WHERE id = $1`,
        [s.ana.id],
      );
      const adjustment = { kind: 'adjustment', cycle_id: null, occurred_on: rows[0]!.today };
      expect(await history(s)).toMatchObject([
        { ...adjustment, amount_cents: -250 },
        { ...adjustment, amount_cents: 4250 },
      ]);
    });

    it('sem diferença, nada é gravado', async () => {
      const s = await setup();
      expect((await adjust(s, 100000)).balance_cents).toBe(100000);
      expect(await history(s)).toEqual([]);
    });

    it('não muda o checklist, o resumo, o saldo no banco nem o aporte que falta no ciclo', async () => {
      const s = await setup();
      await makeGoalPlan(s.ws, s.goal, s.dec, 50000);
      await move(s, { amount_cents: 20000 });
      const bank = await call(s, 'PUT', `/cycles/${s.dec.id}/bank-balance`, {
        balance_cents: 300000,
      });
      expect(bank.statusCode, bank.body).toBe(200);
      const cycle = async () => [
        (await call(s, 'GET', `/cycles/${s.dec.id}/checklist`)).json<object>(),
        (await call(s, 'GET', `/cycles/${s.dec.id}/summary`)).json<object>(),
      ];
      const before = await cycle();

      await adjust(s, 500000);
      await adjust(s, 90000);

      expect(await cycle()).toEqual(before);
      const { movement } = await move(s, { fulfill_plan: true });
      expect(movement).toMatchObject({ kind: 'transfer', amount_cents: 30000 });
    });

    it('funciona sem nenhum ciclo, com tudo fechado, e excluir o ciclo não o apaga', async () => {
      const s = await setup();
      const ws = await makeWorkspace(s.ana, 'Sem ciclos');
      const loose = await makeGoal(ws);
      expect(await adjust({ ...s, ws }, 1500, loose)).toMatchObject({ balance_cents: 1500 });

      await adjust(s, 110000);
      expect((await call(s, 'DELETE', `/cycles/${s.dec.id}`)).statusCode).toBeLessThan(500);
      await asOwner(`UPDATE cycles SET status = 'closed' WHERE workspace_id = $1`, [s.ws.id]);
      await adjust(s, 120000);
      const [last] = await history(s);
      expect((await call(s, 'DELETE', `/goal-movements/${last!.id}`)).statusCode).toBe(204);
      expect(await balance(s.goal)).toBe(110000);
    });

    it('apagar um ajuste que deixaria o saldo negativo é recusado', async () => {
      const s = await setup();
      await adjust(s, 150000);
      await move(s, { amount_cents: -120000 });
      const adjustment = (await history(s)).find((m) => m.amount_cents === 50000)!;
      const res = await call(s, 'DELETE', `/goal-movements/${adjustment.id}`);
      expectError(res, 422, 'BUSINESS_RULE', 'insufficient_goal_balance');
    });

    it('dois ajustes ao mesmo tempo terminam no saldo pedido', async () => {
      const s = await setup();
      await Promise.all([adjust(s, 104250), adjust(s, 104250), adjust(s, 104250)]);
      expect(await balance(s.goal)).toBe(104250);
      expect(await history(s)).toHaveLength(1);
    });

    it('inválido, arquivada, de outro espaço e viewer', async () => {
      const s = await setup();
      const put = (goal: { id: string }, body: object, user?: { id: string }) =>
        call(s, 'PUT', `/goals/${goal.id}/balance`, body, user);
      for (const body of [{}, { balance_cents: -1 }, { balance_cents: 1.5 }]) {
        expectError(await put(s.goal, body), 400, 'VALIDATION_ERROR');
      }
      const archived = await makeGoal(s.ws, { archived: true });
      const res = await put(archived, { balance_cents: 1 });
      expectError(res, 422, 'BUSINESS_RULE', 'archived_reference');
      const foreign = await makeGoal(await makeWorkspace(await makeUser()));
      expectError(await put(foreign, { balance_cents: 1 }), 404, 'NOT_FOUND');
      const viewer = await makeUser();
      await addMember(s.ws, viewer, 'viewer');
      expectError(await put(s.goal, { balance_cents: 1 }, viewer), 403, 'FORBIDDEN');
    });
  });
});
