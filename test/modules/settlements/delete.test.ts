import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, asOwnerUnguarded, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeCycle,
  makePerson,
  makeRegisteredUser,
  makeTransaction,
  makeUser,
} from '../../helpers/factories.js';

interface ErrorBody {
  error: { code: string };
}

describe('DELETE {ws}/settlements/{id} (BE-102)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /** Dez-26 aberto, nov-26 fechado; a Parceira deve R$ 682,10 em dez. */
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
    const parceira = await makePerson(ws, { name: 'Parceira' });
    const t = await makeTransaction(ws, { cycle: dec, amount_cents: 136420 });
    await asOwner(
      `INSERT INTO transaction_shares (workspace_id, transaction_id, person_id, amount_cents)
       VALUES ($1, $2, $3, 68210)`,
      [ws.id, t.id, parceira.id],
    );
    return { ana, ws, nov, dec, parceira };
  };

  const del = async (user: { id: string }, wsId: string, id: string) =>
    app.inject({
      method: 'DELETE',
      url: `/v1/workspaces/${wsId}/settlements/${id}`,
      headers: await login(user),
    });

  const balance = async (personId: string, cycleId: string) =>
    Number(
      (
        await asOwner<{ balance_cents: string }>(
          `SELECT balance_cents FROM person_cycle_balances WHERE person_id = $1 AND cycle_id = $2`,
          [personId, cycleId],
        )
      ).rows[0]?.balance_cents ?? 0,
    );

  it('criar e apagar: 204 e o saldo volta ao valor anterior', async () => {
    const { ana, ws, dec, parceira } = await setup();
    expect(await balance(parceira.id, dec.id)).toBe(68210);

    const created = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${ws.id}/settlements`,
      headers: await login(ana),
      payload: { person_id: parceira.id, cycle_id: dec.id, amount_cents: 20000 },
    });
    const id = created.json<{ settlement: { id: string } }>().settlement.id;
    expect(await balance(parceira.id, dec.id)).toBe(48210);

    const res = await del(ana, ws.id, id);
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect(await balance(parceira.id, dec.id)).toBe(68210);
    const { rows } = await asOwner('SELECT 1 FROM settlements WHERE id = $1', [id]);
    expect(rows).toHaveLength(0);

    expect((await del(ana, ws.id, id)).statusCode).toBe(404);
  });

  it('ciclo fechado → 409 CYCLE_CLOSED e o acerto fica', async () => {
    const { ana, ws, nov, parceira } = await setup();
    const { rows } = await asOwnerUnguarded<{ id: string }>(
      `INSERT INTO settlements (workspace_id, person_id, cycle_id, amount_cents, settled_on)
       VALUES ($1, $2, $3, 5000, '2026-11-20') RETURNING id`,
      [ws.id, parceira.id, nov.id],
    );
    const res = await del(ana, ws.id, rows[0]!.id);
    expect(res.statusCode).toBe(409);
    expect(res.json<ErrorBody>().error.code).toBe('CYCLE_CLOSED');
    expect((await asOwner('SELECT 1 FROM settlements')).rows).toHaveLength(1);
  });

  it('acerto inexistente ou de outro workspace → 404', async () => {
    const { ana, ws } = await setup();
    const other = await setup();
    const { rows } = await asOwner<{ id: string }>(
      `INSERT INTO settlements (workspace_id, person_id, cycle_id, amount_cents, settled_on)
       VALUES ($1, $2, $3, 5000, '2026-12-10') RETURNING id`,
      [other.ws.id, other.parceira.id, other.dec.id],
    );
    for (const id of [randomUUID(), rows[0]!.id]) {
      const res = await del(ana, ws.id, id);
      expect(res.statusCode).toBe(404);
      expect(res.json<ErrorBody>().error.code).toBe('NOT_FOUND');
    }
    expect((await asOwner('SELECT 1 FROM settlements')).rows).toHaveLength(1);
  });

  it('viewer → 403; editor → 204', async () => {
    const { ws, dec, parceira } = await setup();
    const { rows } = await asOwner<{ id: string }>(
      `INSERT INTO settlements (workspace_id, person_id, cycle_id, amount_cents, settled_on)
       VALUES ($1, $2, $3, 5000, '2026-12-10') RETURNING id`,
      [ws.id, parceira.id, dec.id],
    );
    const viewer = await makeUser();
    const editor = await makeUser();
    await addMember(ws, viewer, 'viewer');
    await addMember(ws, editor, 'editor');
    expect((await del(viewer, ws.id, rows[0]!.id)).statusCode).toBe(403);
    expect((await del(editor, ws.id, rows[0]!.id)).statusCode).toBe(204);
  });

  it('id que não é uuid → 400', async () => {
    const { ana, ws } = await setup();
    expect((await del(ana, ws.id, 'abc')).statusCode).toBe(400);
  });
});
