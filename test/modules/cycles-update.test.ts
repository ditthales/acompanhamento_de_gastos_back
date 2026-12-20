import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../src/app.js';
import { buildTestApp, login } from '../helpers/app.js';
import { asOwner, resetDb } from '../helpers/db.js';
import {
  addMember,
  makeAccount,
  makeCycle,
  makeRegisteredUser,
  makeTransaction,
  makeUser,
} from '../helpers/factories.js';

interface Updated {
  id: string;
  label: string;
  reference_month: string;
  start_date: string;
  end_date: string;
  status: string;
  notes: string | null;
  transactions_outside_range: number;
}

interface ErrorBody {
  error: { code: string; details?: { field?: string; issue: string }[] };
}

describe('PATCH {ws}/cycles/{id} (BE-054)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const patch = async (user: { id: string }, workspaceId: string, id: string, body: unknown) =>
    app.inject({
      method: 'PATCH',
      url: `/v1/workspaces/${workspaceId}/cycles/${id}`,
      headers: await login(user),
      payload: body as object,
    });

  /** nov-26 fechado, dez-26-jan-27 aberto e jan-fev-27 planejado. */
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
      label: 'dez-26-jan-27',
    });
    const jan = await makeCycle(ws, { start_date: '2027-01-05', end_date: '2027-02-04' });
    return { ana, ws, nov, dec, jan };
  };

  it('ciclo fechado: muda notes e label', async () => {
    const { ana, nov } = await setup();

    const res = await patch(ana, ana.workspaceId, nov.id, {
      label: 'novembro',
      notes: 'conferido',
    });

    expect(res.statusCode).toBe(200);
    expect(res.json<Updated>()).toMatchObject({
      id: nov.id,
      label: 'novembro',
      notes: 'conferido',
      status: 'closed',
      transactions_outside_range: 0,
    });
    const cleared = await patch(ana, ana.workspaceId, nov.id, { notes: null });
    expect(cleared.json<Updated>().notes).toBeNull();
  });

  it('ciclo fechado: mudar datas dá 409 CYCLE_CLOSED', async () => {
    const { ana, nov } = await setup();

    const res = await patch(ana, ana.workspaceId, nov.id, { end_date: '2026-12-03' });

    expect(res.statusCode).toBe(409);
    expect(res.json<ErrorBody>().error.code).toBe('CYCLE_CLOSED');
    const { rows } = await asOwner<{ end_date: string }>(
      `SELECT end_date::text FROM cycles WHERE id = $1`,
      [nov.id],
    );
    expect(rows[0]!.end_date).toBe('2026-12-04');
  });

  it('estender end_date até sobrepor o próximo: 409 CYCLE_OVERLAP', async () => {
    const { ana, dec } = await setup();

    const res = await patch(ana, ana.workspaceId, dec.id, { end_date: '2027-01-06' });

    expect(res.statusCode).toBe(409);
    expect(res.json<ErrorBody>().error.code).toBe('CYCLE_OVERLAP');
  });

  it('encurtar deixando 2 lançamentos de fora: transactions_outside_range 2, sem mover', async () => {
    const { ana, ws, dec } = await setup();
    const inside = await makeTransaction(ws, { cycle: dec });
    const late = await makeTransaction(ws, { cycle: { id: dec.id, start_date: '2027-01-03' } });
    const later = await makeTransaction(ws, { cycle: { id: dec.id, start_date: '2027-01-04' } });
    await makeTransaction(ws, {
      cycle: { id: dec.id, start_date: '2027-01-04' },
      deleted: true,
    });

    const res = await patch(ana, ana.workspaceId, dec.id, { end_date: '2027-01-02' });

    expect(res.statusCode).toBe(200);
    expect(res.json<Updated>()).toMatchObject({
      end_date: '2027-01-02',
      transactions_outside_range: 2,
    });
    const { rows } = await asOwner<{ id: string; cycle_id: string }>(
      `SELECT id, cycle_id FROM transactions WHERE id = ANY($1::uuid[])`,
      [[inside.id, late.id, later.id]],
    );
    expect(rows.every((r) => r.cycle_id === dec.id)).toBe(true);
  });

  it('mudar end_date recalcula a fatura não paga e não mexe na paga', async () => {
    const { ana, ws, dec } = await setup();
    const inter = await makeAccount(ws, {
      name: 'Inter',
      kind: 'credit_card',
      closing_day: 3,
      due_day: 10,
    });
    const nubank = await makeAccount(ws, {
      name: 'Nubank',
      kind: 'credit_card',
      closing_day: 3,
      due_day: 10,
    });
    await asOwner(
      `INSERT INTO account_statements (workspace_id, account_id, cycle_id, closing_date, due_date,
                                       settled_at)
       VALUES ($1, $2, $4, '2027-01-03', '2027-01-10', NULL),
              ($1, $3, $4, '2027-01-03', '2027-01-10', now())`,
      [ws.id, inter.id, nubank.id, dec.id],
    );

    // Encurtado para 05/12 a 02/01, o dia 3 não cabe mais: a fatura não paga fecha no fim do
    // ciclo (02/01) e vence em 10/01. A paga continua com 03/01.
    const res = await patch(ana, ana.workspaceId, dec.id, { end_date: '2027-01-02' });

    expect(res.statusCode).toBe(200);
    const { rows } = await asOwner<{ account_id: string; closing_date: string; due_date: string }>(
      `SELECT account_id, closing_date::text, due_date::text FROM account_statements
        WHERE cycle_id = $1 ORDER BY closing_date`,
      [dec.id],
    );
    expect(rows).toEqual(
      expect.arrayContaining([
        { account_id: inter.id, closing_date: '2027-01-02', due_date: '2027-01-10' },
        { account_id: nubank.id, closing_date: '2027-01-03', due_date: '2027-01-10' },
      ]),
    );
  });

  it('só label: não recalcula nem conta lançamentos', async () => {
    const { ana, ws, dec } = await setup();
    await makeTransaction(ws, { cycle: { id: dec.id, start_date: '2027-02-10' } });

    const res = await patch(ana, ana.workspaceId, dec.id, { label: 'dezembro' });

    expect(res.json<Updated>()).toMatchObject({ label: 'dezembro', transactions_outside_range: 0 });
  });

  it('{} devolve o ciclo como está', async () => {
    const { ana, dec } = await setup();

    const res = await patch(ana, ana.workspaceId, dec.id, {});

    expect(res.statusCode).toBe(200);
    expect(res.json<Updated>()).toMatchObject({
      id: dec.id,
      label: 'dez-26-jan-27',
      start_date: '2026-12-05',
      end_date: '2027-01-04',
    });
  });

  it('validação: reference_month e status não mudam por aqui; fim antes do início dá 400', async () => {
    const { ana, dec } = await setup();

    for (const body of [
      { reference_month: '2026-12-01' },
      { status: 'closed' },
      { label: '' },
      { start_date: '2026-13-01' },
      { end_date: '2026-12-04' },
      { start_date: '2026-12-10', end_date: '2026-12-09' },
    ]) {
      const res = await patch(ana, ana.workspaceId, dec.id, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json<ErrorBody>().error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('ciclo de outro workspace ou inexistente: 404', async () => {
    const { ana } = await setup();
    const bia = await makeRegisteredUser();
    const other = await makeCycle(
      { id: bia.workspaceId },
      { start_date: '2026-12-05', end_date: '2027-01-04' },
    );

    expect((await patch(ana, ana.workspaceId, other.id, { label: 'x' })).statusCode).toBe(404);
    expect((await patch(ana, ana.workspaceId, randomUUID(), { label: 'x' })).statusCode).toBe(404);
  });

  it('viewer não pode: 403', async () => {
    const { ana, ws, dec } = await setup();
    const viewer = await makeUser();
    await addMember(ws, viewer, 'viewer');

    expect((await patch(viewer, ana.workspaceId, dec.id, { label: 'x' })).statusCode).toBe(403);
  });
});
