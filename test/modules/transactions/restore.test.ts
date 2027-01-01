import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { applyRecurring } from '../../../src/modules/recurring/apply.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asAppUser, asOwner, asOwnerUnguarded, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeAccount,
  makeCycle,
  makeInstallmentPlan,
  makePerson,
  makeRecurringTemplate,
  makeRegisteredUser,
  makeSplitRule,
  makeUser,
} from '../../helpers/factories.js';

interface Tx {
  id: string;
  amount_cents: number;
  settled_at: string | null;
  is_settled: boolean;
  split_rule_id: string | null;
  recurring_template_id: string | null;
  shares: { person_id: string; amount_cents: number }[];
  my_amount_cents: number;
  updated_at: string;
  [k: string]: unknown;
}

describe('POST {ws}/transactions/{id}/restore (BE-077)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /** nov-26 fechado, dez-26 aberto, cartão Inter, conta Itaú, Parceira e a regra Casal (60/40). */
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
    const itau = await makeAccount(ws, { name: 'Itaú' });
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
    return { ana, ws, nov, dec, inter, itau, parceira, casal };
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
    return res.json<Tx>();
  };

  const del = async (s: Setup, id: string) => {
    const res = await app.inject({
      method: 'DELETE',
      url: `/v1/workspaces/${s.ws.id}/transactions/${id}`,
      headers: await login(s.ana),
    });
    expect(res.statusCode).toBe(204);
  };

  const restore = async (user: { id: string }, workspaceId: string, id: string) =>
    app.inject({
      method: 'POST',
      url: `/v1/workspaces/${workspaceId}/transactions/${id}/restore`,
      headers: await login(user),
    });

  const get = async (s: Setup, url: string) =>
    app.inject({
      method: 'GET',
      url: `/v1/workspaces/${s.ws.id}${url}`,
      headers: await login(s.ana),
    });

  const interAmount = async (s: Setup) =>
    (await get(s, `/cycles/${s.dec.id}/statements`))
      .json<{ items: { account_id: string; amount_cents: number }[] }>()
      .items.find((st) => st.account_id === s.inter.id)?.amount_cents;

  const parceiraBalance = async (s: Setup) =>
    (
      await asOwner<{ balance_cents: number }>(
        `SELECT balance_cents::int FROM person_cycle_balances
          WHERE person_id = $1 AND cycle_id = $2`,
        [s.parceira.id, s.dec.id],
      )
    ).rows[0]?.balance_cents ?? 0;

  it('compra no cartão com regra: volta com split_rule_id, as mesmas partes, fatura e saldo', async () => {
    const s = await setup();
    const t = await create(s, { amount_cents: 24000, split_rule_id: s.casal.id });
    expect(await interAmount(s)).toBe(24000);
    expect(await parceiraBalance(s)).toBe(9600);
    await del(s, t.id);
    expect(await interAmount(s)).toBe(0);
    expect(await parceiraBalance(s)).toBe(0);

    const res = await restore(s.ana, s.ws.id, t.id);

    expect(res.statusCode).toBe(200);
    expect(res.json<Tx>()).toMatchObject({
      id: t.id,
      split_rule_id: s.casal.id,
      shares: [{ person_id: s.parceira.id, amount_cents: 9600 }],
      my_amount_cents: 14400,
    });
    expect(await interAmount(s)).toBe(24000);
    expect(await parceiraBalance(s)).toBe(9600);
    expect((await get(s, `/transactions/${t.id}`)).statusCode).toBe(200);
  });

  it('volta mesmo com a regra e a conta arquivadas depois da exclusão', async () => {
    const s = await setup();
    const t = await create(s, { amount_cents: 24000, split_rule_id: s.casal.id });
    await del(s, t.id);
    await asOwner('UPDATE split_rules SET archived_at = now() WHERE id = $1', [s.casal.id]);
    await asOwner('UPDATE accounts SET archived_at = now() WHERE id = $1', [s.inter.id]);

    const res = await restore(s.ana, s.ws.id, t.id);

    expect(res.statusCode).toBe(200);
    expect(res.json<Tx>()).toMatchObject({ split_rule_id: s.casal.id, my_amount_cents: 14400 });
  });

  it('lançamento pago volta pago, com o mesmo settled_at; o checklist volta', async () => {
    const s = await setup();
    const t = await create(s, {
      description: 'Condomínio',
      amount_cents: 65000,
      account_id: s.itau.id,
      due_date: '2026-12-10',
      settled: true,
    });
    await del(s, t.id);

    const res = await restore(s.ana, s.ws.id, t.id);

    expect(res.json<Tx>()).toMatchObject({ is_settled: true, settled_at: t.settled_at });
    const checklist = (await get(s, `/cycles/${s.dec.id}/checklist`)).json<{
      expenses: { item_id: string; is_settled: boolean }[];
    }>();
    expect(checklist.expenses.find((i) => i.item_id === t.id)).toMatchObject({ is_settled: true });
  });

  it('lançamento de recorrente volta com recurring_template_id; o recorrente não gera outro', async () => {
    const s = await setup();
    const template = await makeRecurringTemplate(s.ws, {
      starts_on_month: '2026-12-01',
      account_id: s.itau.id,
    });
    const applyDec = () =>
      asAppUser(s.ana.id, async (client) => {
        const n = await applyRecurring(client, { wsId: s.ws.id, cycleId: s.dec.id });
        await client.query('COMMIT');
        return n;
      });
    expect(await applyDec()).toBe(1);
    const { rows } = await asOwner<{ id: string }>(
      'SELECT id FROM transactions WHERE recurring_template_id = $1',
      [template.id],
    );
    const id = rows[0]!.id;
    await del(s, id);

    const res = await restore(s.ana, s.ws.id, id);

    expect(res.statusCode).toBe(200);
    expect(res.json<Tx>().recurring_template_id).toBe(template.id);
    expect(await applyDec()).toBe(0);
    const count = await asOwner<{ n: number }>(
      'SELECT count(*)::int AS n FROM transactions WHERE recurring_template_id = $1',
      [template.id],
    );
    expect(count.rows[0]!.n).toBe(1);
  });

  it('ciclo fechado → 409 CYCLE_CLOSED', async () => {
    const s = await setup();
    const { rows } = await asOwnerUnguarded<{ id: string }>(
      `INSERT INTO transactions (workspace_id, cycle_id, type, description, amount_cents,
                                 occurred_on, deleted_at)
       VALUES ($1, $2, 'expense', 'Antigo', 1000, '2026-11-10', now()) RETURNING id`,
      [s.ws.id, s.nov.id],
    );

    const res = await restore(s.ana, s.ws.id, rows[0]!.id);

    expect(res.statusCode).toBe(409);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('CYCLE_CLOSED');
  });

  it('excluído há 2 dias → 422 restore_expired; há 23 horas ainda volta', async () => {
    const s = await setup();
    const old = await create(s, { amount_cents: 1000 });
    const recent = await create(s, { amount_cents: 2000 });
    await asOwner(`UPDATE transactions SET deleted_at = now() - interval '2 days' WHERE id = $1`, [
      old.id,
    ]);
    await asOwner(
      `UPDATE transactions SET deleted_at = now() - interval '23 hours' WHERE id = $1`,
      [recent.id],
    );

    const expired = await restore(s.ana, s.ws.id, old.id);
    const ok = await restore(s.ana, s.ws.id, recent.id);

    expect(expired.statusCode).toBe(422);
    expect(expired.json<{ error: unknown }>().error).toMatchObject({
      code: 'BUSINESS_RULE',
      details: [{ issue: 'restore_expired' }],
    });
    expect(ok.statusCode).toBe(200);
  });

  it('parcela excluída pelo parcelamento → 422 managed_by_installment_plan', async () => {
    const s = await setup();
    const plan = await makeInstallmentPlan(s.ws, {
      account_id: s.inter.id,
      first_reference_month: '2026-07-01',
    });
    const { rows } = await asOwnerUnguarded<{ id: string }>(
      `INSERT INTO transactions (workspace_id, cycle_id, type, account_id, description,
                                 amount_cents, occurred_on, installment_plan_id,
                                 installment_number, deleted_at)
       VALUES ($1, $2, 'expense', $3, 'Notebook', 28063, '2026-12-05', $4, 6, now())
       RETURNING id`,
      [s.ws.id, s.dec.id, s.inter.id, plan.id],
    );

    const res = await restore(s.ana, s.ws.id, rows[0]!.id);

    expect(res.statusCode).toBe(422);
    expect(res.json<{ error: { details: unknown[] } }>().error.details).toEqual([
      { issue: 'managed_by_installment_plan' },
    ]);
  });

  it('restaurar duas vezes, ou um não excluído → 200 sem mudança', async () => {
    const s = await setup();
    const t = await create(s, { amount_cents: 1000 });
    await del(s, t.id);

    const first = await restore(s.ana, s.ws.id, t.id);
    const second = await restore(s.ana, s.ws.id, t.id);

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.json<Tx>().updated_at).toBe(first.json<Tx>().updated_at);
    expect(await interAmount(s)).toBe(1000);
  });

  it('inexistente ou de outro workspace → 404', async () => {
    const s = await setup();
    const t = await create(s, { amount_cents: 1000 });
    await del(s, t.id);
    const bia = await makeRegisteredUser();

    expect((await restore(s.ana, s.ws.id, randomUUID())).statusCode).toBe(404);
    expect((await restore(bia, bia.workspaceId, t.id)).statusCode).toBe(404);
  });

  it('viewer → 403; editor → 200', async () => {
    const s = await setup();
    const t = await create(s, { amount_cents: 1000 });
    await del(s, t.id);
    const viewer = await makeUser();
    const editor = await makeUser();
    await addMember(s.ws, viewer, 'viewer');
    await addMember(s.ws, editor, 'editor');

    expect((await restore(viewer, s.ws.id, t.id)).statusCode).toBe(403);
    expect((await restore(editor, s.ws.id, t.id)).statusCode).toBe(200);
  });
});
