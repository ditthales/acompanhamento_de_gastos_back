import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, asOwnerUnguarded, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeAccount,
  makeCycle,
  makeInstallmentPlan,
  makeRegisteredUser,
  makeUser,
} from '../../helpers/factories.js';

interface Result {
  plan: {
    id: string;
    cancelled_at: string | null;
    status: { state: string; current_number: number | null; remaining: number };
  };
  deleted: number;
}

interface ErrorBody {
  error: { code: string; details?: { field?: string; issue: string }[] };
}

describe('POST {ws}/installment-plans/{id}/cancel (BE-084)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /** Ciclos nov-26 (fechado), dez-26 (aberto), jan-27 e fev-27 (planejados); cartão Inter. */
  const setup = async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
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
    const feb = await makeCycle(ws, { start_date: '2027-02-05', end_date: '2027-03-04' });
    const inter = await makeAccount(ws, { name: 'Inter', kind: 'credit_card', closing_day: 3 });
    return { ana, ws, nov, dec, jan, feb, inter };
  };
  type S = Awaited<ReturnType<typeof setup>>;

  /** 12x com a 1ª em jul/26: 5ª em nov (fechado), 6ª em dez, 7ª em jan e 8ª em fev. */
  const makePlan = async (s: S) => {
    const res = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${s.ws.id}/installment-plans`,
      headers: await login(s.ana),
      payload: {
        description: 'Notebook',
        account_id: s.inter.id,
        installments_count: 12,
        installment_amount_cents: 28063,
        first_reference_month: '2026-07-01',
      },
    });
    expect(res.statusCode).toBe(201);
    const { plan } = res.json<{ plan: { id: string } }>();
    await asOwnerUnguarded(
      `INSERT INTO transactions (workspace_id, cycle_id, type, account_id, description,
                                 amount_cents, occurred_on, installment_plan_id, installment_number)
       VALUES ($1, $2, 'expense', $3, 'Notebook', 28063, '2026-11-05', $4, 5)`,
      [s.ws.id, s.nov.id, s.inter.id, plan.id],
    );
    return plan;
  };

  const cancel = async (user: { id: string }, wsId: string, id: string, body?: unknown) =>
    app.inject({
      method: 'POST',
      url: `/v1/workspaces/${wsId}/installment-plans/${id}/cancel`,
      headers: await login(user),
      ...(body === undefined ? {} : { payload: body as Record<string, unknown> }),
    });

  const alive = async (planId: string) =>
    (
      await asOwner<{ cycle_id: string; installment_number: number }>(
        `SELECT cycle_id, installment_number FROM transactions
          WHERE installment_plan_id = $1 AND deleted_at IS NULL ORDER BY installment_number`,
        [planId],
      )
    ).rows;

  it('cancelar no meio: a parcela do mês atual fica, as futuras saem; sem corpo', async () => {
    const s = await setup();
    const plan = await makePlan(s);

    const res = await cancel(s.ana, s.ws.id, plan.id);

    expect(res.statusCode).toBe(200);
    const body = res.json<Result>();
    expect(body.deleted).toBe(2);
    expect(body.plan.cancelled_at).toEqual(expect.any(String));
    expect(body.plan.status).toMatchObject({
      state: 'cancelled',
      current_number: null,
      remaining: 0,
    });
    expect(await alive(plan.id)).toEqual([
      { cycle_id: s.nov.id, installment_number: 5 },
      { cycle_id: s.dec.id, installment_number: 6 },
    ]);
  });

  it('effective_reference_month = dez: a de dez também sai; a do fechado fica', async () => {
    const s = await setup();
    const plan = await makePlan(s);

    const res = await cancel(s.ana, s.ws.id, plan.id, { effective_reference_month: '2026-12-01' });

    expect(res.json<Result>().deleted).toBe(3);
    expect(await alive(plan.id)).toEqual([{ cycle_id: s.nov.id, installment_number: 5 }]);
  });

  it('effective_reference_month antes do fechado não mexe no ciclo fechado', async () => {
    const s = await setup();
    const plan = await makePlan(s);

    const res = await cancel(s.ana, s.ws.id, plan.id, { effective_reference_month: '2026-01-01' });

    expect(res.statusCode).toBe(200);
    expect(await alive(plan.id)).toEqual([{ cycle_id: s.nov.id, installment_number: 5 }]);
  });

  it('o mês da parcela é o do ciclo, não o occurred_on', async () => {
    const s = await setup();
    const plan = await makePlan(s);
    // A parcela de jan com data de compra editada para dezembro continua sendo de jan.
    await asOwner(
      `UPDATE transactions SET occurred_on = '2026-12-20'
        WHERE installment_plan_id = $1 AND cycle_id = $2`,
      [plan.id, s.jan.id],
    );

    await cancel(s.ana, s.ws.id, plan.id, {});

    expect((await alive(plan.id)).map((r) => r.installment_number)).toEqual([5, 6]);
  });

  it('cancelar de novo: 200 sem mudança, deleted 0', async () => {
    const s = await setup();
    const plan = await makePlan(s);
    const first = (await cancel(s.ana, s.ws.id, plan.id)).json<Result>();

    const again = await cancel(s.ana, s.ws.id, plan.id, {
      effective_reference_month: '2026-12-01',
    });

    expect(again.statusCode).toBe(200);
    expect(again.json<Result>()).toMatchObject({
      deleted: 0,
      plan: { cancelled_at: first.plan.cancelled_at, status: { state: 'cancelled' } },
    });
    expect((await alive(plan.id)).map((r) => r.installment_number)).toEqual([5, 6]);
  });

  it('ciclo criado depois do cancelamento não recebe parcela', async () => {
    const s = await setup();
    const plan = await makePlan(s);
    await cancel(s.ana, s.ws.id, plan.id);

    const created = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${s.ws.id}/cycles`,
      headers: await login(s.ana),
      payload: { reference_month: '2027-03-01', start_date: '2027-03-05' },
    });

    expect(created.statusCode).toBe(201);
    expect((await alive(plan.id)).map((r) => r.installment_number)).toEqual([5, 6]);
  });

  it('o plano cancelado sai da tabela de Prestações e aparece com state=cancelled', async () => {
    const s = await setup();
    const plan = await makePlan(s);
    await cancel(s.ana, s.ws.id, plan.id);
    const headers = await login(s.ana);

    const active = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${s.ws.id}/installment-plans`,
      headers,
    });
    const cancelled = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${s.ws.id}/installment-plans?state=cancelled`,
      headers,
    });

    expect(active.json<{ items: unknown[] }>().items).toEqual([]);
    expect(cancelled.json<{ items: { id: string }[] }>().items.map((p) => p.id)).toEqual([plan.id]);
  });

  describe('erros e permissões', () => {
    it('id que não existe ou de outro workspace → 404', async () => {
      const s = await setup();
      const other = await makeRegisteredUser();
      const card = await makeAccount({ id: other.workspaceId }, { name: 'Alheio' });
      const foreign = await makeInstallmentPlan(
        { id: other.workspaceId },
        { account_id: card.id, first_reference_month: '2026-12-01' },
      );

      expect((await cancel(s.ana, s.ws.id, randomUUID())).statusCode).toBe(404);
      expect((await cancel(s.ana, s.ws.id, foreign.id)).statusCode).toBe(404);
    });

    it('mês fora do dia 1 ou campo desconhecido → 400', async () => {
      const s = await setup();
      const plan = await makePlan(s);

      const res = await cancel(s.ana, s.ws.id, plan.id, {
        effective_reference_month: '2026-12-15',
      });
      expect(res.statusCode).toBe(400);
      expect(res.json<ErrorBody>().error.details?.[0]?.field).toBe('effective_reference_month');
      expect((await cancel(s.ana, s.ws.id, plan.id, { paid_cents: 100 })).statusCode).toBe(400);
    });

    it('viewer → 403; editor → 200; sem acesso → 404', async () => {
      const s = await setup();
      const plan = await makePlan(s);
      const viewer = await makeUser();
      const editor = await makeUser();
      const stranger = await makeUser();
      await addMember(s.ws, viewer, 'viewer');
      await addMember(s.ws, editor, 'editor');

      expect((await cancel(viewer, s.ws.id, plan.id)).statusCode).toBe(403);
      expect((await cancel(stranger, s.ws.id, plan.id)).statusCode).toBe(404);
      expect((await cancel(editor, s.ws.id, plan.id)).statusCode).toBe(200);
    });
  });
});
