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
  [k: string]: unknown;
}

interface Summary {
  pending_income_cents: number;
  pending_expense_cents: number;
}

describe('POST {ws}/transactions/{id}/settle (BE-075)', () => {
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

  const settle = async (
    user: { id: string },
    workspaceId: string,
    id: string,
    payload?: Record<string, unknown>,
  ) =>
    app.inject({
      method: 'POST',
      url: `/v1/workspaces/${workspaceId}/transactions/${id}/settle`,
      headers: await login(user),
      ...(payload === undefined ? {} : { payload }),
    });

  const summary = async (s: Setup) =>
    (
      await app.inject({
        method: 'GET',
        url: `/v1/workspaces/${s.ws.id}/cycles/${s.dec.id}/summary`,
        headers: await login(s.ana),
      })
    ).json<Summary>();

  it('pagar o condomínio: 200, is_settled e some de pending_expense_cents', async () => {
    const s = await setup();
    const t = await create(s, {
      description: 'Condomínio',
      amount_cents: 65000,
      due_date: '2026-12-10',
      account_id: s.itau.id,
    });
    expect(t.is_settled).toBe(false);
    expect((await summary(s)).pending_expense_cents).toBe(65000);

    const res = await settle(s.ana, s.ws.id, t.id);

    expect(res.statusCode).toBe(200);
    expect(res.json<Tx>()).toMatchObject({ id: t.id, is_settled: true });
    expect(res.json<Tx>().settled_at).not.toBeNull();
    expect((await summary(s)).pending_expense_cents).toBe(0);
  });

  it('receber o salário com settled_at informado; some de pending_income_cents', async () => {
    const s = await setup();
    const t = await create(s, {
      type: 'income',
      description: 'Salário',
      amount_cents: 900000,
      due_date: '2026-12-05',
      account_id: s.itau.id,
    });
    expect((await summary(s)).pending_income_cents).toBe(900000);

    const res = await settle(s.ana, s.ws.id, t.id, { settled_at: '2026-12-05T12:00:00-03:00' });

    expect(res.statusCode).toBe(200);
    expect(new Date(res.json<Tx>().settled_at!).toISOString()).toBe('2026-12-05T15:00:00.000Z');
    expect((await summary(s)).pending_income_cents).toBe(0);
  });

  it('lançamento sem conta também pode ser pago', async () => {
    const s = await setup();
    const t = await create(s, { amount_cents: 1000, settled: false });

    const res = await settle(s.ana, s.ws.id, t.id, {});

    expect(res.json<Tx>().is_settled).toBe(true);
  });

  it('compra no cartão → 422 settle_statement_instead com o statement_id', async () => {
    const s = await setup();
    const t = await create(s, { amount_cents: 1000, account_id: s.inter.id });
    const { rows } = await asOwner<{ id: string }>(
      'SELECT id FROM account_statements WHERE account_id = $1 AND cycle_id = $2',
      [s.inter.id, s.dec.id],
    );

    const res = await settle(s.ana, s.ws.id, t.id);

    expect(res.statusCode).toBe(422);
    expect(res.json<{ error: unknown }>().error).toMatchObject({
      code: 'BUSINESS_RULE',
      details: [{ issue: 'settle_statement_instead', statement_id: rows[0]!.id }],
    });
  });

  it('cartão sem fatura no ciclo → statement_id null', async () => {
    const s = await setup();
    const t = await create(s, { amount_cents: 1000, account_id: s.inter.id });
    await asOwner('DELETE FROM account_statements WHERE account_id = $1', [s.inter.id]);

    const res = await settle(s.ana, s.ws.id, t.id);

    expect(res.statusCode).toBe(422);
    expect(res.json<{ error: { details: unknown[] } }>().error.details).toEqual([
      { issue: 'settle_statement_instead', statement_id: null },
    ]);
  });

  it('já pago → 200 e settled_at não muda', async () => {
    const s = await setup();
    const t = await create(s, { amount_cents: 1000, account_id: s.itau.id });
    expect(t.is_settled).toBe(true);

    const res = await settle(s.ana, s.ws.id, t.id, { settled_at: '2020-01-01T00:00:00Z' });

    expect(res.statusCode).toBe(200);
    expect(res.json<Tx>().settled_at).toBe(t.settled_at);
  });

  it('ciclo fechado → 409 CYCLE_CLOSED', async () => {
    const s = await setup();
    const { rows } = await asOwnerUnguarded<{ id: string }>(
      `INSERT INTO transactions (workspace_id, cycle_id, type, account_id, description,
                                 amount_cents, occurred_on, due_date)
       VALUES ($1, $2, 'expense', $3, 'Luz', 20000, '2026-11-10', '2026-11-15') RETURNING id`,
      [s.ws.id, s.nov.id, s.itau.id],
    );

    const res = await settle(s.ana, s.ws.id, rows[0]!.id);

    expect(res.statusCode).toBe(409);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('CYCLE_CLOSED');
  });

  it('corpo inválido → 400', async () => {
    const s = await setup();
    const t = await create(s, { amount_cents: 1000, settled: false });

    expect((await settle(s.ana, s.ws.id, t.id, { settled_at: '2026-12-10' })).statusCode).toBe(400);
    expect((await settle(s.ana, s.ws.id, t.id, { amount_cents: 1 })).statusCode).toBe(400);
  });

  it('excluído, inexistente ou de outro workspace → 404', async () => {
    const s = await setup();
    const t = await create(s, { amount_cents: 1000, settled: false });
    const bia = await makeRegisteredUser();

    expect((await settle(bia, bia.workspaceId, t.id)).statusCode).toBe(404);
    expect((await settle(s.ana, s.ws.id, randomUUID())).statusCode).toBe(404);
    await asOwner('UPDATE transactions SET deleted_at = now() WHERE id = $1', [t.id]);
    expect((await settle(s.ana, s.ws.id, t.id)).statusCode).toBe(404);
  });

  it('viewer → 403; editor → 200', async () => {
    const s = await setup();
    const t = await create(s, { amount_cents: 1000, settled: false });
    const viewer = await makeUser();
    const editor = await makeUser();
    await addMember(s.ws, viewer, 'viewer');
    await addMember(s.ws, editor, 'editor');

    expect((await settle(viewer, s.ws.id, t.id)).statusCode).toBe(403);
    expect((await settle(editor, s.ws.id, t.id)).statusCode).toBe(200);
  });
});
