import { beforeEach, describe, expect, it } from 'vitest';
import { asAppUser, asOwner, resetDb } from '../helpers/db.js';
import {
  addMember,
  makeCategory,
  makeCycle,
  makeGoal,
  makeGoalMovement,
  makeGoalPlan,
  makeTransaction,
  makeUser,
  makeWorkspace,
} from '../helpers/factories.js';

const TABLES = ['goals', 'goal_cycle_plans', 'goal_movements'] as const;

describe('metas e reservas (BE-123)', () => {
  beforeEach(resetDb);

  const setup = async (nov: 'open' | 'closed' = 'open') => {
    const ana = await makeUser();
    const ws = await makeWorkspace(ana);
    const november = await makeCycle(ws, {
      start_date: '2026-11-05',
      end_date: '2026-12-04',
      status: nov,
    });
    const december = await makeCycle(ws, { start_date: '2026-12-05', end_date: '2027-01-04' });
    return { ana, ws, november, december };
  };

  const status = async (goal: { id: string }) =>
    (
      await asOwner<object>(
        `SELECT balance_cents::int AS balance, remaining_cents::int AS remaining,
                months_left::int AS months
           FROM goal_status WHERE id = $1`,
        [goal.id],
      )
    ).rows[0];

  /** Itens de reserva no checklist do ciclo: [tipo, nome, valor, falta, quitado]. */
  const items = async (cycle: { id: string }) =>
    (
      await asOwner<{
        item_kind: string;
        type: string;
        label: string;
        amount: number;
        pending: number;
        is_settled: boolean;
      }>(
        `SELECT item_kind, type::text, label, amount_cents::int AS amount,
                pending_cents::int AS pending, is_settled
           FROM cycle_checklist WHERE cycle_id = $1 AND item_kind LIKE 'goal%'
          ORDER BY item_kind, label`,
        [cycle.id],
      )
    ).rows.map((r) => [r.item_kind, r.type, r.label, r.amount, r.pending, r.is_settled]);

  const summary = async (cycle: { id: string }) =>
    (
      await asOwner<{ income: number; expense: number; projected: number }>(
        `SELECT COALESCE(pending_income_cents, 0)::int AS income,
                COALESCE(pending_expense_cents, 0)::int AS expense,
                projected_balance_cents::int AS projected
           FROM cycle_summary WHERE cycle_id = $1`,
        [cycle.id],
      )
    ).rows[0];

  describe('goal_status', () => {
    it('saldo = inicial + aportes − retiradas; retirar aumenta o que falta', async () => {
      const s = await setup();
      const goal = await makeGoal(s.ws, {
        target_cents: 1000000,
        initial_balance_cents: 100000,
        monthly_contribution_cents: 50000,
      });
      expect(await status(goal)).toEqual({ balance: 100000, remaining: 900000, months: 18 });

      await makeGoalMovement(s.ws, goal, s.november, 80000);
      await makeGoalMovement(s.ws, goal, s.december, 20000);
      expect(await status(goal)).toEqual({ balance: 200000, remaining: 800000, months: 16 });

      await makeGoalMovement(s.ws, goal, s.december, -70000);
      expect(await status(goal)).toEqual({ balance: 130000, remaining: 870000, months: 18 });
    });

    it('meses para cima; sem aporte mensal, nulo; alvo atingido ou passado, 0', async () => {
      const s = await setup();
      const goal = (initial_balance_cents: number, monthly_contribution_cents: number) =>
        makeGoal(s.ws, { target_cents: 10000, initial_balance_cents, monthly_contribution_cents });

      expect(await status(await goal(0, 3000))).toMatchObject({ months: 4 });
      expect(await status(await goal(0, 0))).toMatchObject({ remaining: 10000, months: null });
      expect(await status(await goal(10000, 0))).toMatchObject({ remaining: 0, months: 0 });
      expect(await status(await goal(15000, 3000))).toEqual({
        balance: 15000,
        remaining: 0,
        months: 0,
      });
    });

    it('alvo enorme com aporte de um centavo não estoura', async () => {
      const s = await setup();
      const goal = await makeGoal(s.ws, {
        target_cents: 1_000_000_000_000,
        monthly_contribution_cents: 1,
      });
      const { rows } = await asOwner<{ months: string }>(
        'SELECT months_left::text AS months FROM goal_status WHERE id = $1',
        [goal.id],
      );
      expect(rows[0]!.months).toBe('1000000000000');
    });
  });

  describe('cycle_checklist e cycle_summary', () => {
    it('aporte parcial: R$ 200,00 de R$ 500,00 deixa R$ 300,00 a pagar', async () => {
      const s = await setup();
      const goal = await makeGoal(s.ws, { name: 'Viagem' });
      await makeGoalPlan(s.ws, goal, s.november, 50000);
      expect(await items(s.november)).toEqual([
        ['goal_contribution', 'expense', 'Viagem', 50000, 50000, false],
      ]);

      await makeGoalMovement(s.ws, goal, s.november, 20000);
      expect(await items(s.november)).toEqual([
        ['goal_contribution', 'expense', 'Viagem', 50000, 30000, false],
      ]);
      expect(await summary(s.november)).toEqual({ income: 0, expense: 30000, projected: -30000 });
      expect(await items(s.december)).toEqual([]);
    });

    it('aporte acima do planejado, ou sem planejado: quitado com o valor aportado', async () => {
      const s = await setup();
      const viagem = await makeGoal(s.ws, { name: 'Viagem' });
      const carro = await makeGoal(s.ws, { name: 'Carro' });
      await makeGoalPlan(s.ws, viagem, s.november, 50000);
      await makeGoalMovement(s.ws, viagem, s.november, 60000);
      await makeGoalMovement(s.ws, carro, s.november, 1000);

      expect(await items(s.november)).toEqual([
        ['goal_contribution', 'expense', 'Carro', 1000, 0, true],
        ['goal_contribution', 'expense', 'Viagem', 60000, 0, true],
      ]);
      expect(await summary(s.november)).toEqual({ income: 0, expense: 0, projected: 0 });
    });

    it('retirada e aporte no mesmo ciclo: dois itens, e a retirada não abate o aporte', async () => {
      const s = await setup();
      const goal = await makeGoal(s.ws, { name: 'Viagem', initial_balance_cents: 100000 });
      await makeGoalPlan(s.ws, goal, s.november, 50000);
      await makeGoalMovement(s.ws, goal, s.november, 50000);
      await makeGoalMovement(s.ws, goal, s.november, -30000);
      await makeGoalMovement(s.ws, goal, s.november, -40000);

      expect(await items(s.november)).toEqual([
        ['goal_contribution', 'expense', 'Viagem', 50000, 0, true],
        ['goal_withdrawal', 'income', 'Viagem', 70000, 0, true],
      ]);
      expect(await summary(s.november)).toEqual({ income: 0, expense: 0, projected: 0 });
    });

    it('planejado 0 e sem movimento não aparece', async () => {
      const s = await setup();
      await makeGoalPlan(s.ws, await makeGoal(s.ws), s.november, 0);
      expect(await items(s.november)).toEqual([]);
    });

    it('os outros itens e os totais por categoria não mudam', async () => {
      const s = await setup();
      await makeTransaction(s.ws, {
        cycle: s.november,
        category_id: (await makeCategory(s.ws)).id,
        amount_cents: 7000,
      });
      const others = () =>
        asOwner(
          `SELECT * FROM cycle_checklist WHERE cycle_id = $1 AND item_kind NOT LIKE 'goal%'`,
          [s.november.id],
        ).then((r) => r.rows);
      const totals = () =>
        asOwner('SELECT * FROM cycle_category_totals').then((r) => r.rows as unknown[]);
      const before = [await others(), await totals()];
      expect(before.map((b) => b.length)).toEqual([1, 1]);

      const goal = await makeGoal(s.ws);
      await makeGoalPlan(s.ws, goal, s.november, 50000);
      await makeGoalMovement(s.ws, goal, s.november, 20000);
      await makeGoalMovement(s.ws, goal, s.november, -500);

      expect([await others(), await totals()]).toEqual(before);
      expect(await summary(s.november)).toMatchObject({ expense: 37000 });
    });
  });

  it('restrições: alvo > 0, sem valores negativos, movimento ≠ 0, nome único entre ativas', async () => {
    const s = await setup();
    const goal = await makeGoal(s.ws, { name: 'Viagem' });
    const check = { code: '23514' };

    await expect(makeGoal(s.ws, { target_cents: 0 })).rejects.toMatchObject(check);
    await expect(makeGoal(s.ws, { initial_balance_cents: -1 })).rejects.toMatchObject(check);
    await expect(makeGoal(s.ws, { monthly_contribution_cents: -1 })).rejects.toMatchObject(check);
    await expect(makeGoalPlan(s.ws, goal, s.november, -1)).rejects.toMatchObject(check);
    await expect(makeGoalMovement(s.ws, goal, s.november, 0)).rejects.toMatchObject(check);

    await expect(makeGoal(s.ws, { name: 'VIAGEM' })).rejects.toMatchObject({
      code: '23505',
      constraint: 'goals_name_per_ws',
    });
    await makeGoal(s.ws, { name: 'Viagem', archived: true });
  });

  it('recusa reserva ou ciclo de outro espaço', async () => {
    const s = await setup();
    const other = await makeWorkspace(await makeUser());
    const goal = await makeGoal(s.ws);
    const foreignGoal = await makeGoal(other);
    const foreignCycle = await makeCycle(other, {
      start_date: '2026-11-05',
      end_date: '2026-12-04',
    });
    const fk = { code: '23503' };

    await expect(makeGoalPlan(s.ws, foreignGoal, s.november, 1)).rejects.toMatchObject(fk);
    await expect(makeGoalPlan(s.ws, goal, foreignCycle, 1)).rejects.toMatchObject(fk);
    await expect(makeGoalMovement(s.ws, foreignGoal, s.november, 1)).rejects.toMatchObject(fk);
    await expect(makeGoalMovement(s.ws, goal, foreignCycle, 1)).rejects.toMatchObject(fk);
  });

  it('RLS das três tabelas: editor grava, viewer só lê, e quem é de fora não vê nada', async () => {
    const s = await setup();
    const goal = await makeGoal(s.ws);
    await makeGoalPlan(s.ws, goal, s.november, 50000);
    await makeGoalMovement(s.ws, goal, s.november, 20000);
    const viewer = await makeUser();
    await addMember(s.ws, viewer, 'viewer');
    const bruno = await makeUser();
    await makeWorkspace(bruno);

    const reads = [...TABLES, 'goal_status', 'goal_cycle_totals'];
    const inserts: [string, unknown[]][] = [
      [`INSERT INTO goals (workspace_id, name, target_cents) VALUES ($1, 'Nova', 1)`, [s.ws.id]],
      [
        `INSERT INTO goal_cycle_plans (workspace_id, goal_id, cycle_id, planned_cents)
         VALUES ($1, $2, $3, 1)`,
        [s.ws.id, goal.id, s.december.id],
      ],
      [
        `INSERT INTO goal_movements (workspace_id, goal_id, cycle_id, amount_cents, occurred_on)
         VALUES ($1, $2, $3, 1, '2026-11-10')`,
        [s.ws.id, goal.id, s.november.id],
      ],
    ];

    for (const [user, visible, writes] of [
      [s.ana, 1, true],
      [viewer, 1, false],
      [bruno, 0, false],
    ] as const) {
      await asAppUser(user.id, async (c) => {
        for (const t of reads) {
          expect((await c.query(`SELECT 1 FROM ${t}`)).rowCount, t).toBe(visible);
        }
        for (const t of TABLES) {
          const res = await c.query(`UPDATE ${t} SET workspace_id = workspace_id`);
          expect(res.rowCount, t).toBe(writes ? 1 : 0);
        }
      });
      for (const [sql, params] of inserts) {
        const insert = asAppUser(user.id, (c) => c.query(sql, params));
        if (writes) expect((await insert).rowCount).toBe(1);
        else await expect(insert).rejects.toMatchObject({ code: '42501' });
      }
    }
  });

  it('ciclo fechado: planejado e movimentos não mudam', async () => {
    const s = await setup('closed');
    const goal = await makeGoal(s.ws);
    await makeGoalPlan(s.ws, goal, s.november, 50000);
    await makeGoalMovement(s.ws, goal, s.november, 20000);
    const closed = { code: 'P0001', message: 'CYCLE_CLOSED' };

    for (const sql of [
      'UPDATE goal_cycle_plans SET planned_cents = 1',
      'DELETE FROM goal_cycle_plans',
      'UPDATE goal_movements SET amount_cents = 1',
      'DELETE FROM goal_movements',
    ]) {
      await expect(asOwner(sql), sql).rejects.toMatchObject(closed);
    }
    await expect(
      asOwner(
        `INSERT INTO goal_movements (workspace_id, goal_id, cycle_id, amount_cents, occurred_on)
         VALUES ($1, $2, $3, 1, '2026-11-10')`,
        [s.ws.id, goal.id, s.november.id],
      ),
    ).rejects.toMatchObject(closed);
  });
});
