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

interface Created {
  cycle: { id: string; start_date: string };
  generated: { goal_contributions: number };
}

interface Closed {
  pending_items: object[];
  carryovers: object[];
}

interface Summary {
  pending_expense_cents: number;
  projected_balance_cents: number;
}

describe('aporte das reservas no ciclo (BE-126)', () => {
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
    return { ana, ws };
  };
  type Setup = Awaited<ReturnType<typeof setup>>;

  const call = async (
    s: Setup,
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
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

  const ok = async <T>(...args: Parameters<typeof call>): Promise<T> => {
    const res = await call(...args);
    expect([200, 201], res.body).toContain(res.statusCode);
    return res.json<T>();
  };

  const createCycle = (s: Setup, month: string, extra: object = {}) =>
    ok<Created>(s, 'POST', '/cycles', { reference_month: `${month}-01`, ...extra });

  const summary = (s: Setup, cycleId: string) =>
    ok<Summary>(s, 'GET', `/cycles/${cycleId}/summary`);

  /** Planejado de cada reserva no ciclo, por nome. */
  const plans = async (cycleId: string) => {
    const { rows } = await asOwner<{ name: string; planned: number }>(
      `SELECT g.name, p.planned_cents::int AS planned
         FROM goal_cycle_plans p JOIN goals g ON g.id = p.goal_id
        WHERE p.cycle_id = $1`,
      [cycleId],
    );
    return Object.fromEntries(rows.map((r) => [r.name, r.planned]));
  };

  const setPlan = (s: Setup, cycle: { id: string }, goal: { id: string }, planned: number) =>
    call(s, 'PUT', `/cycles/${cycle.id}/goals/${goal.id}/plan`, { planned_cents: planned });

  it('ciclo novo ganha o aporte de cada reserva ativa que ainda não chegou ao alvo', async () => {
    const s = await setup();
    await makeGoal(s.ws, { name: 'Emergência', monthly_contribution_cents: 50000 });
    await makeGoal(s.ws, { name: 'Viagem', monthly_contribution_cents: 20000 });
    await makeGoal(s.ws, { name: 'Arquivada', archived: true });
    await makeGoal(s.ws, { name: 'Sem aporte', monthly_contribution_cents: 0 });
    await makeGoal(s.ws, { name: 'Pronta', target_cents: 1000, initial_balance_cents: 1000 });
    await makeGoal(await makeWorkspace(await makeUser()), { name: 'De outro espaço' });

    const { cycle, generated } = await createCycle(s, '2026-12');

    expect(generated.goal_contributions).toBe(2);
    expect(await plans(cycle.id)).toEqual({ Emergência: 50000, Viagem: 20000 });
  });

  it('reduz o saldo projetado, e fazer o aporte o devolve', async () => {
    const s = await setup();
    const goal = await makeGoal(s.ws, { monthly_contribution_cents: 50000 });
    const { cycle } = await createCycle(s, '2026-12');
    expect(await summary(s, cycle.id)).toMatchObject({
      pending_expense_cents: 50000,
      projected_balance_cents: -50000,
    });

    await ok(s, 'POST', `/goals/${goal.id}/movements`, { fulfill_plan: true, cycle_id: cycle.id });

    expect(await summary(s, cycle.id)).toMatchObject({
      pending_expense_cents: 0,
      projected_balance_cents: 0,
    });
  });

  it('último aporte é só o que falta', async () => {
    const s = await setup();
    await makeGoal(s.ws, {
      name: 'Viagem',
      target_cents: 100000,
      initial_balance_cents: 80000,
      monthly_contribution_cents: 50000,
    });
    const { cycle } = await createCycle(s, '2026-12');
    expect(await plans(cycle.id)).toEqual({ Viagem: 20000 });
  });

  it('ciclos planejados à frente não passam do alvo, contando o que já foi aportado', async () => {
    const s = await setup();
    const goal = await makeGoal(s.ws, {
      name: 'Viagem',
      target_cents: 100000,
      initial_balance_cents: 0,
      monthly_contribution_cents: 50000,
    });
    const dec = await createCycle(s, '2026-12', { status: 'open' });
    await makeGoalMovement(s.ws, goal, dec.cycle, 10000);
    await makeGoalMovement(s.ws, goal, dec.cycle, -5000);
    // faltam 95.000, dos quais 40.000 ainda planejados em dezembro: sobram 55.000
    const jan = await createCycle(s, '2027-01');
    const feb = await createCycle(s, '2027-02');
    const mar = await createCycle(s, '2027-03');

    expect(await plans(jan.cycle.id)).toEqual({ Viagem: 50000 });
    expect(await plans(feb.cycle.id)).toEqual({ Viagem: 5000 });
    expect(await plans(mar.cycle.id)).toEqual({});
    expect(mar.generated.goal_contributions).toBe(0);
  });

  it('fechar avisa do aporte não feito, que não passa para o ciclo seguinte', async () => {
    const s = await setup();
    const goal = await makeGoal(s.ws, {
      name: 'Viagem',
      target_cents: 60000,
      initial_balance_cents: 0,
      monthly_contribution_cents: 50000,
    });
    const dec = await createCycle(s, '2026-12', { status: 'open' });
    await makeGoalMovement(s.ws, goal, dec.cycle, 20000);

    const closed = await ok<Closed>(s, 'POST', `/cycles/${dec.cycle.id}/close`);
    expect(closed).toMatchObject({
      pending_items: [
        {
          item_kind: 'goal_contribution',
          item_id: goal.id,
          label: 'Viagem',
          type: 'expense',
          due_date: null,
          amount_cents: 30000,
          pending_cents: 30000,
        },
      ],
      carryovers: [],
    });

    // o planejado do ciclo fechado não conta mais: faltam 40.000, e não 10.000 nem 80.000
    const jan = await createCycle(s, '2027-01');
    expect(await plans(jan.cycle.id)).toEqual({ Viagem: 40000 });
  });

  it('close_current: o ciclo que fecha na mesma operação não desconta do novo', async () => {
    const s = await setup();
    await makeGoal(s.ws, {
      name: 'Viagem',
      target_cents: 60000,
      initial_balance_cents: 0,
      monthly_contribution_cents: 50000,
    });
    await createCycle(s, '2026-12', { status: 'open' });
    const jan = await createCycle(s, '2027-01', { status: 'open', close_current: true });
    expect(await plans(jan.cycle.id)).toEqual({ Viagem: 50000 });
  });

  it('muda o planejado só daquele ciclo', async () => {
    const s = await setup();
    const goal = await makeGoal(s.ws, { name: 'Viagem', monthly_contribution_cents: 50000 });
    const dec = await createCycle(s, '2026-12');
    const jan = await createCycle(s, '2027-01');
    await makeGoalMovement(s.ws, goal, jan.cycle, 10000);

    const res = await setPlan(s, jan.cycle, goal, 30000);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({
      goal_id: goal.id,
      cycle_id: jan.cycle.id,
      planned_cents: 30000,
      deposited_cents: 10000,
      pending_cents: 20000,
    });
    expect(await plans(dec.cycle.id)).toEqual({ Viagem: 50000 });

    // "este mês não vou guardar": o item sai do checklist
    expect((await setPlan(s, dec.cycle, goal, 0)).json()).toMatchObject({ pending_cents: 0 });
    expect(await ok(s, 'GET', `/cycles/${dec.cycle.id}/checklist`)).toEqual({
      expenses: [],
      incomes: [],
    });
    expect((await summary(s, dec.cycle.id)).projected_balance_cents).toBe(0);
  });

  it('PUT num ciclo sem planejado cria', async () => {
    const s = await setup();
    const goal = await makeGoal(s.ws, { name: 'Viagem', monthly_contribution_cents: 0 });
    const { cycle } = await createCycle(s, '2026-12');
    expect((await setPlan(s, cycle, goal, 7000)).statusCode).toBe(200);
    expect(await plans(cycle.id)).toEqual({ Viagem: 7000 });
  });

  it('PUT: erros e papel', async () => {
    const s = await setup();
    const goal = await makeGoal(s.ws);
    const archived = await makeGoal(s.ws, { archived: true });
    const nov = await makeCycle(s.ws, {
      start_date: '2026-11-05',
      end_date: '2026-12-04',
      status: 'closed',
    });
    const dec = await makeCycle(s.ws, { start_date: '2026-12-05', end_date: '2027-01-04' });
    await makeGoalPlan(s.ws, goal, nov, 50000);

    const code = async (res: ReturnType<typeof setPlan>) => {
      const r = await res;
      return [r.statusCode, r.json<{ error: { code: string } }>().error.code];
    };
    expect(await code(setPlan(s, dec, { id: randomUUID() }, 1))).toEqual([404, 'NOT_FOUND']);
    expect(await code(setPlan(s, { id: randomUUID() }, goal, 1))).toEqual([404, 'NOT_FOUND']);
    expect(await code(setPlan(s, nov, goal, 1))).toEqual([409, 'CYCLE_CLOSED']);
    expect(await code(setPlan(s, dec, archived, 1))).toEqual([422, 'BUSINESS_RULE']);
    expect(await code(setPlan(s, dec, goal, -1))).toEqual([400, 'VALIDATION_ERROR']);

    const viewer = await makeUser();
    await addMember(s.ws, viewer, 'viewer');
    const path = `/cycles/${dec.id}/goals/${goal.id}/plan`;
    expect((await call(s, 'PUT', path, { planned_cents: 1 }, viewer)).statusCode).toBe(403);
  });

  it('gráficos por categoria não mudam com aporte nem retirada', async () => {
    const s = await setup();
    const goal = await makeGoal(s.ws);
    const { cycle } = await createCycle(s, '2026-12');
    await asOwner(
      `INSERT INTO transactions (workspace_id, cycle_id, type, description, amount_cents,
                                 occurred_on, due_date)
       VALUES ($1, $2, 'expense', 'Luz', 20000, '2026-12-08', '2026-12-08')`,
      [s.ws.id, cycle.id],
    );
    const totals = () => ok<object>(s, 'GET', `/cycles/${cycle.id}/category-totals`);
    const before = await totals();
    expect(before).toMatchObject({ total_cents: 20000 });

    await makeGoalMovement(s.ws, goal, cycle, 50000);
    await makeGoalMovement(s.ws, goal, cycle, -10000);

    expect(await totals()).toEqual(before);
  });

  it('falha ao gravar o aporte desfaz o ciclo inteiro', async () => {
    const s = await setup();
    await makeGoal(s.ws);
    await asOwner(
      `CREATE FUNCTION test_fail_plan() RETURNS trigger LANGUAGE plpgsql AS
       $$ BEGIN RAISE EXCEPTION 'falha de teste'; END $$`,
    );
    await asOwner(
      `CREATE TRIGGER test_fail_plan BEFORE INSERT ON goal_cycle_plans
         FOR EACH ROW EXECUTE FUNCTION test_fail_plan()`,
    );
    try {
      const res = await call(s, 'POST', '/cycles', { reference_month: '2026-12-01' });
      expect(res.statusCode).toBe(500);
    } finally {
      await asOwner('DROP FUNCTION test_fail_plan() CASCADE');
    }
    const { rows } = await asOwner('SELECT 1 FROM cycles WHERE workspace_id = $1', [s.ws.id]);
    expect(rows).toEqual([]);
  });

  it('reserva sem alvo entra em todo ciclo novo com o aporte inteiro (BE-215)', async () => {
    const s = await setup();
    await makeGoal(s.ws, { name: 'Livre', target_cents: null, initial_balance_cents: 9000000 });
    await makeGoal(s.ws, { name: 'Parada', target_cents: null, monthly_contribution_cents: 0 });
    for (const month of ['2026-12', '2027-01', '2027-02']) {
      const { cycle } = await createCycle(s, month);
      expect(await plans(cycle.id)).toEqual({ Livre: 50000 });
    }
  });
});
