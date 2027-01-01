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
  settled_at: string | null;
  settled_amount_cents: number | null;
}

describe('DELETE {ws}/statements/{id}/settle (BE-063)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const call = async (
    method: 'POST' | 'DELETE',
    user: { id: string },
    workspaceId: string,
    id: string,
  ) =>
    app.inject({
      method,
      url: `/v1/workspaces/${workspaceId}/statements/${id}/settle`,
      headers: await login(user),
    });
  const unsettle = (user: { id: string }, workspaceId: string, id: string) =>
    call('DELETE', user, workspaceId, id);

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

  /** Fatura Inter do ciclo com uma compra de 4.123,50; `settled` já a grava como paga. */
  const setup = async (opts: { status?: 'open' | 'closed'; settled?: boolean } = {}) => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const cycle = await makeCycle(ws, {
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      status: opts.status ?? 'open',
    });
    const inter = await makeAccount(ws, { name: 'Inter', kind: 'credit_card', closing_day: 3 });
    const { rows } = await asOwnerUnguarded<{ id: string }>(
      `INSERT INTO account_statements (workspace_id, account_id, cycle_id, closing_date, due_date,
                                       settled_at, settled_amount_cents)
       VALUES ($1, $2, $3, '2027-01-03', '2027-01-10',
               CASE WHEN $4 THEN now() END, CASE WHEN $4 THEN 412350 END)
       RETURNING id`,
      [ws.id, inter.id, cycle.id, opts.settled ?? false],
    );
    await asOwnerUnguarded(
      `INSERT INTO transactions (workspace_id, cycle_id, type, account_id, description,
                                 amount_cents, occurred_on)
       VALUES ($1, $2, 'expense', $3, 'Mercado', 412350, '2026-12-10')`,
      [ws.id, cycle.id, inter.id],
    );
    return { ana, ws, cycle, statementId: rows[0]!.id };
  };

  it('pagar e desfazer: o pendente do resumo volta ao valor anterior', async () => {
    const { ana, cycle, statementId } = await setup();
    const before = await pendingExpense(ana, ana.workspaceId, cycle.id);
    expect((await call('POST', ana, ana.workspaceId, statementId)).statusCode).toBe(200);
    expect(await pendingExpense(ana, ana.workspaceId, cycle.id)).toBe(0);

    const res = await unsettle(ana, ana.workspaceId, statementId);

    expect(res.statusCode).toBe(200);
    expect(res.json<Statement>()).toMatchObject({
      id: statementId,
      amount_cents: 412350,
      settled_at: null,
      settled_amount_cents: null,
    });
    expect(await pendingExpense(ana, ana.workspaceId, cycle.id)).toBe(before);
    expect(await stored(statementId)).toEqual({ settled_at: null, settled_amount_cents: null });
  });

  it('fatura que não está paga: 200 sem mudança', async () => {
    const { ana, statementId } = await setup();

    const res = await unsettle(ana, ana.workspaceId, statementId);

    expect(res.statusCode).toBe(200);
    expect(res.json<Statement>()).toMatchObject({ settled_at: null, settled_amount_cents: null });
  });

  it('ciclo fechado: 409 CYCLE_CLOSED e a fatura continua paga', async () => {
    const { ana, statementId } = await setup({ status: 'closed', settled: true });

    const res = await unsettle(ana, ana.workspaceId, statementId);

    expect(res.statusCode).toBe(409);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('CYCLE_CLOSED');
    expect((await stored(statementId)).settled_amount_cents).toBe(412350);
  });

  it('outro workspace ou inexistente: 404; viewer: 403', async () => {
    const { ana, ws, statementId } = await setup({ settled: true });
    const bia = await makeRegisteredUser();
    const viewer = await makeUser();
    await addMember(ws, viewer, 'viewer');

    expect((await unsettle(bia, bia.workspaceId, statementId)).statusCode).toBe(404);
    expect((await unsettle(ana, ana.workspaceId, randomUUID())).statusCode).toBe(404);
    expect((await unsettle(viewer, ana.workspaceId, statementId)).statusCode).toBe(403);
    expect((await stored(statementId)).settled_at).not.toBeNull();
  });
});
