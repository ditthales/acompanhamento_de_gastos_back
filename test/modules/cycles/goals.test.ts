import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import type { CycleGoalsBody } from '../../../src/modules/goals/schemas.js';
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

describe('GET {ws}/cycles/{id}/goals (BE-216)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /** Um dia livre entre novembro e dezembro: 04/12. */
  const setup = async () => {
    const ana = await makeUser();
    const ws = await makeWorkspace(ana);
    const nov = await makeCycle(ws, {
      start_date: '2026-11-05',
      end_date: '2026-12-03',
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

  const goalSince = async (
    ws: { id: string },
    goal: Parameters<typeof makeGoal>[1],
    created = '2026-11-01T12:00:00Z',
  ) => {
    const made = await makeGoal(ws, goal);
    await asOwner('UPDATE goals SET created_at = $2 WHERE id = $1', [made.id, created]);
    return made;
  };

  const adjust = (s: Setup, goal: { id: string }, amount: number, on: string) =>
    asOwner(
      `INSERT INTO goal_movements (workspace_id, goal_id, kind, amount_cents, occurred_on)
       VALUES ($1, $2, 'adjustment', $3, $4)`,
      [s.ws.id, goal.id, amount, on],
    );

  const get = async (s: Setup, cycleId: string, user: { id: string } = s.ana) =>
    app.inject({
      method: 'GET',
      url: `/v1/workspaces/${s.ws.id}/cycles/${cycleId}/goals`,
      headers: await login(user),
    });

  const goals = async (s: Setup, cycle: { id: string }) => {
    const res = await get(s, cycle.id);
    expect(res.statusCode, res.body).toBe(200);
    return res.json<CycleGoalsBody>().items;
  };

  /** Só os valores, na ordem da conta. */
  const amounts = async (s: Setup, cycle: { id: string }) => {
    const [g] = await goals(s, cycle);
    return {
      opening: g!.opening_cents,
      deposited: g!.deposited_cents,
      withdrawn: g!.withdrawn_cents,
      adjusted: g!.adjusted_cents,
      closing: g!.closing_cents,
      pending: g!.pending_cents,
      expected: g!.expected_closing_cents,
    };
  };

  it('conta a história da reserva: fechado, atual e planejado', async () => {
    const s = await setup();
    const goal = await goalSince(s.ws, { initial_balance_cents: 100000 });
    for (const c of [s.nov, s.dec, s.jan]) await makeGoalPlan(s.ws, goal, c, 50000);
    await makeGoalMovement(s.ws, goal, s.nov, 50000);
    await makeGoalMovement(s.ws, goal, s.dec, 20000);
    await adjust(s, goal, 2000, '2026-12-20');

    const none = { withdrawn: 0, adjusted: 0 };
    expect(await amounts(s, s.nov)).toEqual({
      ...none,
      opening: 100000,
      deposited: 50000,
      closing: 150000,
      pending: 0,
      expected: 150000,
    });
    expect(await amounts(s, s.dec)).toEqual({
      ...none,
      opening: 150000,
      deposited: 20000,
      adjusted: 2000,
      closing: 172000,
      pending: 30000,
      expected: 202000,
    });
    // O previsto de janeiro soma também o que falta em dezembro.
    expect(await amounts(s, s.jan)).toEqual({
      ...none,
      opening: 172000,
      deposited: 0,
      closing: 172000,
      pending: 50000,
      expected: 252000,
    });
  });

  it('o que faltou num ciclo fechado não é mais esperado', async () => {
    const s = await setup();
    const goal = await goalSince(s.ws, {});
    await makeGoalPlan(s.ws, goal, s.nov, 50000);
    await makeGoalMovement(s.ws, goal, s.nov, 10000);

    expect(await amounts(s, s.nov)).toMatchObject({ pending: 0, closing: 10000, expected: 10000 });
    expect(await amounts(s, s.dec)).toMatchObject({ opening: 10000, expected: 10000 });
  });

  it('o aporte conta no ciclo dele, mesmo com a data em outro', async () => {
    const s = await setup();
    const goal = await goalSince(s.ws, {});
    await makeGoalMovement(s.ws, goal, { id: s.dec.id, start_date: '2026-11-28' }, 30000);
    await makeGoalMovement(s.ws, goal, { id: s.dec.id, start_date: '2027-01-10' }, -5000);

    expect(await amounts(s, s.nov)).toMatchObject({ deposited: 0, closing: 0 });
    expect(await amounts(s, s.dec)).toMatchObject({
      opening: 0,
      deposited: 30000,
      withdrawn: 5000,
      closing: 25000,
    });
    expect(await amounts(s, s.jan)).toMatchObject({ opening: 25000, closing: 25000 });
  });

  it('o ajuste conta pela data; num dia sem ciclo, entra na abertura do seguinte', async () => {
    const s = await setup();
    const goal = await goalSince(s.ws, { initial_balance_cents: 10000 });
    await adjust(s, goal, 1, '2026-11-04');
    await adjust(s, goal, 20, '2026-11-05');
    await adjust(s, goal, 300, '2026-12-03');
    await adjust(s, goal, 4000, '2026-12-04');
    await adjust(s, goal, -50, '2027-01-04');

    expect(await amounts(s, s.nov)).toMatchObject({
      opening: 10001,
      adjusted: 320,
      closing: 10321,
    });
    expect(await amounts(s, s.dec)).toMatchObject({
      opening: 14321,
      adjusted: -50,
      closing: 14271,
    });
  });

  it('traz cada movimento do ciclo, do mais antigo para o mais novo', async () => {
    const s = await setup();
    const goal = await goalSince(s.ws, { target_cents: null });
    await makeGoalMovement(s.ws, goal, s.nov, 111);
    await adjust(s, goal, 300, '2026-12-20');
    await makeGoalMovement(s.ws, goal, { id: s.dec.id, start_date: '2026-12-10' }, 20000);
    await makeGoalMovement(s.ws, goal, { id: s.dec.id, start_date: '2026-12-25' }, -400);

    const [g] = await goals(s, s.dec);
    expect(g).toMatchObject({ goal_id: goal.id, target_cents: null, target_date: null });
    expect(g!.movements).toMatchObject([
      { kind: 'transfer', cycle_id: s.dec.id, amount_cents: 20000, occurred_on: '2026-12-10' },
      { kind: 'adjustment', cycle_id: null, amount_cents: 300, occurred_on: '2026-12-20' },
      { kind: 'transfer', cycle_id: s.dec.id, amount_cents: -400, occurred_on: '2026-12-25' },
    ]);
  });

  it('mostra as reservas que existiam no ciclo ou que mexeram nele, por nome', async () => {
    const s = await setup();
    const old = { archived: true };
    const moved = await goalSince(s.ws, { ...old, name: 'b com movimento' });
    await makeGoalMovement(s.ws, moved, s.nov, 100);
    await goalSince(s.ws, { ...old, name: 'arquivada parada' });
    // Meia-noite e meia do dia 04/12 em UTC ainda é 03/12 em São Paulo.
    await goalSince(s.ws, { name: 'C do último dia' }, '2026-12-04T00:30:00Z');
    await goalSince(s.ws, { name: 'criada depois' }, '2026-12-04T12:00:00Z');
    await goalSince(s.ws, { name: 'A antiga' });

    expect((await goals(s, s.nov)).map((g) => g.name)).toEqual([
      'A antiga',
      'b com movimento',
      'C do último dia',
    ]);
    expect((await goals(s, s.dec)).map((g) => g.name)).toEqual([
      'A antiga',
      'C do último dia',
      'criada depois',
    ]);
  });

  it('sem reservas, a lista vem vazia; ciclo inexistente dá 404', async () => {
    const s = await setup();
    expect(await goals(s, s.dec)).toEqual([]);
    expect((await get(s, '00000000-0000-4000-8000-000000000000')).statusCode).toBe(404);
  });

  it('viewer lê; quem não é membro recebe 404, e nada de outro espaço aparece', async () => {
    const s = await setup();
    const other = await makeUser();
    const otherWs = await makeWorkspace(other);
    await goalSince(otherWs, { name: 'De outro espaço' });
    await goalSince(s.ws, { name: 'Viagem' });
    const viewer = await makeUser();
    await addMember(s.ws, viewer, 'viewer');

    const res = await get(s, s.dec.id, viewer);
    expect(res.statusCode).toBe(200);
    expect(res.json<CycleGoalsBody>().items.map((g) => g.name)).toEqual(['Viagem']);
    expect((await get(s, s.dec.id, other)).statusCode).toBe(404);
    // O ciclo de um espaço não abre por outro.
    const crossed = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${otherWs.id}/cycles/${s.dec.id}/goals`,
      headers: await login(other),
    });
    expect(crossed.statusCode).toBe(404);
  });
});
