import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwnerUnguarded, resetDb } from '../../helpers/db.js';
import { makeAccount, makeCycle, makeRegisteredUser } from '../../helpers/factories.js';

interface Tx {
  id: string;
  cycle_id: string;
  description: string;
  occurred_on: string;
  due_date: string | null;
  custom_dates: boolean;
}

interface ErrorBody {
  error: { code: string; details?: { field?: string; issue: string; fields?: string[] }[] };
}

/** Salário dia 28 (recorrente) e empréstimo dia 15, em dois ciclos: 28/12–27/01 e 28/01–27/02. */
describe('Vencimento ajustado de um lançamento gerado (BE-158)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const setup = async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const base = `/v1/workspaces/${ws.id}`;
    const call = async (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) =>
      app.inject({
        method,
        url: `${base}${url}`,
        headers: await login(ana),
        ...(payload && { payload }),
      });
    const dec = await makeCycle(ws, {
      start_date: '2026-12-28',
      end_date: '2027-01-27',
      status: 'open',
    });
    const jan = await makeCycle(ws, { start_date: '2027-01-28', end_date: '2027-02-27' });
    const loan = await makeAccount(ws, { name: 'Empréstimo', kind: 'loan', due_day: 15 });
    const card = await makeAccount(ws, { name: 'Inter', kind: 'credit_card', closing_day: 28 });

    const salary = (
      await call('POST', '/recurring-templates', {
        type: 'income',
        description: 'Salário',
        amount_cents: 500000,
        day_of_month: 28,
        starts_on_month: '2026-12-01',
        apply_to_open_cycles: true,
      })
    ).json<{ template: { id: string } }>().template;
    const plan = async (accountId: string, description: string) =>
      (
        await call('POST', '/installment-plans', {
          account_id: accountId,
          description,
          installment_amount_cents: 30000,
          installments_count: 10,
          first_reference_month: '2026-12-01',
        })
      ).json<{ plan: { id: string } }>().plan;
    const loanPlan = await plan(loan.id, 'Empréstimo');
    await plan(card.id, 'Notebook');

    const find = async (cycleId: string, description: string) =>
      (await call('GET', `/transactions?cycle_id=${cycleId}`))
        .json<{ items: Tx[] }>()
        .items.find((t) => t.description === description)!;
    const patch = async (description: string, body: object) =>
      call('PATCH', `/transactions/${(await find(dec.id, description)).id}`, body);
    return { call, dec, jan, loan, salary, loanPlan, find, patch };
  };

  it('adianta o salário só neste ciclo, e a data acompanha', async () => {
    const { dec, jan, find, patch } = await setup();
    expect(await find(dec.id, 'Salário')).toMatchObject({
      due_date: '2026-12-28',
      custom_dates: false,
    });

    const res = await patch('Salário', { due_date: '2026-12-24' });

    expect(res.statusCode).toBe(200);
    expect(res.json<Tx>()).toMatchObject({
      due_date: '2026-12-24',
      occurred_on: '2026-12-24',
      custom_dates: true,
    });
    expect(await find(jan.id, 'Salário')).toMatchObject({
      due_date: '2027-01-28',
      custom_dates: false,
    });
  });

  it('occurred_on no corpo vale como veio', async () => {
    const { patch } = await setup();

    const res = await patch('Salário', { due_date: '2026-12-24', occurred_on: '2026-12-29' });

    expect(res.json<Tx>()).toMatchObject({ due_date: '2026-12-24', occurred_on: '2026-12-29' });
  });

  it('adia a parcela do empréstimo só neste ciclo; valor continua do parcelamento', async () => {
    const { dec, jan, find, patch } = await setup();
    const before = await find(dec.id, 'Empréstimo');

    const res = await patch('Empréstimo', { due_date: '2027-01-18' });

    expect(res.statusCode).toBe(200);
    expect(res.json<Tx>()).toMatchObject({
      due_date: '2027-01-18',
      occurred_on: before.occurred_on,
      custom_dates: true,
    });
    expect(await find(jan.id, 'Empréstimo')).toMatchObject({ due_date: '2027-02-15' });

    const refused = await patch('Empréstimo', { due_date: '2027-01-19', amount_cents: 1 });
    expect(refused.statusCode).toBe(422);
    expect(refused.json<ErrorBody>().error.details).toEqual([
      { issue: 'managed_by_installment_plan', fields: ['amount_cents'] },
    ]);
  });

  it('parcela no cartão não tem vencimento próprio: 422', async () => {
    const { patch } = await setup();

    const res = await patch('Notebook', { due_date: '2027-01-18' });

    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error.details).toEqual([
      { issue: 'managed_by_installment_plan', fields: ['due_date'] },
    ]);
  });

  it('o checklist mostra a data ajustada e custom_dates', async () => {
    const { call, dec, patch } = await setup();
    await patch('Empréstimo', { due_date: '2027-01-18' });

    const list = (await call('GET', `/cycles/${dec.id}/checklist`)).json<{
      expenses: { label: string; due_date: string; custom_dates: boolean }[];
    }>();

    expect(list.expenses.map((e) => [e.label, e.due_date, e.custom_dates])).toEqual([
      ['Empréstimo', '2027-01-18', true],
    ]);
  });

  it('custom_dates: false volta ao dia do cadastro, nas datas atuais do ciclo', async () => {
    const { call, loan, patch } = await setup();
    await patch('Salário', { due_date: '2026-12-24' });
    await patch('Empréstimo', { due_date: '2027-01-18' });
    await call('PATCH', `/accounts/${loan.id}`, { due_day: 10 });

    expect((await patch('Salário', { custom_dates: false })).json<Tx>()).toMatchObject({
      due_date: '2026-12-28',
      occurred_on: '2026-12-28',
      custom_dates: false,
    });
    expect((await patch('Empréstimo', { custom_dates: false })).json<Tx>()).toMatchObject({
      due_date: '2027-01-10',
      custom_dates: false,
    });
  });

  it('mudar as datas do ciclo preserva o ajuste', async () => {
    const { call, dec, find, patch } = await setup();
    await patch('Salário', { due_date: '2026-12-29' });
    await patch('Empréstimo', { due_date: '2027-01-18' });

    await call('PATCH', `/cycles/${dec.id}`, { start_date: '2026-12-29' });

    expect(await find(dec.id, 'Salário')).toMatchObject({
      due_date: '2026-12-29',
      occurred_on: '2026-12-29',
      custom_dates: true,
    });
    expect(await find(dec.id, 'Empréstimo')).toMatchObject({ due_date: '2027-01-18' });
  });

  it('editar o recorrente nos pendentes muda o valor e preserva o ajuste', async () => {
    const { call, dec, jan, salary, find, patch } = await setup();
    await patch('Salário', { due_date: '2026-12-24' });

    await call('PATCH', `/recurring-templates/${salary.id}`, {
      amount_cents: 520000,
      day_of_month: 30,
      apply_to_pending: true,
    });

    expect(await find(dec.id, 'Salário')).toMatchObject({
      amount_cents: 520000,
      due_date: '2026-12-24',
      occurred_on: '2026-12-24',
      custom_dates: true,
    });
    expect(await find(jan.id, 'Salário')).toMatchObject({
      amount_cents: 520000,
      due_date: '2027-01-30',
    });
  });

  it('editar o parcelamento preserva o ajuste da parcela', async () => {
    const { call, dec, loanPlan, find, patch } = await setup();
    await patch('Empréstimo', { due_date: '2027-01-18' });

    const res = await call('PATCH', `/installment-plans/${loanPlan.id}`, {
      installment_amount_cents: 31000,
    });

    expect(res.statusCode).toBe(200);
    expect(await find(dec.id, 'Empréstimo')).toMatchObject({
      amount_cents: 31000,
      due_date: '2027-01-18',
      custom_dates: true,
    });
  });

  it('lançamento que o usuário criou não ganha a marca', async () => {
    const { call, dec } = await setup();
    const { id } = (
      await call('POST', '/transactions', {
        type: 'expense',
        description: 'IPTU',
        amount_cents: 10000,
        cycle_id: dec.id,
        occurred_on: '2026-12-29',
        due_date: '2027-01-10',
      })
    ).json<Tx>();

    const moved = await call('PATCH', `/transactions/${id}`, { due_date: '2027-01-12' });
    expect(moved.json<Tx>()).toMatchObject({ due_date: '2027-01-12', custom_dates: false });
    const reset = await call('PATCH', `/transactions/${id}`, { custom_dates: false });
    expect(reset.json<Tx>()).toMatchObject({ due_date: '2027-01-12', custom_dates: false });
  });

  it('validação: custom_dates true ou junto com due_date', async () => {
    const { patch } = await setup();

    for (const body of [{ custom_dates: true }, { custom_dates: false, due_date: '2027-01-06' }]) {
      const res = await patch('Salário', body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json<ErrorBody>().error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('ciclo fechado: 409 CYCLE_CLOSED', async () => {
    const { dec, patch } = await setup();
    await asOwnerUnguarded(`UPDATE cycles SET status = 'closed', closed_at = now() WHERE id = $1`, [
      dec.id,
    ]);

    const res = await patch('Empréstimo', { due_date: '2027-01-18' });

    expect(res.statusCode).toBe(409);
    expect(res.json<ErrorBody>().error.code).toBe('CYCLE_CLOSED');
  });
});
