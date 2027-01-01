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
  makePerson,
  makeRegisteredUser,
  makeUser,
} from '../../helpers/factories.js';

interface Checklist {
  expenses: { item_kind: string; item_id: string; installment_plan_id?: string | null }[];
  incomes: { item_kind: string; item_id: string }[];
}

describe('DELETE {ws}/installment-plans/{id} (BE-178)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /** nov-26 fechado, dez-26 aberto e jan-27 planejado; conta corrente, cartão e a Mãe. */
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
    const checking = await makeAccount(ws, { name: 'Corrente', kind: 'checking' });
    const mae = await makePerson(ws, { name: 'Mãe' });
    return { ana, ws, nov, dec, jan, checking, mae };
  };
  type S = Awaited<ReturnType<typeof setup>>;

  const call = async (
    s: S,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    payload?: object,
  ) =>
    app.inject({
      method,
      url: `/v1/workspaces/${s.ws.id}${path}`,
      headers: await login(s.ana),
      ...(payload ? { payload } : {}),
    });

  /** 12x de 280,63 na conta corrente: a 1ª em dez, a 2ª em jan. */
  const create = async (s: S, body: object = {}) => {
    const res = await call(s, 'POST', '/installment-plans', {
      description: 'Notebook',
      account_id: s.checking.id,
      installments_count: 12,
      installment_amount_cents: 28063,
      first_reference_month: '2026-12-01',
      ...body,
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json<{ plan: { id: string } }>().plan.id;
  };

  const remove = (s: S, id: string) => call(s, 'DELETE', `/installment-plans/${id}`);

  const alive = async (planId: string) =>
    (
      await asOwner<{ id: string; n: number }>(
        `SELECT id, installment_number::int AS n FROM transactions
          WHERE installment_plan_id = $1 AND deleted_at IS NULL ORDER BY installment_number`,
        [planId],
      )
    ).rows;

  const checklist = async (s: S) =>
    (await call(s, 'GET', `/cycles/${s.dec.id}/checklist`)).json<Checklist>();

  const planIds = async (s: S, query = '') =>
    (await call(s, 'GET', `/installment-plans?state=all${query}`))
      .json<{ items: { id: string }[] }>()
      .items.map((p) => p.id);

  it('some de tudo: lista, detalhe, projeção, credores, lançamentos e checklist, até a já paga', async () => {
    const s = await setup();
    const keep = await create(s, { description: 'Geladeira', installment_amount_cents: 10000 });
    const id = await create(s);
    const first = (await alive(id))[0]!;
    expect((await call(s, 'POST', `/transactions/${first.id}/settle`)).statusCode).toBe(200);
    expect((await checklist(s)).expenses).toContainEqual(
      expect.objectContaining({ item_id: first.id, installment_plan_id: id }),
    );

    const res = await remove(s, id);

    expect(res.statusCode, res.body).toBe(204);
    expect(res.body).toBe('');
    expect(await alive(id)).toEqual([]);
    expect(await planIds(s)).toEqual([keep]);
    expect((await checklist(s)).expenses.map((i) => i.installment_plan_id)).toEqual([keep]);
    const projection = await call(s, 'GET', '/installments/projection?months=2');
    expect(
      projection.json<{ items: { total_cents: number }[] }>().items.map((m) => m.total_cents),
    ).toEqual([10000, 10000]);
    const creditors = await call(s, 'GET', '/installments/by-account');
    expect(creditors.json()).toMatchObject({ items: [{ plans_count: 1, monthly_cents: 10000 }] });
    const transactions = await call(s, 'GET', `/transactions?cycle_id=${s.dec.id}`);
    expect(
      transactions
        .json<{ items: { installment_plan_id: string }[] }>()
        .items.map((t) => t.installment_plan_id),
    ).toEqual([keep]);
  });

  it('depois de excluído, detalhe, edição, cancelamento e nova exclusão dão 404', async () => {
    const s = await setup();
    const id = await create(s);
    await remove(s, id);

    const path = `/installment-plans/${id}`;
    expect((await call(s, 'GET', path)).statusCode).toBe(404);
    expect((await call(s, 'PATCH', path, { description: 'X' })).statusCode).toBe(404);
    expect((await call(s, 'POST', `${path}/cancel`)).statusCode).toBe(404);
    expect((await remove(s, id)).statusCode).toBe(404);
  });

  it('no cartão, a parcela sai da fatura', async () => {
    const s = await setup();
    const card = await call(s, 'POST', '/accounts', {
      name: 'Inter',
      kind: 'credit_card',
      closing_day: 3,
      due_day: 10,
    });
    expect(card.statusCode, card.body).toBe(201);
    const id = await create(s, { account_id: card.json<{ id: string }>().id });
    const invoice = async () =>
      (await checklist(s)).expenses.find((i) => i.item_kind === 'statement');
    expect(await invoice()).toMatchObject({ amount_cents: 28063 });

    expect((await remove(s, id)).statusCode).toBe(204);

    expect(await invoice()).toMatchObject({ amount_cents: 0 });
  });

  it('ciclo criado depois não recebe parcela', async () => {
    const s = await setup();
    const id = await create(s);
    await remove(s, id);

    const created = await call(s, 'POST', '/cycles', {
      reference_month: '2027-02-01',
      start_date: '2027-02-05',
    });

    expect(created.statusCode, created.body).toBe(201);
    expect(await alive(id)).toEqual([]);
  });

  it('com uma pessoa, o que pago e o que recebo saem da conta dela', async () => {
    const s = await setup();
    const person = { account_id: undefined, counterparty_person_id: s.mae.id };
    const pay = await create(s, person);
    const receive = await create(s, { ...person, type: 'income', installment_amount_cents: 5000 });
    const ofMae = async () => {
      const { expenses, incomes } = await checklist(s);
      return [...expenses, ...incomes].filter((i) => i.item_id === s.mae.id);
    };
    expect((await ofMae()).length).toBeGreaterThan(0);

    expect((await remove(s, pay)).statusCode).toBe(204);
    expect((await remove(s, receive)).statusCode).toBe(204);

    expect(await ofMae()).toEqual([]);
    expect(await planIds(s, '&type=income')).toEqual([]);
  });

  it('plano cancelado também se exclui, com a parcela que tinha ficado', async () => {
    const s = await setup();
    const id = await create(s);
    await call(s, 'POST', `/installment-plans/${id}/cancel`);
    expect((await alive(id)).map((t) => t.n)).toEqual([1]);

    expect((await remove(s, id)).statusCode).toBe(204);

    expect(await alive(id)).toEqual([]);
    expect(await planIds(s)).toEqual([]);
  });

  it('parcela em ciclo fechado: 422 com os ciclos e nada muda; reaberto, exclui', async () => {
    const s = await setup();
    const id = await create(s, { first_reference_month: '2026-11-01' });
    await asOwnerUnguarded(
      `INSERT INTO transactions (workspace_id, cycle_id, type, account_id, description,
                                 amount_cents, occurred_on, installment_plan_id, installment_number)
       VALUES ($1, $2, 'expense', $3, 'Notebook', 28063, '2026-11-05', $4, 1)`,
      [s.ws.id, s.nov.id, s.checking.id, id],
    );

    const res = await remove(s, id);

    expect(res.statusCode).toBe(422);
    expect(res.json<{ error: { code: string; details: object[] } }>().error).toMatchObject({
      code: 'BUSINESS_RULE',
      details: [
        {
          issue: 'installments_in_closed_cycles',
          cycles: [{ id: s.nov.id, label: expect.any(String) as string }],
        },
      ],
    });
    expect((await alive(id)).map((t) => t.n)).toEqual([1, 2, 3]);
    expect(await planIds(s)).toEqual([id]);

    expect((await call(s, 'POST', `/cycles/${s.nov.id}/reopen`)).statusCode).toBe(200);
    expect((await remove(s, id)).statusCode).toBe(204);
    expect(await alive(id)).toEqual([]);
  });

  it('id que não existe ou de outro espaço → 404; viewer → 403', async () => {
    const s = await setup();
    const id = await create(s);
    const other = await makeRegisteredUser();
    const card = await makeAccount({ id: other.workspaceId }, { name: 'Alheio' });
    const foreign = await makeInstallmentPlan(
      { id: other.workspaceId },
      { account_id: card.id, first_reference_month: '2026-12-01' },
    );
    const viewer = await makeUser();
    await addMember(s.ws, viewer, 'viewer');

    expect((await remove(s, randomUUID())).statusCode).toBe(404);
    expect((await remove(s, foreign.id)).statusCode).toBe(404);
    const refused = await app.inject({
      method: 'DELETE',
      url: `/v1/workspaces/${s.ws.id}/installment-plans/${id}`,
      headers: await login(viewer),
    });
    expect(refused.statusCode).toBe(403);
    expect(await alive(id)).toHaveLength(2);
  });
});
