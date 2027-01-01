import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { resetDb, asOwnerUnguarded } from '../../helpers/db.js';
import {
  addMember,
  makeAccount,
  makeCycle,
  makeRegisteredUser,
  makeUser,
} from '../../helpers/factories.js';

interface Statement {
  id: string;
  account_id: string;
  account_name: string;
  closing_date: string | null;
  due_date: string | null;
  custom_dates: boolean;
  amount_cents: number;
  transactions_count: number;
  settled_at: string | null;
  settled_amount_cents: number | null;
  pending_cents: number;
  status: string;
}

describe('GET {ws}/cycles/{id}/statements (BE-061)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const get = async (user: { id: string }, workspaceId: string, id: string) =>
    app.inject({
      method: 'GET',
      url: `/v1/workspaces/${workspaceId}/cycles/${id}/statements`,
      headers: await login(user),
    });

  const insertStatement = async (
    ws: { id: string },
    accountId: string,
    cycleId: string,
    settled = false,
  ) =>
    (
      await asOwnerUnguarded<{ id: string }>(
        `INSERT INTO account_statements (workspace_id, account_id, cycle_id, closing_date,
                                         due_date, settled_at, settled_amount_cents)
         VALUES ($1, $2, $3, '2027-01-03', '2027-01-10',
                 CASE WHEN $4 THEN '2027-01-08T12:00:00Z'::timestamptz END,
                 CASE WHEN $4 THEN 41000 END)
         RETURNING id`,
        [ws.id, accountId, cycleId, settled],
      )
    ).rows[0]!.id;

  const insertTx = async (
    ws: { id: string },
    cycleId: string,
    accountId: string,
    amount: number,
    opts: { type?: 'expense' | 'income'; deleted?: boolean } = {},
  ) =>
    asOwnerUnguarded(
      `INSERT INTO transactions (workspace_id, cycle_id, type, account_id, description,
                                 amount_cents, occurred_on, deleted_at)
       VALUES ($1, $2, $3::entry_type, $4, 'Compra', $5, '2026-12-10',
               CASE WHEN $6 THEN now() END)`,
      [ws.id, cycleId, opts.type ?? 'expense', accountId, amount, opts.deleted ?? false],
    );

  /**
   * Ciclo dez-26 com 3 cartões em ordem de `sort_order`: Inter (2 despesas, 1 estorno, 1 excluída e
   * 1 cashback), Nubank (sem lançamentos) e C6 (paga). Lançamento de outro ciclo não entra.
   */
  const setup = async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const dec = await makeCycle(ws, {
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      status: 'open',
    });
    const nov = await makeCycle(ws, {
      start_date: '2026-11-05',
      end_date: '2026-12-04',
      status: 'closed',
    });
    const c6 = await makeAccount(ws, { name: 'C6', kind: 'credit_card', sort_order: 3 });
    const nubank = await makeAccount(ws, { name: 'Nubank', kind: 'credit_card', sort_order: 2 });
    const inter = await makeAccount(ws, { name: 'Inter', kind: 'credit_card', sort_order: 1 });
    const sInter = await insertStatement(ws, inter.id, dec.id);
    const sNubank = await insertStatement(ws, nubank.id, dec.id);
    const sC6 = await insertStatement(ws, c6.id, dec.id, true);
    await insertTx(ws, dec.id, inter.id, 300000);
    await insertTx(ws, dec.id, inter.id, 150000);
    await insertTx(ws, dec.id, inter.id, -37650);
    await insertTx(ws, dec.id, inter.id, 99999, { deleted: true });
    await insertTx(ws, dec.id, inter.id, 5000, { type: 'income' });
    await insertTx(ws, nov.id, inter.id, 77700);
    await insertTx(ws, dec.id, c6.id, 41000);
    return { ana, ws, dec, inter, nubank, c6, sInter, sNubank, sC6 };
  };

  it('valor e contagem por fatura, na ordem das contas', async () => {
    const s = await setup();

    const res = await get(s.ana, s.ana.workspaceId, s.dec.id);

    expect(res.statusCode).toBe(200);
    expect(res.json<{ items: Statement[] }>().items).toEqual([
      {
        id: s.sInter,
        account_id: s.inter.id,
        account_name: 'Inter',
        closing_date: '2027-01-03',
        due_date: '2027-01-10',
        custom_dates: false,
        amount_cents: 412350,
        transactions_count: 3,
        settled_at: null,
        settled_amount_cents: null,
        pending_cents: 412350,
        status: 'open',
        carried_in_cents: 0,
        carried_out_cents: 0,
        closed_on: null,
        projected_cents: 412350,
      },
      {
        id: s.sNubank,
        account_id: s.nubank.id,
        account_name: 'Nubank',
        closing_date: '2027-01-03',
        due_date: '2027-01-10',
        custom_dates: false,
        amount_cents: 0,
        transactions_count: 0,
        settled_at: null,
        settled_amount_cents: null,
        pending_cents: 0,
        status: 'open',
        carried_in_cents: 0,
        carried_out_cents: 0,
        closed_on: null,
        projected_cents: 0,
      },
      {
        id: s.sC6,
        account_id: s.c6.id,
        account_name: 'C6',
        closing_date: '2027-01-03',
        due_date: '2027-01-10',
        custom_dates: false,
        amount_cents: 41000,
        transactions_count: 1,
        settled_at: '2027-01-08T12:00:00.000Z',
        settled_amount_cents: 41000,
        pending_cents: 0,
        status: 'paid',
        carried_in_cents: 0,
        carried_out_cents: 0,
        closed_on: null,
        projected_cents: 41000,
      },
    ]);
  });

  it('ciclo sem faturas: lista vazia; viewer pode ler', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const jan = await makeCycle(ws, { start_date: '2027-01-05', end_date: '2027-02-04' });
    const viewer = await makeUser();
    await addMember(ws, viewer, 'viewer');

    const res = await get(viewer, ana.workspaceId, jan.id);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ items: [] });
  });

  it('outro workspace ou inexistente: 404; id inválido: 400', async () => {
    const { ana } = await setup();
    const bia = await makeRegisteredUser();
    const other = await makeCycle(
      { id: bia.workspaceId },
      { start_date: '2026-12-05', end_date: '2027-01-04' },
    );

    expect((await get(ana, ana.workspaceId, other.id)).statusCode).toBe(404);
    expect((await get(ana, ana.workspaceId, randomUUID())).statusCode).toBe(404);
    expect((await get(ana, ana.workspaceId, 'abc')).statusCode).toBe(400);
  });
});
