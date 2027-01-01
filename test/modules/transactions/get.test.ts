import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwnerUnguarded, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeAccount,
  makeCycle,
  makeInstallmentPlan,
  makePerson,
  makeRegisteredUser,
  makeUser,
} from '../../helpers/factories.js';

interface Detail {
  id: string;
  description: string;
  amount_cents: number;
  shares: { person_id: string; person_name: string; amount_cents: number }[];
  my_amount_cents: number;
  installment_plan_id: string | null;
  installment_number: number | null;
  installments_count: number | null;
  installment_plan?: {
    id: string;
    description: string;
    installments_count: number;
    installment_amount_cents: number;
  };
  [k: string]: unknown;
}

describe('GET {ws}/transactions/{id} (BE-072)', () => {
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
      url: `/v1/workspaces/${workspaceId}/transactions/${id}`,
      headers: await login(user),
    });

  /** dez-26 aberto, cartão Nubank, Parceira; parcelamento Notebook 10x de 280,63. */
  const setup = async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const dec = await makeCycle(ws, {
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      status: 'open',
    });
    const nubank = await makeAccount(ws, { name: 'Nubank', kind: 'credit_card', closing_day: 3 });
    const parceira = await makePerson(ws, { name: 'Parceira' });
    const plan = await makeInstallmentPlan(ws, {
      account_id: nubank.id,
      first_reference_month: '2026-07-01',
    });
    return { ana, ws, dec, nubank, parceira, plan };
  };

  const insertTx = async (
    ws: { id: string },
    t: {
      cycle_id: string;
      account_id: string;
      description: string;
      amount_cents: number;
      installment_plan_id?: string;
      installment_number?: number;
      deleted?: boolean;
    },
  ) =>
    (
      await asOwnerUnguarded<{ id: string }>(
        `INSERT INTO transactions (workspace_id, cycle_id, type, account_id, description,
                                   amount_cents, occurred_on, installment_plan_id,
                                   installment_number, deleted_at)
         VALUES ($1, $2, 'expense', $3, $4, $5, '2026-12-10', $6, $7, CASE WHEN $8 THEN now() END)
         RETURNING id`,
        [
          ws.id,
          t.cycle_id,
          t.account_id,
          t.description,
          t.amount_cents,
          t.installment_plan_id ?? null,
          t.installment_number ?? null,
          t.deleted ?? false,
        ],
      )
    ).rows[0]!.id;

  it('lançamento comum → 200 sem installment_plan, com as partes', async () => {
    const s = await setup();
    const id = await insertTx(s.ws, {
      cycle_id: s.dec.id,
      account_id: s.nubank.id,
      description: 'Jantar',
      amount_cents: 24000,
    });
    await asOwnerUnguarded(
      `INSERT INTO transaction_shares (workspace_id, transaction_id, person_id, amount_cents)
       VALUES ($1, $2, $3, 9600)`,
      [s.ws.id, id, s.parceira.id],
    );

    const res = await get(s.ana, s.ws.id, id);

    expect(res.statusCode).toBe(200);
    const t = res.json<Detail>();
    expect(t).toMatchObject({
      id,
      description: 'Jantar',
      amount_cents: 24000,
      shares: [{ person_id: s.parceira.id, person_name: 'Parceira', amount_cents: 9600 }],
      my_amount_cents: 14400,
      installment_plan_id: null,
      installment_number: null,
      installments_count: null,
    });
    expect(t).not.toHaveProperty('installment_plan');
  });

  it('parcela → 200 com installment_plan', async () => {
    const s = await setup();
    const id = await insertTx(s.ws, {
      cycle_id: s.dec.id,
      account_id: s.nubank.id,
      description: 'Notebook',
      amount_cents: 28063,
      installment_plan_id: s.plan.id,
      installment_number: 6,
    });

    const res = await get(s.ana, s.ws.id, id);

    expect(res.statusCode).toBe(200);
    expect(res.json<Detail>()).toMatchObject({
      installment_plan_id: s.plan.id,
      installment_number: 6,
      installments_count: 10,
      installment_plan: {
        id: s.plan.id,
        description: 'Notebook',
        installments_count: 10,
        installment_amount_cents: 28063,
      },
    });
  });

  it('parcela de plano cancelado ainda traz o resumo', async () => {
    const s = await setup();
    const cancelled = await makeInstallmentPlan(s.ws, {
      account_id: s.nubank.id,
      first_reference_month: '2026-11-01',
      description: 'Geladeira',
      installments_count: 4,
      installment_amount_cents: 50000,
      cancelled: true,
    });
    const id = await insertTx(s.ws, {
      cycle_id: s.dec.id,
      account_id: s.nubank.id,
      description: 'Geladeira',
      amount_cents: 50000,
      installment_plan_id: cancelled.id,
      installment_number: 2,
    });

    const res = await get(s.ana, s.ws.id, id);

    expect(res.json<Detail>().installment_plan).toEqual({
      id: cancelled.id,
      description: 'Geladeira',
      installments_count: 4,
      installment_amount_cents: 50000,
    });
  });

  it('excluído → 404', async () => {
    const s = await setup();
    const id = await insertTx(s.ws, {
      cycle_id: s.dec.id,
      account_id: s.nubank.id,
      description: 'Apagado',
      amount_cents: 1000,
      deleted: true,
    });

    const res = await get(s.ana, s.ws.id, id);

    expect(res.statusCode).toBe(404);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('NOT_FOUND');
  });

  it('inexistente → 404', async () => {
    const s = await setup();

    const res = await get(s.ana, s.ws.id, randomUUID());

    expect(res.statusCode).toBe(404);
  });

  it('de outro workspace → 404', async () => {
    const s = await setup();
    const bia = await makeRegisteredUser();
    const biaWs = { id: bia.workspaceId };
    const cycle = await makeCycle(biaWs, { start_date: '2026-12-05', end_date: '2027-01-04' });
    const account = await makeAccount(biaWs);
    const id = await insertTx(biaWs, {
      cycle_id: cycle.id,
      account_id: account.id,
      description: 'Da Bia',
      amount_cents: 1000,
    });

    const res = await get(s.ana, s.ws.id, id);

    expect(res.statusCode).toBe(404);
  });

  it('id malformado → 400', async () => {
    const s = await setup();

    const res = await get(s.ana, s.ws.id, 'nao-e-uuid');

    expect(res.statusCode).toBe(400);
  });

  it('viewer lê; sem acesso ao workspace → 404', async () => {
    const s = await setup();
    const id = await insertTx(s.ws, {
      cycle_id: s.dec.id,
      account_id: s.nubank.id,
      description: 'Compra',
      amount_cents: 1000,
    });
    const viewer = await makeUser();
    const stranger = await makeUser();
    await addMember(s.ws, viewer, 'viewer');

    expect((await get(viewer, s.ws.id, id)).statusCode).toBe(200);
    expect((await get(stranger, s.ws.id, id)).statusCode).toBe(404);
  });
});
