import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb, asOwnerUnguarded } from '../../helpers/db.js';
import {
  addMember,
  makeAccount,
  makeCycle,
  makeRegisteredUser,
  makeUser,
} from '../../helpers/factories.js';

interface Statement {
  id: string;
  amount_cents: number;
  transactions_count: number;
  settled_at: string | null;
  settled_amount_cents: number | null;
  pending_cents: number;
  status: string;
}

describe('POST {ws}/statements/{id}/settle (BE-062)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const settle = async (user: { id: string }, workspaceId: string, id: string, body?: unknown) =>
    app.inject({
      method: 'POST',
      url: `/v1/workspaces/${workspaceId}/statements/${id}/settle`,
      headers: await login(user),
      ...(body === undefined ? {} : { payload: body as object }),
    });

  const pendingExpense = async (user: { id: string }, workspaceId: string, cycleId: string) =>
    (
      await app.inject({
        method: 'GET',
        url: `/v1/workspaces/${workspaceId}/cycles/${cycleId}/summary`,
        headers: await login(user),
      })
    ).json<{ pending_expense_cents: number }>().pending_expense_cents;

  const stored = async (id: string) =>
    (
      await asOwner<{ settled_at: Date | null; settled_amount_cents: number | null }>(
        `SELECT settled_at, settled_amount_cents::int8 AS settled_amount_cents
           FROM account_statements WHERE id = $1`,
        [id],
      )
    ).rows[0]!;

  /** Fatura Inter do ciclo (dez-26 aberto, ou nov-26 fechado) com 2 compras: 4.123,50. */
  const setup = async (status: 'open' | 'closed' = 'open') => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const cycle = await makeCycle(ws, { start_date: '2026-12-05', end_date: '2027-01-04', status });
    const inter = await makeAccount(ws, { name: 'Inter', kind: 'credit_card', closing_day: 3 });
    const { rows } = await asOwnerUnguarded<{ id: string }>(
      `INSERT INTO account_statements (workspace_id, account_id, cycle_id, closing_date, due_date)
       VALUES ($1, $2, $3, '2027-01-03', '2027-01-10') RETURNING id`,
      [ws.id, inter.id, cycle.id],
    );
    await asOwnerUnguarded(
      `INSERT INTO transactions (workspace_id, cycle_id, type, account_id, description,
                                 amount_cents, occurred_on)
       VALUES ($1, $2, 'expense', $3, 'Mercado', 300000, '2026-12-10'),
              ($1, $2, 'expense', $3, 'Farmácia', 112350, '2026-12-12')`,
      [ws.id, cycle.id, inter.id],
    );
    return { ana, ws, cycle, statementId: rows[0]!.id };
  };

  it('sem corpo: paga agora com o valor atual; o resumo deixa de contar a fatura', async () => {
    const { ana, cycle, statementId } = await setup();
    expect(await pendingExpense(ana, ana.workspaceId, cycle.id)).toBe(412350);
    const before = Date.now();

    const res = await settle(ana, ana.workspaceId, statementId);

    expect(res.statusCode).toBe(200);
    const body = res.json<Statement>();
    expect(body).toMatchObject({
      id: statementId,
      amount_cents: 412350,
      transactions_count: 2,
      settled_amount_cents: 412350,
    });
    expect(new Date(body.settled_at!).getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(await pendingExpense(ana, ana.workspaceId, cycle.id)).toBe(0);
  });

  it('com valor e data: grava o informado (pagamento parcial)', async () => {
    const { ana, statementId } = await setup();

    const res = await settle(ana, ana.workspaceId, statementId, {
      settled_amount_cents: 400000,
      settled_at: '2027-01-10T09:00:00-03:00',
    });

    expect(res.statusCode).toBe(200);
    expect(res.json<Statement>()).toMatchObject({
      amount_cents: 412350,
      settled_amount_cents: 400000,
      settled_at: '2027-01-10T12:00:00.000Z',
      pending_cents: 12350,
      status: 'partial',
    });
  });

  it('fatura quitada: pagar de novo dá 200 com o estado atual, nada muda', async () => {
    const { ana, statementId } = await setup();
    await settle(ana, ana.workspaceId, statementId);
    const first = await stored(statementId);

    const res = await settle(ana, ana.workspaceId, statementId, { settled_amount_cents: 1 });

    expect(res.statusCode).toBe(200);
    expect(res.json<Statement>().settled_amount_cents).toBe(412350);
    expect(await stored(statementId)).toEqual(first);
  });

  it('fatura de ciclo fechado: 409 CYCLE_CLOSED e nada muda', async () => {
    const { ana, statementId } = await setup('closed');

    const res = await settle(ana, ana.workspaceId, statementId);

    expect(res.statusCode).toBe(409);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('CYCLE_CLOSED');
    expect(await stored(statementId)).toEqual({ settled_at: null, settled_amount_cents: null });
  });

  it('corpo inválido: 400', async () => {
    const { ana, statementId } = await setup();

    for (const body of [{ settled_amount_cents: 1.5 }, { settled_at: '2027-01-10' }, { foo: 1 }]) {
      expect((await settle(ana, ana.workspaceId, statementId, body)).statusCode).toBe(400);
    }
    expect((await stored(statementId)).settled_at).toBeNull();
  });

  it('outro workspace ou inexistente: 404; viewer: 403', async () => {
    const { ana, ws, statementId } = await setup();
    const bia = await makeRegisteredUser();
    const viewer = await makeUser();
    await addMember(ws, viewer, 'viewer');

    expect((await settle(bia, bia.workspaceId, statementId)).statusCode).toBe(404);
    expect((await settle(ana, ana.workspaceId, randomUUID())).statusCode).toBe(404);
    expect((await settle(viewer, ana.workspaceId, statementId)).statusCode).toBe(403);
    expect((await stored(statementId)).settled_at).toBeNull();
  });
});
