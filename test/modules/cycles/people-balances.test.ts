import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwnerUnguarded, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeCycle,
  makePerson,
  makeRegisteredUser,
  makeTransaction,
  makeUser,
} from '../../helpers/factories.js';

interface Item {
  person_id: string;
  name: string;
  owed_cents: number;
  settled_cents: number;
  balance_cents: number;
  previous_balance_cents: number;
}

interface ErrorBody {
  error: { code: string };
}

describe('GET {ws}/cycles/{id}/people-balances (BE-104)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /** Nov-26 (fechado), dez-26 (aberto), jan-27 (planejado). Parceira, Mãe, "eu". */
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
    const jan = await makeCycle(ws, { start_date: '2027-01-05', end_date: '2027-02-04' });
    const parceira = await makePerson(ws, { name: 'Parceira' });
    const mae = await makePerson(ws, { name: 'Mãe' });
    const me = (
      await asOwnerUnguarded<{ id: string }>(
        'SELECT id FROM people WHERE workspace_id = $1 AND is_self',
        [ws.id],
      )
    ).rows[0]!;
    return { ana, ws, nov, dec, jan, parceira, mae, me };
  };

  const owe = async (
    ws: { id: string },
    cycle: { id: string; start_date: string },
    personId: string,
    share: number,
    opts: { deleted?: boolean } = {},
  ) => {
    const t = await makeTransaction(ws, {
      cycle,
      amount_cents: share * 2,
      deleted: opts.deleted ?? false,
    });
    await asOwnerUnguarded(
      `INSERT INTO transaction_shares (workspace_id, transaction_id, person_id, amount_cents)
       VALUES ($1, $2, $3, $4)`,
      [ws.id, t.id, personId, share],
    );
  };

  const settle = async (ws: { id: string }, cycleId: string, personId: string, cents: number) =>
    asOwnerUnguarded(
      `INSERT INTO settlements (workspace_id, person_id, cycle_id, amount_cents, settled_on)
       VALUES ($1, $2, $3, $4, '2026-12-14')`,
      [ws.id, personId, cycleId, cents],
    );

  const get = async (user: { id: string }, wsId: string, cycleId: string) =>
    app.inject({
      method: 'GET',
      url: `/v1/workspaces/${wsId}/cycles/${cycleId}/people-balances`,
      headers: await login(user),
    });

  it('valores do exemplo: partes e acerto no ciclo e 500,00 de um ciclo anterior', async () => {
    const { ana, ws, nov, dec, parceira, mae } = await setup();
    await owe(ws, dec, parceira.id, 68210);
    await settle(ws, dec.id, parceira.id, 20000);
    await owe(ws, nov, parceira.id, 91000);
    await settle(ws, nov.id, parceira.id, 41000);
    await owe(ws, dec, mae.id, 31540);

    const res = await get(ana, ws.id, dec.id);
    expect(res.statusCode).toBe(200);
    expect(res.json<{ items: Item[] }>().items).toEqual([
      {
        person_id: parceira.id,
        name: 'Parceira',
        owed_cents: 68210,
        settled_cents: 20000,
        received_cents: 20000,
        paid_cents: 0,
        balance_cents: 48210,
        i_owe_cents: 0,
        carried_in_cents: 0,
        carried_out_cents: 0,
        agreed_cents: null,
        forecast_in_cents: 0,
        deferred_cents: 0,
        pending_cents: 48210,
        previous_balance_cents: 50000,
      },
      {
        person_id: mae.id,
        name: 'Mãe',
        owed_cents: 31540,
        settled_cents: 0,
        received_cents: 0,
        paid_cents: 0,
        balance_cents: 31540,
        i_owe_cents: 0,
        carried_in_cents: 0,
        carried_out_cents: 0,
        agreed_cents: null,
        forecast_in_cents: 0,
        deferred_cents: 0,
        pending_cents: 31540,
        previous_balance_cents: 0,
      },
    ]);
  });

  it('saldo de um ciclo posterior não entra em previous_balance_cents', async () => {
    const { ana, ws, dec, jan, parceira } = await setup();
    await owe(ws, dec, parceira.id, 1000);
    await owe(ws, jan, parceira.id, 7000);
    const items = (await get(ana, ws.id, dec.id)).json<{ items: Item[] }>().items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ balance_cents: 1000, previous_balance_cents: 0 });

    const inJan = (await get(ana, ws.id, jan.id)).json<{ items: Item[] }>().items;
    expect(inJan[0]).toMatchObject({ balance_cents: 7000, previous_balance_cents: 1000 });
  });

  it('pessoa só com saldo anterior aparece com zeros no ciclo', async () => {
    const { ana, ws, nov, dec, mae } = await setup();
    await owe(ws, nov, mae.id, 2500);
    expect((await get(ana, ws.id, dec.id)).json<{ items: Item[] }>().items).toEqual([
      {
        person_id: mae.id,
        name: 'Mãe',
        owed_cents: 0,
        settled_cents: 0,
        received_cents: 0,
        paid_cents: 0,
        balance_cents: 0,
        i_owe_cents: 0,
        carried_in_cents: 0,
        carried_out_cents: 0,
        agreed_cents: null,
        forecast_in_cents: 0,
        deferred_cents: 0,
        pending_cents: 0,
        previous_balance_cents: 2500,
      },
    ]);
  });

  it('pessoa sem nada no ciclo e com saldo anterior zerado não aparece; "eu" nunca', async () => {
    const { ana, ws, nov, dec, mae, me } = await setup();
    await owe(ws, nov, mae.id, 2500);
    await settle(ws, nov.id, mae.id, 2500);
    await owe(ws, dec, me.id, 9999);
    await owe(ws, dec, mae.id, 300, { deleted: true });
    // Mãe: saldo anterior 0 e, no ciclo, só um lançamento excluído. "Eu" tem parte no ciclo.
    expect((await get(ana, ws.id, dec.id)).json<{ items: Item[] }>().items).toEqual([]);
  });

  it('ciclo sem nada: lista vazia', async () => {
    const { ana, ws, dec } = await setup();
    expect((await get(ana, ws.id, dec.id)).json<{ items: Item[] }>().items).toEqual([]);
  });

  it('pessoa arquivada com saldo continua aparecendo', async () => {
    const { ana, ws, dec } = await setup();
    const pai = await makePerson(ws, { name: 'Pai', archived: true });
    await owe(ws, dec, pai.id, 1500);
    const items = (await get(ana, ws.id, dec.id)).json<{ items: Item[] }>().items;
    expect(items.map((i) => i.name)).toEqual(['Pai']);
  });

  it('ordena pelo total (saldo + anterior) decrescente e depois pelo nome', async () => {
    const { ana, ws, nov, dec, parceira, mae } = await setup();
    const bia = await makePerson(ws, { name: 'bia' });
    await owe(ws, dec, mae.id, 1000);
    await owe(ws, nov, parceira.id, 4000);
    await owe(ws, dec, bia.id, 1000);
    const items = (await get(ana, ws.id, dec.id)).json<{ items: Item[] }>().items;
    expect(items.map((i) => i.name)).toEqual(['Parceira', 'bia', 'Mãe']);
  });

  it('ciclo inexistente ou de outro workspace → 404', async () => {
    const { ana, ws } = await setup();
    const other = await setup();
    for (const id of [randomUUID(), other.dec.id]) {
      const res = await get(ana, ws.id, id);
      expect(res.statusCode).toBe(404);
      expect(res.json<ErrorBody>().error.code).toBe('NOT_FOUND');
    }
  });

  it('viewer pode ver', async () => {
    const { ws, dec } = await setup();
    const viewer = await makeUser();
    await addMember(ws, viewer, 'viewer');
    expect((await get(viewer, ws.id, dec.id)).statusCode).toBe(200);
  });
});
