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

interface GoalBody {
  target_cents: number | null;
  target_date: string | null;
  id: string;
  name: string;
  balance_cents: number;
  remaining_cents: number;
  months_left: number | null;
  archived_at: string | null;
}

interface ErrorBody {
  error: { code: string; details?: { issue: string; balance_cents?: number }[] };
}

describe('{ws}/goals (BE-124)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /** nov-26 fechado, dez-26 aberto e jan-27 planejado. */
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
    const jan = await makeCycle(ws, { start_date: '2027-01-05', end_date: '2027-02-04' });
    return { ana, ws, nov, dec, jan };
  };
  type Setup = Awaited<ReturnType<typeof setup>>;

  const call = async (
    s: Setup,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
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

  const emergency = {
    name: 'Reserva de emergência',
    target_cents: 1000000,
    initial_balance_cents: 100000,
    monthly_contribution_cents: 50000,
  };

  const create = async (s: Setup, payload: object = emergency) => {
    const res = await call(s, 'POST', '/goals', payload);
    expect(res.statusCode, res.body).toBe(201);
    return res.json<GoalBody>();
  };

  const patch = async (s: Setup, goal: { id: string }, payload: object) => {
    const res = await call(s, 'PATCH', `/goals/${goal.id}`, payload);
    expect(res.statusCode, res.body).toBe(200);
    return res.json<GoalBody>();
  };

  const names = async (s: Setup, query = '') =>
    (await call(s, 'GET', `/goals${query}`)).json<{ items: GoalBody[] }>().items.map((g) => g.name);

  /** Planejado da reserva em nov, dez e jan (`undefined` = sem planejado). */
  const plans = async (s: Setup, goal: { id: string }) => {
    const { rows } = await asOwner<{ cycle_id: string; planned: number }>(
      'SELECT cycle_id, planned_cents::int AS planned FROM goal_cycle_plans WHERE goal_id = $1',
      [goal.id],
    );
    return [s.nov, s.dec, s.jan].map((c) => rows.find((r) => r.cycle_id === c.id)?.planned);
  };

  const checklist = async (s: Setup, cycle: { id: string }) => {
    const res = await call(s, 'GET', `/cycles/${cycle.id}/checklist`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json<{ expenses: object[]; incomes: object[] }>();
  };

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
    return error;
  };

  it('cria com saldo e previsão, e o aporte já aparece no checklist do ciclo atual', async () => {
    const s = await setup();
    const id = randomUUID();

    const res = await call(s, 'POST', '/goals', { id, ...emergency });

    expect(res.statusCode, res.body).toBe(201);
    expect(res.headers.location).toBe(`/v1/workspaces/${s.ws.id}/goals/${id}`);
    const goal = {
      id,
      ...emergency,
      target_date: null,
      color: null,
      notes: null,
      balance_cents: 100000,
      remaining_cents: 900000,
      months_left: 18,
      expected_date: '2028-06-01',
      suggested_contribution_cents: null,
      archived_at: null,
    };
    expect(res.json()).toEqual(goal);
    expect((await call(s, 'GET', `/goals/${id}`)).json()).toEqual(goal);
    expect((await call(s, 'GET', '/goals')).json()).toEqual({ items: [goal] });

    expect((await checklist(s, s.dec)).expenses).toEqual([
      {
        item_kind: 'goal_contribution',
        item_id: id,
        label: 'Reserva de emergência',
        type: 'expense',
        due_date: null,
        amount_cents: 50000,
        pending_cents: 50000,
        is_settled: false,
        planned_cents: 50000,
        deposited_cents: 0,
      },
    ]);
    expect(await plans(s, { id })).toEqual([undefined, 50000, 50000]);
  });

  it('retirada aparece no checklist como receita já recebida', async () => {
    const s = await setup();
    const goal = await create(s);
    await makeGoalMovement(s.ws, goal, s.dec, -70000);

    expect((await checklist(s, s.dec)).incomes).toEqual([
      {
        item_kind: 'goal_withdrawal',
        item_id: goal.id,
        label: 'Reserva de emergência',
        type: 'income',
        due_date: null,
        amount_cents: 70000,
        pending_cents: 0,
        is_settled: true,
      },
    ]);
  });

  it('só nome e alvo: saldo inicial e aporte 0, sem previsão nem planejado', async () => {
    const s = await setup();
    const goal = await create(s, { name: '  Viagem ', target_cents: 5000 });

    expect(goal).toMatchObject({
      name: 'Viagem',
      balance_cents: 0,
      remaining_cents: 5000,
      months_left: null,
      expected_date: null,
    });
    expect(await plans(s, goal)).toEqual([undefined, undefined, undefined]);
  });

  it('com prazo, sugere quanto aportar por mês a partir do ciclo aberto', async () => {
    const s = await setup();
    const goal = await create(s, { ...emergency, target_date: '2027-12-15' });
    expect(goal).toMatchObject({ target_date: '2027-12-15', suggested_contribution_cents: 75000 });
  });

  it('o planejado não passa do que falta para o alvo', async () => {
    const s = await setup();
    const goal = await create(s, { ...emergency, target_cents: 170000 });
    expect(await plans(s, goal)).toEqual([undefined, 50000, 20000]);
  });

  it('apply_to_open_cycles false: não mexe nos ciclos, ao criar e ao editar', async () => {
    const s = await setup();
    const goal = await create(s, { ...emergency, apply_to_open_cycles: false });
    expect(await plans(s, goal)).toEqual([undefined, undefined, undefined]);

    await makeGoalPlan(s.ws, goal, s.dec, 12345);
    await patch(s, goal, { monthly_contribution_cents: 70000, apply_to_open_cycles: false });
    expect(await plans(s, goal)).toEqual([undefined, 12345, undefined]);
  });

  it('mudar o aporte recalcula os ciclos não fechados, nunca abaixo do já aportado', async () => {
    const s = await setup();
    const goal = await create(s);
    await makeGoalPlan(s.ws, goal, s.nov, 50000);
    await makeGoalMovement(s.ws, goal, s.dec, 30000);

    await patch(s, goal, { monthly_contribution_cents: 70000 });
    expect(await plans(s, goal)).toEqual([50000, 70000, 70000]);

    await patch(s, goal, { monthly_contribution_cents: 10000 });
    expect(await plans(s, goal)).toEqual([50000, 30000, 10000]);

    await patch(s, goal, { monthly_contribution_cents: 0 });
    expect(await plans(s, goal)).toEqual([50000, 30000, undefined]);
  });

  it('mudar só o nome mantém o planejado ajustado num ciclo', async () => {
    const s = await setup();
    const goal = await create(s);
    await asOwner('UPDATE goal_cycle_plans SET planned_cents = 0 WHERE cycle_id = $1', [s.dec.id]);

    const body = await patch(s, goal, {
      name: 'Emergência',
      notes: 'seis meses de contas',
      color: '#00AA88',
      monthly_contribution_cents: 50000, // o mesmo de antes
    });

    expect(body).toMatchObject({ name: 'Emergência', color: '#00AA88' });
    expect(await plans(s, goal)).toEqual([undefined, 0, 50000]);
  });

  it('mudar o saldo inicial recalcula o saldo; negativo é recusado', async () => {
    const s = await setup();
    const goal = await create(s);
    await makeGoalMovement(s.ws, goal, s.dec, -70000);

    expect(await patch(s, goal, { initial_balance_cents: 200000 })).toMatchObject({
      balance_cents: 130000,
      remaining_cents: 870000,
    });
    const res = await call(s, 'PATCH', `/goals/${goal.id}`, { initial_balance_cents: 60000 });
    const error = expectError(res, 422, 'BUSINESS_RULE', 'insufficient_goal_balance');
    expect(error.details?.[0]?.balance_cents).toBe(130000);
    expect((await call(s, 'GET', `/goals/${goal.id}`)).json<GoalBody>().balance_cents).toBe(130000);
  });

  it('arquivar: some da lista e o planejado sai dos ciclos não fechados; movimentos ficam', async () => {
    const s = await setup();
    const semAporte = await create(s, { ...emergency, name: 'A' });
    const comAporte = await create(s, { ...emergency, name: 'B' });
    await makeGoalPlan(s.ws, comAporte, s.nov, 50000);
    await makeGoalMovement(s.ws, comAporte, s.dec, 20000);

    for (const goal of [semAporte, comAporte, comAporte]) {
      expect((await call(s, 'DELETE', `/goals/${goal.id}`)).statusCode).toBe(204);
    }

    expect(await names(s)).toEqual([]);
    expect(await names(s, '?include_archived=true')).toEqual(['A', 'B']);
    expect(await plans(s, semAporte)).toEqual([undefined, undefined, undefined]);
    expect(await plans(s, comAporte)).toEqual([50000, undefined, undefined]);
    expect((await call(s, 'GET', `/goals/${comAporte.id}`)).json<GoalBody>()).toMatchObject({
      balance_cents: 120000,
      archived_at: expect.any(String) as string,
    });
    // o que já foi aportado continua no checklist, quitado
    expect((await checklist(s, s.dec)).expenses).toMatchObject([
      { label: 'B', amount_cents: 20000, pending_cents: 0, is_settled: true },
    ]);
  });

  it('editar arquivada não cria planejado; restaurar cria', async () => {
    const s = await setup();
    const goal = await create(s);
    await call(s, 'DELETE', `/goals/${goal.id}`);

    await patch(s, goal, { monthly_contribution_cents: 70000 });
    expect(await plans(s, goal)).toEqual([undefined, undefined, undefined]);

    expect(await patch(s, goal, { archived: false })).toMatchObject({ archived_at: null });
    expect(await plans(s, goal)).toEqual([undefined, 70000, 70000]);
  });

  it('nome repetido entre as ativas: ao criar, renomear e restaurar', async () => {
    const s = await setup();
    const goal = await create(s);
    const other = await create(s, { name: 'Viagem', target_cents: 1 });
    const dup = { ...emergency, name: 'RESERVA de emergência' };

    expectError(await call(s, 'POST', '/goals', dup), 409, 'DUPLICATE_NAME');
    expectError(
      await call(s, 'PATCH', `/goals/${other.id}`, { name: dup.name }),
      409,
      'DUPLICATE_NAME',
    );
    await call(s, 'DELETE', `/goals/${goal.id}`);
    await create(s, dup);
    expectError(
      await call(s, 'PATCH', `/goals/${goal.id}`, { archived: false }),
      409,
      'DUPLICATE_NAME',
    );
    expectError(
      await call(s, 'POST', '/goals', { id: other.id, name: 'X', target_cents: 1 }),
      409,
      'DUPLICATE_ID',
    );
  });

  it('entrada inválida: 400', async () => {
    const s = await setup();
    const goal = await create(s);
    for (const extra of [
      { name: ' ' },
      { name: 'x'.repeat(81) },
      { target_cents: 0 },
      { target_cents: 1.5 },
      { initial_balance_cents: -1 },
      { monthly_contribution_cents: -1 },
      { target_date: '2027-02-30' },
      { color: 'azul' },
      { foo: 1 },
    ]) {
      const invalid = await call(s, 'POST', '/goals', { ...emergency, name: 'Outra', ...extra });
      expectError(invalid, 400, 'VALIDATION_ERROR');
      expectError(await call(s, 'PATCH', `/goals/${goal.id}`, extra), 400, 'VALIDATION_ERROR');
    }
    expectError(await call(s, 'POST', '/goals', {}), 400, 'VALIDATION_ERROR');
    expectError(
      await call(s, 'PATCH', `/goals/${goal.id}`, { archived: true }),
      400,
      'VALIDATION_ERROR',
    );
  });

  it('inexistente ou de outro espaço: 404; viewer lê e não grava', async () => {
    const s = await setup();
    const goal = await create(s);
    const foreign = await makeGoal(await makeWorkspace(await makeUser()));
    for (const id of [randomUUID(), foreign.id]) {
      expectError(await call(s, 'GET', `/goals/${id}`), 404, 'NOT_FOUND');
      expectError(await call(s, 'PATCH', `/goals/${id}`, { name: 'X' }), 404, 'NOT_FOUND');
      expectError(await call(s, 'DELETE', `/goals/${id}`), 404, 'NOT_FOUND');
    }

    const viewer = await makeUser();
    await addMember(s.ws, viewer, 'viewer');
    const path = `/goals/${goal.id}`;
    expect((await call(s, 'GET', '/goals', undefined, viewer)).statusCode).toBe(200);
    expect((await call(s, 'GET', path, undefined, viewer)).statusCode).toBe(200);
    expectError(await call(s, 'POST', '/goals', emergency, viewer), 403, 'FORBIDDEN');
    expectError(await call(s, 'PATCH', path, { name: 'X' }, viewer), 403, 'FORBIDDEN');
    expectError(await call(s, 'DELETE', path, undefined, viewer), 403, 'FORBIDDEN');
  });

  describe('sem alvo (BE-215, D-054)', () => {
    const loose = { name: 'Investimentos', monthly_contribution_cents: 30000 };

    it('cria sem alvo: só o saldo, sem previsão, e o aporte inteiro em cada ciclo', async () => {
      const s = await setup();
      const goal = await create(s, {
        ...loose,
        initial_balance_cents: 500000,
        target_date: '2027-12-01',
      });
      expect(goal).toMatchObject({
        target_cents: null,
        target_date: null,
        balance_cents: 500000,
        remaining_cents: null,
        months_left: null,
        expected_date: null,
        suggested_contribution_cents: null,
      });
      expect(await plans(s, goal)).toEqual([undefined, 30000, 30000]);
      expect((await create(s, { name: 'Outra', target_cents: null })).target_cents).toBeNull();
    });

    it('tirar o alvo apaga a data e solta o planejado; pôr de volta limita', async () => {
      const s = await setup();
      const goal = await create(s, {
        ...emergency,
        target_cents: 160000,
        target_date: '2027-12-01',
      });
      expect(await plans(s, goal)).toEqual([undefined, 50000, 10000]);

      expect(await patch(s, goal, { target_cents: null })).toMatchObject({
        target_cents: null,
        target_date: null,
        remaining_cents: null,
      });
      expect(await plans(s, goal)).toEqual([undefined, 50000, 50000]);
      // Sem alvo, a data é ignorada.
      expect((await patch(s, goal, { target_date: '2027-12-01' })).target_date).toBeNull();

      expect(await patch(s, goal, { target_cents: 120000 })).toMatchObject({
        target_cents: 120000,
        remaining_cents: 20000,
        months_left: 1,
      });
      expect(await plans(s, goal)).toEqual([undefined, 20000, undefined]);
    });

    it('alvo zero ou negativo continua inválido', async () => {
      const s = await setup();
      for (const target_cents of [0, -1]) {
        const res = await call(s, 'POST', '/goals', { ...loose, target_cents });
        expectError(res, 400, 'VALIDATION_ERROR');
      }
    });
  });
});
