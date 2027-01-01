import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeAccount,
  makeCycle,
  makeInstallmentPlan,
  makeRegisteredUser,
  makeUser,
} from '../../helpers/factories.js';

interface Installment {
  number: number;
  reference_month: string;
  transaction_id: string | null;
  cycle_id: string | null;
  state: string;
  is_settled?: boolean;
}

interface Detail {
  id: string;
  description: string;
  first_reference_month: string;
  status: { reference_month: string; state: string; current_number: number | null };
  installments: Installment[];
}

interface ErrorBody {
  error: { code: string };
}

describe('GET {ws}/installment-plans/{id} (BE-082)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /** Ciclos dez-26 (aberto) e jan-27 (planejado); cartão Inter e empréstimo vencendo dia 15. */
  const setup = async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const dec = await makeCycle(ws, {
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      status: 'open',
    });
    const jan = await makeCycle(ws, { start_date: '2027-01-05', end_date: '2027-02-04' });
    const inter = await makeAccount(ws, { name: 'Inter', kind: 'credit_card', closing_day: 3 });
    const loan = await makeAccount(ws, { name: 'Nu empréstimo', kind: 'loan', due_day: 15 });
    return { ana, ws, dec, jan, inter, loan };
  };

  /** Cria pelo `POST` (BE-081), que já gera as parcelas nos ciclos existentes. */
  const createPlan = async (user: { id: string }, wsId: string, body: Record<string, unknown>) => {
    const res = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${wsId}/installment-plans`,
      headers: await login(user),
      payload: { description: 'Notebook', installment_amount_cents: 28063, ...body },
    });
    expect(res.statusCode).toBe(201);
    return res.json<{ plan: { id: string } }>().plan;
  };

  const get = async (user: { id: string }, wsId: string, id: string, query = '') =>
    app.inject({
      method: 'GET',
      url: `/v1/workspaces/${wsId}/installment-plans/${id}${query}`,
      headers: await login(user),
    });

  const states = (d: Detail) => d.installments.map((i) => `${i.number}:${i.state}`);

  it('compra antiga 12x na 6ª: 1 a 5 not_generated, 6 e 7 generated, 8 a 12 future', async () => {
    const s = await setup();
    const plan = await createPlan(s.ana, s.ws.id, {
      account_id: s.inter.id,
      installments_count: 12,
      current_installment: 6,
      current_reference_month: '2026-12-01',
    });

    const res = await get(s.ana, s.ws.id, plan.id);

    expect(res.statusCode).toBe(200);
    const body = res.json<Detail>();
    expect(body).toMatchObject({
      id: plan.id,
      description: 'Notebook',
      first_reference_month: '2026-07-01',
      status: { reference_month: '2026-12-01', state: 'active', current_number: 6 },
    });
    expect(states(body)).toEqual([
      '1:not_generated',
      '2:not_generated',
      '3:not_generated',
      '4:not_generated',
      '5:not_generated',
      '6:generated',
      '7:generated',
      '8:future',
      '9:future',
      '10:future',
      '11:future',
      '12:future',
    ]);

    const tx = (
      await asOwner<{ id: string; installment_number: number }>(
        `SELECT id, installment_number FROM transactions WHERE installment_plan_id = $1
          ORDER BY installment_number`,
        [plan.id],
      )
    ).rows;
    expect(body.installments[0]).toEqual({
      number: 1,
      reference_month: '2026-07-01',
      transaction_id: null,
      cycle_id: null,
      state: 'not_generated',
    });
    expect(body.installments[5]).toEqual({
      number: 6,
      reference_month: '2026-12-01',
      transaction_id: tx[0]!.id,
      cycle_id: s.dec.id,
      state: 'generated',
      is_settled: false,
    });
    expect(body.installments[6]).toMatchObject({ transaction_id: tx[1]!.id, cycle_id: s.jan.id });
    expect(body.installments[11]).toEqual({
      number: 12,
      reference_month: '2027-06-01',
      transaction_id: null,
      cycle_id: null,
      state: 'future',
    });
  });

  it('is_settled da parcela no cartão segue a fatura do ciclo', async () => {
    const s = await setup();
    const plan = await createPlan(s.ana, s.ws.id, {
      account_id: s.inter.id,
      installments_count: 3,
      first_reference_month: '2026-12-01',
    });
    // Fatura de dez paga; a de jan existe e está em aberto.
    await asOwner(
      `INSERT INTO account_statements (workspace_id, account_id, cycle_id, closing_date, due_date,
                                       settled_at)
       VALUES ($1, $2, $3, '2027-01-03', '2027-01-10', now()),
              ($1, $2, $4, '2027-02-03', '2027-02-10', NULL)`,
      [s.ws.id, s.inter.id, s.dec.id, s.jan.id],
    );

    const body = (await get(s.ana, s.ws.id, plan.id)).json<Detail>();

    expect(body.installments.map((i) => i.is_settled)).toEqual([true, false, undefined]);
  });

  it('is_settled da parcela de empréstimo segue o settled_at do lançamento', async () => {
    const s = await setup();
    const plan = await createPlan(s.ana, s.ws.id, {
      account_id: s.loan.id,
      installments_count: 2,
      first_reference_month: '2026-12-01',
    });
    await asOwner(
      `UPDATE transactions SET settled_at = now()
        WHERE installment_plan_id = $1 AND installment_number = 1`,
      [plan.id],
    );

    const body = (await get(s.ana, s.ws.id, plan.id)).json<Detail>();

    expect(body.installments.map((i) => i.is_settled)).toEqual([true, false]);
  });

  it('ciclo fechado sem a parcela → not_generated; mês sem ciclo entre ciclos → future', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    await makeCycle(ws, { start_date: '2026-11-05', end_date: '2026-12-04', status: 'closed' });
    await makeCycle(ws, { start_date: '2026-12-05', end_date: '2027-01-04', status: 'open' });
    // jan-27 não existe; fev-27 já foi planejado.
    await makeCycle(ws, { start_date: '2027-02-05', end_date: '2027-03-04' });
    const card = await makeAccount(ws, { name: 'Inter', kind: 'credit_card', closing_day: 3 });
    const plan = await createPlan(ana, ws.id, {
      account_id: card.id,
      installments_count: 5,
      first_reference_month: '2026-10-01',
    });

    const body = (await get(ana, ws.id, plan.id)).json<Detail>();

    expect(states(body)).toEqual([
      '1:not_generated', // out-26: antes do primeiro ciclo
      '2:not_generated', // nov-26: ciclo fechado
      '3:generated', // dez-26
      '4:future', // jan-27: ciclo ainda não existe
      '5:generated', // fev-27
    ]);
  });

  it('plano cancelado: as parcelas sem lançamento ficam not_generated', async () => {
    const s = await setup();
    const plan = await makeInstallmentPlan(s.ws, {
      account_id: s.inter.id,
      installments_count: 4,
      first_reference_month: '2026-12-01',
      cancelled: true,
    });

    const body = (await get(s.ana, s.ws.id, plan.id)).json<Detail>();

    expect(body.status.state).toBe('cancelled');
    expect(body.installments.every((i) => i.state === 'not_generated')).toBe(true);
  });

  it('workspace sem nenhum ciclo: tudo future', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const card = await makeAccount(ws, { name: 'Inter', kind: 'credit_card', closing_day: 3 });
    const plan = await makeInstallmentPlan(ws, {
      account_id: card.id,
      installments_count: 2,
      first_reference_month: '2026-07-01',
    });

    const body = (await get(ana, ws.id, plan.id)).json<Detail>();

    expect(states(body)).toEqual(['1:future', '2:future']);
  });

  it('month muda a situação do plano', async () => {
    const s = await setup();
    const plan = await makeInstallmentPlan(s.ws, {
      account_id: s.inter.id,
      first_reference_month: '2026-07-01',
    });

    const body = (await get(s.ana, s.ws.id, plan.id, '?month=2027-05-01')).json<Detail>();

    expect(body.status).toMatchObject({ reference_month: '2027-05-01', state: 'finished' });
  });

  it('parcela excluída (suave) não conta como gerada', async () => {
    const s = await setup();
    const plan = await createPlan(s.ana, s.ws.id, {
      account_id: s.inter.id,
      installments_count: 2,
      first_reference_month: '2026-12-01',
    });
    await asOwner(
      `UPDATE transactions SET deleted_at = now()
        WHERE installment_plan_id = $1 AND installment_number = 2`,
      [plan.id],
    );

    const body = (await get(s.ana, s.ws.id, plan.id)).json<Detail>();

    expect(states(body)).toEqual(['1:generated', '2:not_generated']);
  });

  describe('erros e permissões', () => {
    it('id que não existe → 404 NOT_FOUND', async () => {
      const s = await setup();

      const res = await get(s.ana, s.ws.id, randomUUID());

      expect(res.statusCode).toBe(404);
      expect(res.json<ErrorBody>().error.code).toBe('NOT_FOUND');
    });

    it('plano de outro workspace → 404', async () => {
      const s = await setup();
      const other = await makeRegisteredUser();
      const card = await makeAccount({ id: other.workspaceId }, { name: 'Alheio' });
      const foreign = await makeInstallmentPlan(
        { id: other.workspaceId },
        { account_id: card.id, first_reference_month: '2026-12-01' },
      );

      expect((await get(s.ana, s.ws.id, foreign.id)).statusCode).toBe(404);
    });

    it('id inválido ou month fora do dia 1 → 400', async () => {
      const s = await setup();
      const plan = await makeInstallmentPlan(s.ws, {
        account_id: s.inter.id,
        first_reference_month: '2026-12-01',
      });

      expect((await get(s.ana, s.ws.id, 'abc')).statusCode).toBe(400);
      expect((await get(s.ana, s.ws.id, plan.id, '?month=2026-12-10')).statusCode).toBe(400);
    });

    it('viewer lê; sem acesso ao workspace → 404', async () => {
      const s = await setup();
      const plan = await makeInstallmentPlan(s.ws, {
        account_id: s.inter.id,
        first_reference_month: '2026-12-01',
      });
      const viewer = await makeUser();
      const stranger = await makeUser();
      await addMember(s.ws, viewer, 'viewer');

      expect((await get(viewer, s.ws.id, plan.id)).statusCode).toBe(200);
      const denied = await get(stranger, s.ws.id, plan.id);
      expect(denied.statusCode).toBe(404);
      expect(denied.json<ErrorBody>().error.code).toBe('WORKSPACE_NOT_FOUND');
    });
  });
});
