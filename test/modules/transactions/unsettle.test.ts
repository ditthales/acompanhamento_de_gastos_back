import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, asOwnerUnguarded, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeAccount,
  makeCycle,
  makeRegisteredUser,
  makeUser,
} from '../../helpers/factories.js';

interface Tx {
  id: string;
  settled_at: string | null;
  is_settled: boolean;
  updated_at: string;
  [k: string]: unknown;
}

interface ChecklistItem {
  item_kind: string;
  item_id: string;
  is_settled: boolean;
}

describe('DELETE {ws}/transactions/{id}/settle (BE-076)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /** nov-26 fechado, dez-26 aberto, cartão Inter e conta Itaú. */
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
    return { ana, ws, nov, dec, inter, itau };
  };

  type Setup = Awaited<ReturnType<typeof setup>>;

  const create = async (s: Setup, payload: Record<string, unknown>) => {
    const res = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${s.ws.id}/transactions`,
      headers: await login(s.ana),
      payload: { type: 'expense', description: 'Compra', occurred_on: '2026-12-10', ...payload },
    });
    expect(res.statusCode).toBe(201);
    return res.json<Tx>();
  };

  const call = async (
    method: 'POST' | 'DELETE',
    user: { id: string },
    workspaceId: string,
    id: string,
  ) =>
    app.inject({
      method,
      url: `/v1/workspaces/${workspaceId}/transactions/${id}/settle`,
      headers: await login(user),
    });

  const unsettle = (user: { id: string }, workspaceId: string, id: string) =>
    call('DELETE', user, workspaceId, id);

  const checklistItem = async (s: Setup, id: string) =>
    (
      await app.inject({
        method: 'GET',
        url: `/v1/workspaces/${s.ws.id}/cycles/${s.dec.id}/checklist`,
        headers: await login(s.ana),
      })
    )
      .json<{ expenses: ChecklistItem[]; incomes: ChecklistItem[] }>()
      .expenses.find((i) => i.item_kind === 'transaction' && i.item_id === id);

  const pendingExpense = async (s: Setup) =>
    (
      await app.inject({
        method: 'GET',
        url: `/v1/workspaces/${s.ws.id}/cycles/${s.dec.id}/summary`,
        headers: await login(s.ana),
      })
    ).json<{ pending_expense_cents: number }>().pending_expense_cents;

  it('marcar e desmarcar: o item volta a pendente no checklist e no resumo', async () => {
    const s = await setup();
    const t = await create(s, {
      description: 'Condomínio',
      amount_cents: 65000,
      due_date: '2026-12-10',
      account_id: s.itau.id,
    });
    expect((await call('POST', s.ana, s.ws.id, t.id)).statusCode).toBe(200);
    expect(await checklistItem(s, t.id)).toMatchObject({ is_settled: true });
    expect(await pendingExpense(s)).toBe(0);

    const res = await unsettle(s.ana, s.ws.id, t.id);

    expect(res.statusCode).toBe(200);
    expect(res.json<Tx>()).toMatchObject({ id: t.id, settled_at: null, is_settled: false });
    expect(await checklistItem(s, t.id)).toMatchObject({ is_settled: false });
    expect(await pendingExpense(s)).toBe(65000);
  });

  it('débito que nasceu pago também pode ser desmarcado', async () => {
    const s = await setup();
    const t = await create(s, { amount_cents: 1500, account_id: s.itau.id });
    expect(t.is_settled).toBe(true);

    const res = await unsettle(s.ana, s.ws.id, t.id);

    expect(res.json<Tx>().is_settled).toBe(false);
  });

  it('já pendente → 200 sem mudança', async () => {
    const s = await setup();
    const t = await create(s, { amount_cents: 1000, account_id: s.itau.id, settled: false });

    const res = await unsettle(s.ana, s.ws.id, t.id);

    expect(res.statusCode).toBe(200);
    expect(res.json<Tx>()).toMatchObject({ is_settled: false, updated_at: t.updated_at });
  });

  it('lançamento de cartão → 422 settle_statement_instead com o statement_id', async () => {
    const s = await setup();
    const t = await create(s, { amount_cents: 1000, account_id: s.inter.id });
    const { rows } = await asOwner<{ id: string }>(
      'SELECT id FROM account_statements WHERE account_id = $1 AND cycle_id = $2',
      [s.inter.id, s.dec.id],
    );

    const res = await unsettle(s.ana, s.ws.id, t.id);

    expect(res.statusCode).toBe(422);
    expect(res.json<{ error: unknown }>().error).toMatchObject({
      code: 'BUSINESS_RULE',
      details: [{ issue: 'settle_statement_instead', statement_id: rows[0]!.id }],
    });
  });

  it('ciclo fechado → 409 CYCLE_CLOSED', async () => {
    const s = await setup();
    const { rows } = await asOwnerUnguarded<{ id: string }>(
      `INSERT INTO transactions (workspace_id, cycle_id, type, account_id, description,
                                 amount_cents, occurred_on, settled_at)
       VALUES ($1, $2, 'expense', $3, 'Luz', 20000, '2026-11-10', now()) RETURNING id`,
      [s.ws.id, s.nov.id, s.itau.id],
    );

    const res = await unsettle(s.ana, s.ws.id, rows[0]!.id);

    expect(res.statusCode).toBe(409);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('CYCLE_CLOSED');
  });

  it('excluído, inexistente ou de outro workspace → 404', async () => {
    const s = await setup();
    const t = await create(s, { amount_cents: 1000, account_id: s.itau.id });
    const bia = await makeRegisteredUser();

    expect((await unsettle(bia, bia.workspaceId, t.id)).statusCode).toBe(404);
    expect((await unsettle(s.ana, s.ws.id, randomUUID())).statusCode).toBe(404);
    await asOwner('UPDATE transactions SET deleted_at = now() WHERE id = $1', [t.id]);
    expect((await unsettle(s.ana, s.ws.id, t.id)).statusCode).toBe(404);
  });

  it('viewer → 403; editor → 200', async () => {
    const s = await setup();
    const t = await create(s, { amount_cents: 1000, account_id: s.itau.id });
    const viewer = await makeUser();
    const editor = await makeUser();
    await addMember(s.ws, viewer, 'viewer');
    await addMember(s.ws, editor, 'editor');

    expect((await unsettle(viewer, s.ws.id, t.id)).statusCode).toBe(403);
    expect((await unsettle(editor, s.ws.id, t.id)).statusCode).toBe(200);
  });
});
