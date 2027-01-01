import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeAccount,
  makeCycle,
  makePerson,
  makeRegisteredUser,
  makeUser,
} from '../../helpers/factories.js';

interface Summary {
  cycle_id: string;
  pending_income_cents: number;
  pending_expense_cents: number;
  projected_balance_cents: number;
  total_income_cents: number;
  total_expense_cents: number;
  deferred_income_cents: number;
  pending_count: number;
  items_count: number;
}

describe('GET {ws}/cycles/{id}/summary (BE-058)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const summary = async (user: { id: string }, workspaceId: string, id: string) =>
    app.inject({
      method: 'GET',
      url: `/v1/workspaces/${workspaceId}/cycles/${id}/summary`,
      headers: await login(user),
    });

  /**
   * Ciclo dez-26 com: salário de R$ 9.000,00 a receber, fatura Nubank não paga com 2 compras
   * (R$ 412,35 no total) e condomínio de R$ 650,00 já pago.
   */
  const setup = async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const dec = await makeCycle(ws, {
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      status: 'open',
    });
    const nubank = await makeAccount(ws, { name: 'Nubank', kind: 'credit_card', closing_day: 3 });
    const itau = await makeAccount(ws, { name: 'Itaú', kind: 'checking' });
    const { rows } = await asOwner<{ id: string }>(
      `INSERT INTO account_statements (workspace_id, account_id, cycle_id, closing_date, due_date)
       VALUES ($1, $2, $3, '2027-01-03', '2027-01-10') RETURNING id`,
      [ws.id, nubank.id, dec.id],
    );
    await asOwner(
      `INSERT INTO transactions (workspace_id, cycle_id, type, account_id, description, amount_cents,
                                 occurred_on, due_date, settled_at)
       VALUES ($1, $2, 'income', $4, 'Salário', 900000, '2026-12-05', '2026-12-05', NULL),
              ($1, $2, 'expense', $3, 'Mercado', 30000, '2026-12-10', NULL, NULL),
              ($1, $2, 'expense', $3, 'Farmácia', 11235, '2026-12-12', NULL, NULL),
              ($1, $2, 'expense', $4, 'Condomínio', 65000, '2026-12-10', '2026-12-10', now())`,
      [ws.id, dec.id, nubank.id, itau.id],
    );
    return { ana, ws, dec, statementId: rows[0]!.id };
  };

  it('ciclo vazio: tudo 0', async () => {
    const ana = await makeRegisteredUser();
    const jan = await makeCycle(
      { id: ana.workspaceId },
      { start_date: '2027-01-05', end_date: '2027-02-04' },
    );

    const res = await summary(ana, ana.workspaceId, jan.id);

    expect(res.statusCode).toBe(200);
    expect(res.json<Summary>()).toEqual({
      cycle_id: jan.id,
      pending_income_cents: 0,
      pending_expense_cents: 0,
      bank_balance_cents: null,
      projected_balance_cents: 0,
      total_income_cents: 0,
      total_expense_cents: 0,
      deferred_income_cents: 0,
      budget_reserved_cents: 0,
      pending_count: 0,
      items_count: 0,
    });
  });

  it('salário a receber, fatura aberta e condomínio pago: cada campo', async () => {
    const { ana, dec } = await setup();

    const res = await summary(ana, ana.workspaceId, dec.id);

    expect(res.statusCode).toBe(200);
    expect(res.json<Summary>()).toEqual({
      cycle_id: dec.id,
      pending_income_cents: 900000,
      pending_expense_cents: 41235,
      bank_balance_cents: null,
      projected_balance_cents: 858765,
      total_income_cents: 900000,
      total_expense_cents: 106235,
      deferred_income_cents: 0,
      budget_reserved_cents: 0,
      pending_count: 2,
      items_count: 3,
    });
  });

  it('pagar a fatura: pending_expense_cents cai exatamente pelo total dela', async () => {
    const { ana, dec, statementId } = await setup();
    const before = (await summary(ana, ana.workspaceId, dec.id)).json<Summary>();

    await asOwner(`UPDATE account_statements SET settled_at = now() WHERE id = $1`, [statementId]);
    const after = (await summary(ana, ana.workspaceId, dec.id)).json<Summary>();

    expect(before.pending_expense_cents - after.pending_expense_cents).toBe(41235);
    expect(after).toMatchObject({
      pending_expense_cents: 0,
      bank_balance_cents: null,
      projected_balance_cents: 900000,
      total_expense_cents: 106235,
      budget_reserved_cents: 0,
      pending_count: 1,
      items_count: 3,
    });
  });

  it('valor a receber de pessoa entra nas receitas', async () => {
    const { ana, ws, dec } = await setup();
    const { rows: p } = await asOwner<{ id: string }>(
      `INSERT INTO people (workspace_id, name) VALUES ($1, 'Parceira') RETURNING id`,
      [ws.id],
    );
    const { rows: t } = await asOwner<{ id: string }>(
      `SELECT id FROM transactions WHERE cycle_id = $1 AND description = 'Mercado'`,
      [dec.id],
    );
    await asOwner(
      `INSERT INTO transaction_shares (workspace_id, transaction_id, person_id, amount_cents)
       VALUES ($1, $2, $3, 15000)`,
      [ws.id, t[0]!.id, p[0]!.id],
    );

    const body = (await summary(ana, ana.workspaceId, dec.id)).json<Summary>();

    expect(body).toMatchObject({
      pending_income_cents: 915000,
      total_income_cents: 915000,
      projected_balance_cents: 873765,
      pending_count: 3,
      items_count: 4,
    });
  });

  it('eu devo a uma pessoa: entra em pending_expense_cents até o acerto que zera (BE-110)', async () => {
    const { ana, ws, dec } = await setup();
    const mae = await makePerson(ws, { name: 'Mãe' });
    const before = (await summary(ana, ws.id, dec.id)).json<Summary>();
    const settle = async (body: object) => {
      const res = await app.inject({
        method: 'POST',
        url: `/v1/workspaces/${ws.id}/settlements`,
        headers: await login(ana),
        payload: { person_id: mae.id, cycle_id: dec.id, ...body },
      });
      expect(res.statusCode).toBe(201);
    };

    // Ela me pagou R$ 30,00 sem dever nada: saldo −R$ 30,00.
    await settle({ amount_cents: 3000 });
    expect((await summary(ana, ws.id, dec.id)).json<Summary>()).toEqual({
      ...before,
      pending_expense_cents: before.pending_expense_cents + 3000,
      projected_balance_cents: before.projected_balance_cents - 3000,
      total_income_cents: before.total_income_cents + 3000,
      total_expense_cents: before.total_expense_cents + 3000,
      pending_count: before.pending_count + 1,
      items_count: before.items_count + 2,
    });

    await settle({ settle_balance: true });
    expect((await summary(ana, ws.id, dec.id)).json<Summary>()).toEqual({
      ...before,
      total_income_cents: before.total_income_cents + 3000,
      total_expense_cents: before.total_expense_cents + 3000,
      items_count: before.items_count + 2,
    });
  });

  it('viewer pode ler', async () => {
    const { ana, ws, dec } = await setup();
    const viewer = await makeUser();
    await addMember(ws, viewer, 'viewer');

    expect((await summary(viewer, ana.workspaceId, dec.id)).statusCode).toBe(200);
  });

  it('ciclo de outro workspace ou inexistente: 404; id inválido: 400', async () => {
    const { ana } = await setup();
    const bia = await makeRegisteredUser();
    const other = await makeCycle(
      { id: bia.workspaceId },
      { start_date: '2026-12-05', end_date: '2027-01-04' },
    );

    expect((await summary(ana, ana.workspaceId, other.id)).statusCode).toBe(404);
    expect((await summary(ana, ana.workspaceId, randomUUID())).statusCode).toBe(404);
    expect((await summary(ana, ana.workspaceId, 'abc')).statusCode).toBe(400);
  });
});
