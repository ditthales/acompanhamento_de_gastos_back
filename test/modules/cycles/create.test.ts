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
  makeRecurringTemplate,
  makeRegisteredUser,
  makeUser,
} from '../../helpers/factories.js';

interface Created {
  cycle: {
    id: string;
    label: string;
    reference_month: string;
    start_date: string;
    end_date: string;
    status: string;
    notes: string | null;
    created_at: string;
    closed_at: string | null;
  };
  generated: {
    carryovers: number;
    statements: number;
    recurring_transactions: number;
    installment_transactions: number;
  };
}

interface ErrorBody {
  error: { code: string; details?: { field?: string; issue: string; cycle_id?: string }[] };
}

describe('POST {ws}/cycles (BE-052)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const post = async (user: { id: string }, workspaceId: string, body: unknown) =>
    app.inject({
      method: 'POST',
      url: `/v1/workspaces/${workspaceId}/cycles`,
      headers: await login(user),
      payload: body as object,
    });

  const cycleRow = async (id: string) =>
    (
      await asOwner<{ status: string; closed_at: Date | null }>(
        `SELECT status::text, closed_at FROM cycles WHERE id = $1`,
        [id],
      )
    ).rows[0];

  it('primeiro ciclo sem datas: começa no reference_month, termina no fim do mês, label dez-26', async () => {
    const ana = await makeRegisteredUser();

    const res = await post(ana, ana.workspaceId, { reference_month: '2026-12-01' });

    expect(res.statusCode).toBe(201);
    const body = res.json<Created>();
    expect(body).toEqual({
      cycle: {
        id: expect.any(String) as string,
        label: 'dez-26',
        reference_month: '2026-12-01',
        start_date: '2026-12-01',
        end_date: '2026-12-31',
        status: 'planned',
        notes: null,
        created_at: expect.stringMatching(/Z$/) as string,
        closed_at: null,
      },
      generated: {
        statements: 0,
        recurring_transactions: 0,
        installment_transactions: 0,
        goal_contributions: 0,
        carryovers: 0,
      },
    });
    expect(res.headers.location).toBe(`/v1/workspaces/${ana.workspaceId}/cycles/${body.cycle.id}`);
  });

  it('segundo ciclo emenda no anterior: 2027-01-05 a 2027-02-04, jan-fev-27', async () => {
    const ana = await makeRegisteredUser();
    await makeCycle(
      { id: ana.workspaceId },
      { start_date: '2026-12-05', end_date: '2027-01-04', status: 'open' },
    );

    const res = await post(ana, ana.workspaceId, { reference_month: '2027-01-01' });

    expect(res.statusCode).toBe(201);
    expect(res.json<Created>().cycle).toMatchObject({
      label: 'jan-fev-27',
      start_date: '2027-01-05',
      end_date: '2027-02-04',
      status: 'planned',
    });
  });

  it('aceita id, datas, label e notes informados', async () => {
    const ana = await makeRegisteredUser();
    const id = randomUUID();

    const res = await post(ana, ana.workspaceId, {
      id,
      reference_month: '2026-12-01',
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      label: '  dezembro  ',
      notes: 'mês das festas',
    });

    expect(res.statusCode).toBe(201);
    expect(res.json<Created>().cycle).toMatchObject({
      id,
      label: 'dezembro',
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      notes: 'mês das festas',
    });
    expect(
      (await post(ana, ana.workspaceId, { id, reference_month: '2027-03-01' })).json<ErrorBody>()
        .error.code,
    ).toBe('DUPLICATE_ID');
  });

  it('datas que cruzam outro ciclo: 409 CYCLE_OVERLAP', async () => {
    const ana = await makeRegisteredUser();
    await makeCycle({ id: ana.workspaceId }, { start_date: '2026-12-05', end_date: '2027-01-04' });

    const res = await post(ana, ana.workspaceId, {
      reference_month: '2027-01-01',
      start_date: '2027-01-01',
    });

    expect(res.statusCode).toBe(409);
    expect(res.json<ErrorBody>().error.code).toBe('CYCLE_OVERLAP');
  });

  it('mesmo reference_month: 409 REFERENCE_MONTH_TAKEN com field reference_month', async () => {
    const ana = await makeRegisteredUser();
    await makeCycle({ id: ana.workspaceId }, { start_date: '2026-12-05', end_date: '2027-01-04' });

    const res = await post(ana, ana.workspaceId, {
      reference_month: '2026-12-01',
      start_date: '2027-03-01',
    });

    expect(res.statusCode).toBe(409);
    const { error } = res.json<ErrorBody>();
    expect(error.code).toBe('REFERENCE_MONTH_TAKEN');
    expect(error.details?.[0]?.field).toBe('reference_month');
  });

  it('status open com outro aberto: 409; com close_current o anterior fecha', async () => {
    const ana = await makeRegisteredUser();
    const dec = await makeCycle(
      { id: ana.workspaceId },
      { start_date: '2026-12-05', end_date: '2027-01-04', status: 'open' },
    );

    const conflict = await post(ana, ana.workspaceId, {
      reference_month: '2027-01-01',
      status: 'open',
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json<ErrorBody>().error).toMatchObject({
      code: 'OPEN_CYCLE_EXISTS',
      details: [{ issue: 'open_cycle', cycle_id: dec.id }],
    });
    expect((await cycleRow(dec.id))?.status).toBe('open');

    const res = await post(ana, ana.workspaceId, {
      reference_month: '2027-01-01',
      status: 'open',
      close_current: true,
    });

    expect(res.statusCode).toBe(201);
    expect(res.json<Created>().cycle.status).toBe('open');
    const old = await cycleRow(dec.id);
    expect(old?.status).toBe('closed');
    expect(old?.closed_at).toBeInstanceOf(Date);
  });

  it('status open sem outro aberto: cria aberto', async () => {
    const ana = await makeRegisteredUser();

    const res = await post(ana, ana.workspaceId, { reference_month: '2026-12-01', status: 'open' });

    expect(res.statusCode).toBe(201);
    expect(res.json<Created>().cycle.status).toBe('open');
  });

  it('uma fatura por cartão ativo: 2 cartões + 1 arquivado + 1 corrente → 2', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const inter = await makeAccount(ws, {
      name: 'Inter',
      kind: 'credit_card',
      closing_day: 3,
      due_day: 10,
    });
    await makeAccount(ws, { name: 'Nubank', kind: 'credit_card', closing_day: 28, due_day: 5 });
    await makeAccount(ws, { name: 'Antigo', kind: 'credit_card', closing_day: 1, archived: true });
    await makeAccount(ws, { name: 'Itaú', kind: 'checking' });

    const res = await post(ana, ana.workspaceId, {
      reference_month: '2026-12-01',
      start_date: '2026-12-05',
      end_date: '2027-01-04',
    });

    expect(res.json<Created>().generated.statements).toBe(2);
    const { rows } = await asOwner<{ closing_date: string; due_date: string }>(
      `SELECT closing_date::text, due_date::text FROM account_statements
        WHERE cycle_id = $1 AND account_id = $2`,
      [res.json<Created>().cycle.id, inter.id],
    );
    expect(rows).toEqual([{ closing_date: '2026-12-03', due_date: '2026-12-10' }]);
  });

  it('parcelas: plano 10x com 1ª 5 meses antes gera a 6; terminado e cancelado não geram', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const card = await makeAccount(ws, { kind: 'credit_card', closing_day: 3, due_day: 10 });
    const active = await makeInstallmentPlan(ws, {
      account_id: card.id,
      first_reference_month: '2026-07-01',
    });
    const finished = await makeInstallmentPlan(ws, {
      account_id: card.id,
      first_reference_month: '2026-01-01',
      installments_count: 3,
    });
    const cancelled = await makeInstallmentPlan(ws, {
      account_id: card.id,
      first_reference_month: '2026-07-01',
      cancelled: true,
    });

    const res = await post(ana, ana.workspaceId, { reference_month: '2026-12-01' });

    expect(res.json<Created>().generated.installment_transactions).toBe(1);
    const { rows } = await asOwner<{ installment_plan_id: string; installment_number: number }>(
      `SELECT installment_plan_id, installment_number FROM transactions WHERE cycle_id = $1
        AND installment_plan_id IS NOT NULL`,
      [res.json<Created>().cycle.id],
    );
    expect(rows).toEqual([{ installment_plan_id: active.id, installment_number: 6 }]);
    expect(rows.some((r) => [finished.id, cancelled.id].includes(r.installment_plan_id))).toBe(
      false,
    );
  });

  it('recorrentes: ativo gera, com ends_on_month anterior não gera', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const active = await makeRecurringTemplate(ws, { starts_on_month: '2026-01-01' });
    await makeRecurringTemplate(ws, {
      starts_on_month: '2026-01-01',
      ends_on_month: '2026-11-01',
      description: 'Acabou',
    });

    const res = await post(ana, ana.workspaceId, { reference_month: '2026-12-01' });

    expect(res.json<Created>().generated.recurring_transactions).toBe(1);
    const { rows } = await asOwner<{ recurring_template_id: string }>(
      `SELECT recurring_template_id FROM transactions WHERE cycle_id = $1`,
      [res.json<Created>().cycle.id],
    );
    expect(rows).toEqual([{ recurring_template_id: active.id }]);
  });

  it('validação: reference_month dia 1, end_date não antes de start_date, sem campos extras', async () => {
    const ana = await makeRegisteredUser();

    for (const body of [
      {},
      { reference_month: '2026-12-15' },
      { reference_month: '2026-12-01', start_date: '2026-12-10', end_date: '2026-12-09' },
      { reference_month: '2026-12-01', status: 'closed' },
      { reference_month: '2026-12-01', label: '' },
      { reference_month: '2026-12-01', notes: 'x'.repeat(1001) },
      { reference_month: '2026-12-01', foo: 1 },
    ]) {
      const res = await post(ana, ana.workspaceId, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json<ErrorBody>().error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('end_date informado antes do start_date padrão: 400', async () => {
    const ana = await makeRegisteredUser();
    await makeCycle({ id: ana.workspaceId }, { start_date: '2026-12-05', end_date: '2027-01-04' });

    const res = await post(ana, ana.workspaceId, {
      reference_month: '2027-01-01',
      end_date: '2027-01-03',
    });

    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().error.details?.[0]?.field).toBe('end_date');
  });

  it('viewer não pode: 403; editor pode', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const viewer = await makeUser();
    await addMember(ws, viewer, 'viewer');
    const editor = await makeUser();
    await addMember(ws, editor, 'editor');

    expect(
      (await post(viewer, ana.workspaceId, { reference_month: '2026-12-01' })).statusCode,
    ).toBe(403);
    expect(
      (await post(editor, ana.workspaceId, { reference_month: '2026-12-01' })).statusCode,
    ).toBe(201);
  });
});
