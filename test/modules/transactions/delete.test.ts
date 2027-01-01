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
  makeSplitRule,
  makeUser,
} from '../../helpers/factories.js';

describe('DELETE {ws}/transactions/{id} (BE-074)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /** nov-26 fechado, dez-26 aberto, cartão Inter, Parceira e a regra Casal (eu 60, ela 40). */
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
    const inter = await makeAccount(ws, { name: 'Inter', kind: 'credit_card', closing_day: 3 });
    const parceira = await makePerson(ws, { name: 'Parceira' });
    const me = (
      await asOwner<{ id: string }>('SELECT id FROM people WHERE workspace_id = $1 AND is_self', [
        ws.id,
      ])
    ).rows[0]!;
    const casal = await makeSplitRule(ws, {
      name: 'Casal',
      method: 'percent',
      participants: [
        { person_id: me.id, percent: 60 },
        { person_id: parceira.id, percent: 40 },
      ],
    });
    return { ana, ws, nov, dec, inter, parceira, casal };
  };

  type Setup = Awaited<ReturnType<typeof setup>>;

  const create = async (s: Setup, payload: Record<string, unknown>) => {
    const res = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${s.ws.id}/transactions`,
      headers: await login(s.ana),
      payload: {
        type: 'expense',
        description: 'Compra',
        occurred_on: '2026-12-10',
        account_id: s.inter.id,
        ...payload,
      },
    });
    expect(res.statusCode).toBe(201);
    return res.json<{ id: string }>().id;
  };

  const del = async (user: { id: string }, workspaceId: string, id: string) =>
    app.inject({
      method: 'DELETE',
      url: `/v1/workspaces/${workspaceId}/transactions/${id}`,
      headers: await login(user),
    });

  const interStatement = async (s: Setup) =>
    (
      await app.inject({
        method: 'GET',
        url: `/v1/workspaces/${s.ws.id}/cycles/${s.dec.id}/statements`,
        headers: await login(s.ana),
      })
    )
      .json<{ items: { account_id: string; amount_cents: number; transactions_count: number }[] }>()
      .items.find((st) => st.account_id === s.inter.id);

  const parceiraBalance = async (s: Setup) =>
    (
      await asOwner<{ balance_cents: number }>(
        `SELECT balance_cents::int FROM person_cycle_balances
          WHERE person_id = $1 AND cycle_id = $2`,
        [s.parceira.id, s.dec.id],
      )
    ).rows[0]?.balance_cents;

  it('excluir uma compra no cartão: 204 e a fatura cai pelo valor', async () => {
    const s = await setup();
    await create(s, { amount_cents: 10000 });
    const id = await create(s, { amount_cents: 2500 });
    expect(await interStatement(s)).toMatchObject({ amount_cents: 12500, transactions_count: 2 });

    const res = await del(s.ana, s.ws.id, id);

    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect(await interStatement(s)).toMatchObject({ amount_cents: 10000, transactions_count: 1 });
  });

  it('excluir um gasto dividido: o saldo da parceira cai pela parte dela; as partes ficam', async () => {
    const s = await setup();
    await create(s, { amount_cents: 10000, split_rule_id: s.casal.id });
    const id = await create(s, { amount_cents: 24000, split_rule_id: s.casal.id });
    expect(await parceiraBalance(s)).toBe(13600);

    await del(s.ana, s.ws.id, id);

    expect(await parceiraBalance(s)).toBe(4000);
    const { rows } = await asOwner(
      'SELECT amount_cents::int FROM transaction_shares WHERE transaction_id = $1',
      [id],
    );
    expect(rows).toEqual([{ amount_cents: 9600 }]);
  });

  it('some da lista, do detalhe e do resumo; o registro fica com deleted_at', async () => {
    const s = await setup();
    const id = await create(s, { amount_cents: 5000 });
    const headers = await login(s.ana);

    await del(s.ana, s.ws.id, id);

    const list = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${s.ws.id}/transactions?cycle_id=${s.dec.id}`,
      headers,
    });
    expect(list.json<{ items: unknown[] }>().items).toEqual([]);
    const detail = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${s.ws.id}/transactions/${id}`,
      headers,
    });
    expect(detail.statusCode).toBe(404);
    const summary = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${s.ws.id}/cycles/${s.dec.id}/summary`,
      headers,
    });
    expect(summary.json()).toMatchObject({ total_expense_cents: 0 });
    const { rows } = await asOwner<{ deleted: boolean }>(
      'SELECT deleted_at IS NOT NULL AS deleted FROM transactions WHERE id = $1',
      [id],
    );
    expect(rows).toEqual([{ deleted: true }]);
  });

  it('excluir parcela → 422 managed_by_installment_plan', async () => {
    const s = await setup();
    const plan = await makeInstallmentPlan(s.ws, {
      account_id: s.inter.id,
      first_reference_month: '2026-07-01',
    });
    const { rows } = await asOwnerUnguarded<{ id: string }>(
      `INSERT INTO transactions (workspace_id, cycle_id, type, account_id, description,
                                 amount_cents, occurred_on, installment_plan_id, installment_number)
       VALUES ($1, $2, 'expense', $3, 'Notebook', 28063, '2026-12-05', $4, 6) RETURNING id`,
      [s.ws.id, s.dec.id, s.inter.id, plan.id],
    );

    const res = await del(s.ana, s.ws.id, rows[0]!.id);

    expect(res.statusCode).toBe(422);
    expect(res.json<{ error: unknown }>().error).toMatchObject({
      code: 'BUSINESS_RULE',
      details: [{ issue: 'managed_by_installment_plan' }],
    });
  });

  it('excluir em ciclo fechado → 409 CYCLE_CLOSED', async () => {
    const s = await setup();
    const { rows } = await asOwnerUnguarded<{ id: string }>(
      `INSERT INTO transactions (workspace_id, cycle_id, type, description, amount_cents,
                                 occurred_on)
       VALUES ($1, $2, 'expense', 'Antigo', 1000, '2026-11-10') RETURNING id`,
      [s.ws.id, s.nov.id],
    );

    const res = await del(s.ana, s.ws.id, rows[0]!.id);

    expect(res.statusCode).toBe(409);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('CYCLE_CLOSED');
  });

  it('excluir de novo, inexistente ou de outro workspace → 404', async () => {
    const s = await setup();
    const id = await create(s, { amount_cents: 1000 });
    const bia = await makeRegisteredUser();

    expect((await del(s.ana, s.ws.id, id)).statusCode).toBe(204);
    expect((await del(s.ana, s.ws.id, id)).statusCode).toBe(404);
    expect((await del(s.ana, s.ws.id, randomUUID())).statusCode).toBe(404);
    const other = await create(s, { amount_cents: 1000 });
    expect((await del(bia, bia.workspaceId, other)).statusCode).toBe(404);
  });

  it('viewer → 403; editor → 204', async () => {
    const s = await setup();
    const id = await create(s, { amount_cents: 1000 });
    const viewer = await makeUser();
    const editor = await makeUser();
    await addMember(s.ws, viewer, 'viewer');
    await addMember(s.ws, editor, 'editor');

    expect((await del(viewer, s.ws.id, id)).statusCode).toBe(403);
    expect((await del(editor, s.ws.id, id)).statusCode).toBe(204);
  });
});
