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

interface Closed {
  cycle: { id: string; status: string; closed_at: string | null };
  pending_items: {
    item_kind: string;
    item_id: string;
    label: string;
    type: string;
    due_date: string | null;
    amount_cents: number;
    pending_cents: number;
  }[];
  carryovers: {
    kind: string;
    person_id: string;
    label: string;
    amount_cents: number;
    to_cycle: { id: string; label: string } | null;
  }[];
}

describe('POST {ws}/cycles/{id}/close (BE-056)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const close = async (user: { id: string }, workspaceId: string, id: string, query = '') =>
    app.inject({
      method: 'POST',
      url: `/v1/workspaces/${workspaceId}/cycles/${id}/close${query}`,
      headers: await login(user),
    });

  const statusOf = async (id: string) =>
    (
      await asOwner<{ status: string; closed_at: Date | null }>(
        `SELECT status::text, closed_at FROM cycles WHERE id = $1`,
        [id],
      )
    ).rows[0]!;

  /**
   * Ciclo dez-26 aberto com: fatura Nubank não paga (R$ 1.543,20, vence 10/01), fatura Inter paga,
   * conta de luz paga e condomínio pendente (vence 10/12).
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
    const inter = await makeAccount(ws, { name: 'Inter', kind: 'credit_card', closing_day: 3 });
    const itau = await makeAccount(ws, { name: 'Itaú', kind: 'checking' });
    const { rows: st } = await asOwner<{ id: string }>(
      `INSERT INTO account_statements (workspace_id, account_id, cycle_id, closing_date, due_date,
                                       settled_at)
       VALUES ($1, $2, $4, '2027-01-03', '2027-01-10', NULL),
              ($1, $3, $4, '2027-01-03', '2027-01-10', now())
       RETURNING id`,
      [ws.id, nubank.id, inter.id, dec.id],
    );
    await asOwner(
      `INSERT INTO transactions (workspace_id, cycle_id, type, account_id, description, amount_cents,
                                 occurred_on, due_date, settled_at)
       VALUES ($1, $2, 'expense', $3, 'Compra', 154320, '2026-12-10', NULL, NULL),
              ($1, $2, 'expense', $4, 'Luz', 20000, '2026-12-08', '2026-12-08', now()),
              ($1, $2, 'expense', $4, 'Condomínio', 65000, '2026-12-10', '2026-12-10', NULL)`,
      [ws.id, dec.id, nubank.id, itau.id],
    );
    return { ana, ws, dec, nubankStatement: st[0]!.id };
  };

  it('com pendências: fecha e devolve os itens não quitados', async () => {
    const { ana, dec, nubankStatement } = await setup();

    const res = await close(ana, ana.workspaceId, dec.id);

    expect(res.statusCode).toBe(200);
    const body = res.json<Closed>();
    expect(body.cycle).toMatchObject({ id: dec.id, status: 'closed' });
    expect(body.cycle.closed_at).toMatch(/Z$/);
    expect(body.pending_items).toEqual([
      {
        item_kind: 'transaction',
        item_id: expect.any(String) as string,
        label: 'Condomínio',
        type: 'expense',
        due_date: '2026-12-10',
        amount_cents: 65000,
        pending_cents: 65000,
      },
      {
        item_kind: 'statement',
        item_id: nubankStatement,
        label: 'Nubank',
        type: 'expense',
        due_date: '2027-01-10',
        amount_cents: 154320,
        pending_cents: 154320,
      },
    ]);
    expect((await statusOf(dec.id)).status).toBe('closed');
  });

  it('dry_run=true: mesma lista, ciclo continua open', async () => {
    const { ana, dec } = await setup();

    const res = await close(ana, ana.workspaceId, dec.id, '?dry_run=true');

    expect(res.statusCode).toBe(200);
    const body = res.json<Closed>();
    expect(body.cycle).toMatchObject({ status: 'open', closed_at: null });
    expect(body.pending_items.map((i) => i.label)).toEqual(['Condomínio', 'Nubank']);
    expect(await statusOf(dec.id)).toEqual({ status: 'open', closed_at: null });
  });

  it('ciclo planned pode ser fechado; sem pendências, lista vazia', async () => {
    const ana = await makeRegisteredUser();
    const jan = await makeCycle(
      { id: ana.workspaceId },
      { start_date: '2027-01-05', end_date: '2027-02-04' },
    );

    const res = await close(ana, ana.workspaceId, jan.id);

    expect(res.statusCode).toBe(200);
    expect(res.json<Closed>()).toMatchObject({ cycle: { status: 'closed' }, pending_items: [] });
  });

  it('já fechado: 200 com o estado atual, closed_at não muda', async () => {
    const ana = await makeRegisteredUser();
    const nov = await makeCycle(
      { id: ana.workspaceId },
      { start_date: '2026-11-05', end_date: '2026-12-04', status: 'closed' },
    );
    const before = (await statusOf(nov.id)).closed_at!;

    const res = await close(ana, ana.workspaceId, nov.id);

    expect(res.statusCode).toBe(200);
    expect(new Date(res.json<Closed>().cycle.closed_at!).getTime()).toBe(before.getTime());
  });

  it('valor a receber de pessoa vem em carryovers, não em pending_items (BE-113)', async () => {
    const { ana, ws, dec } = await setup();
    const { rows } = await asOwner<{ id: string }>(
      `INSERT INTO people (workspace_id, name) VALUES ($1, 'Parceira') RETURNING id`,
      [ws.id],
    );
    const { rows: t } = await asOwner<{ id: string }>(
      `SELECT id FROM transactions WHERE cycle_id = $1 AND description = 'Condomínio'`,
      [dec.id],
    );
    await asOwner(
      `INSERT INTO transaction_shares (workspace_id, transaction_id, person_id, amount_cents)
       VALUES ($1, $2, $3, 26000)`,
      [ws.id, t[0]!.id, rows[0]!.id],
    );

    const body = (await close(ana, ana.workspaceId, dec.id, '?dry_run=true')).json<Closed>();

    expect(body.pending_items.map((i) => i.label)).toEqual(['Condomínio', 'Nubank']);
    expect(body.carryovers).toEqual([
      {
        kind: 'person',
        person_id: rows[0]!.id,
        label: 'Parceira',
        amount_cents: 26000,
        to_cycle: null,
      },
    ]);
  });

  it('prévia lista o que eu devo a uma pessoa em carryovers, com valor negativo (BE-113)', async () => {
    const { ana, ws, dec } = await setup();
    const mae = await makePerson(ws, { name: 'Mãe' });
    await asOwner(
      `INSERT INTO settlements (workspace_id, person_id, cycle_id, amount_cents, settled_on)
       VALUES ($1, $2, $3, 3000, '2026-12-15')`,
      [ws.id, mae.id, dec.id],
    );

    const body = (await close(ana, ana.workspaceId, dec.id, '?dry_run=true')).json<Closed>();

    expect(body.pending_items.map((i) => i.label)).toEqual(['Condomínio', 'Nubank']);
    expect(body.carryovers).toEqual([
      { kind: 'person', person_id: mae.id, label: 'Mãe', amount_cents: -3000, to_cycle: null },
    ]);
  });

  it('query inválida: 400; outro workspace ou inexistente: 404', async () => {
    const { ana, dec } = await setup();
    const bia = await makeRegisteredUser();
    const other = await makeCycle(
      { id: bia.workspaceId },
      { start_date: '2026-12-05', end_date: '2027-01-04' },
    );

    expect((await close(ana, ana.workspaceId, dec.id, '?dry_run=sim')).statusCode).toBe(400);
    expect((await close(ana, ana.workspaceId, other.id)).statusCode).toBe(404);
    expect((await close(ana, ana.workspaceId, randomUUID())).statusCode).toBe(404);
    expect((await statusOf(other.id)).status).toBe('planned');
  });

  it('viewer não pode: 403', async () => {
    const { ana, ws, dec } = await setup();
    const viewer = await makeUser();
    await addMember(ws, viewer, 'viewer');

    expect((await close(viewer, ana.workspaceId, dec.id)).statusCode).toBe(403);
    expect((await statusOf(dec.id)).status).toBe('open');
  });
});
