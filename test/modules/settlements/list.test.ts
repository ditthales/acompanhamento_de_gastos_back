import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeCycle,
  makePerson,
  makeRegisteredUser,
  makeUser,
} from '../../helpers/factories.js';

interface Settlement {
  id: string;
  person_id: string;
  person_name: string;
  cycle_id: string;
  account_id: string | null;
  amount_cents: number;
  settled_on: string;
  notes: string | null;
  created_at: string;
}

interface List {
  items: Settlement[];
  next_cursor: string | null;
}

interface ErrorBody {
  error: { code: string; details?: { field?: string; issue: string }[] };
}

describe('GET {ws}/settlements (BE-100)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /** Ciclos nov-26 e dez-26 (abertos para escrita: `planned` e `open`), Parceira e Mãe. */
  const setup = async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const nov = await makeCycle(ws, { start_date: '2026-11-05', end_date: '2026-12-04' });
    const dec = await makeCycle(ws, {
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      status: 'open',
    });
    const parceira = await makePerson(ws, { name: 'Parceira' });
    const mae = await makePerson(ws, { name: 'Mãe' });
    return { ana, ws, nov, dec, parceira, mae };
  };

  /** Grava um acerto direto no banco. */
  const settle = async (
    ws: { id: string },
    s: {
      person_id: string;
      cycle_id: string;
      amount_cents?: number;
      settled_on: string;
      created_at?: string;
      notes?: string;
    },
  ) =>
    (
      await asOwner<{ id: string }>(
        `INSERT INTO settlements (workspace_id, person_id, cycle_id, amount_cents, settled_on,
                                  notes, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::timestamptz, now()))
         RETURNING id`,
        [
          ws.id,
          s.person_id,
          s.cycle_id,
          s.amount_cents ?? 1000,
          s.settled_on,
          s.notes ?? null,
          s.created_at ?? null,
        ],
      )
    ).rows[0]!.id;

  const get = async (user: { id: string }, wsId: string, query = '') =>
    app.inject({
      method: 'GET',
      url: `/v1/workspaces/${wsId}/settlements${query}`,
      headers: await login(user),
    });

  it('lista em settled_on DESC, created_at DESC, com o objeto Acerto', async () => {
    const { ana, ws, nov, dec, parceira, mae } = await setup();
    const a = await settle(ws, {
      person_id: parceira.id,
      cycle_id: dec.id,
      amount_cents: 20000,
      settled_on: '2026-12-14',
      created_at: '2026-12-14T18:00:00Z',
      notes: 'Pix',
    });
    const b = await settle(ws, {
      person_id: mae.id,
      cycle_id: dec.id,
      settled_on: '2026-12-14',
      created_at: '2026-12-14T19:00:00Z',
    });
    const c = await settle(ws, {
      person_id: parceira.id,
      cycle_id: nov.id,
      settled_on: '2026-11-20',
    });
    const d = await settle(ws, { person_id: mae.id, cycle_id: dec.id, settled_on: '2026-12-20' });

    const res = await get(ana, ws.id);
    expect(res.statusCode).toBe(200);
    const body = res.json<List>();
    expect(body.next_cursor).toBeNull();
    expect(body.items.map((s) => s.id)).toEqual([d, b, a, c]);
    expect(body.items[2]).toEqual({
      id: a,
      person_id: parceira.id,
      person_name: 'Parceira',
      cycle_id: dec.id,
      account_id: null,
      amount_cents: 20000,
      settled_on: '2026-12-14',
      notes: 'Pix',
      created_at: '2026-12-14T18:00:00.000Z',
    });
  });

  it('filtra por pessoa, por ciclo e pelos dois', async () => {
    const { ana, ws, nov, dec, parceira, mae } = await setup();
    const p1 = await settle(ws, {
      person_id: parceira.id,
      cycle_id: dec.id,
      settled_on: '2026-12-10',
    });
    const p2 = await settle(ws, {
      person_id: parceira.id,
      cycle_id: nov.id,
      settled_on: '2026-11-10',
    });
    const m1 = await settle(ws, { person_id: mae.id, cycle_id: dec.id, settled_on: '2026-12-11' });

    const ids = async (query: string) =>
      (await get(ana, ws.id, query)).json<List>().items.map((s) => s.id);
    expect(await ids(`?person_id=${parceira.id}`)).toEqual([p1, p2]);
    expect(await ids(`?cycle_id=${dec.id}`)).toEqual([m1, p1]);
    expect(await ids(`?person_id=${parceira.id}&cycle_id=${nov.id}`)).toEqual([p2]);
    expect(await ids(`?person_id=${mae.id}&cycle_id=${nov.id}`)).toEqual([]);
  });

  it('não mostra acertos de outro workspace', async () => {
    const { ana, ws } = await setup();
    const other = await setup();
    await settle(other.ws, {
      person_id: other.parceira.id,
      cycle_id: other.dec.id,
      settled_on: '2026-12-10',
    });
    expect((await get(ana, ws.id)).json<List>().items).toEqual([]);
  });

  it('150 acertos, limit=100: duas páginas sem repetir nem pular (empates em data e instante)', async () => {
    const { ana, ws, dec, parceira } = await setup();
    // 150 acertos em 5 dias, 30 por dia, metade com o mesmo created_at: força o desempate.
    await asOwner(
      `INSERT INTO settlements (workspace_id, person_id, cycle_id, amount_cents, settled_on,
                                created_at)
       SELECT $1, $2, $3, 100 + g, '2026-12-10'::date + (g % 5),
              CASE WHEN g % 2 = 0 THEN '2026-12-20T12:00:00Z'::timestamptz
                   ELSE '2026-12-20T12:00:00Z'::timestamptz + g * interval '1 microsecond' END
         FROM generate_series(1, 150) g`,
      [ws.id, parceira.id, dec.id],
    );
    const expected = (
      await asOwner<{ id: string }>(
        `SELECT id FROM settlements ORDER BY settled_on DESC, created_at DESC, id DESC`,
      )
    ).rows.map((r) => r.id);

    const first = (await get(ana, ws.id, '?limit=100')).json<List>();
    expect(first.items).toHaveLength(100);
    expect(typeof first.next_cursor).toBe('string');
    const second = (await get(ana, ws.id, `?limit=100&cursor=${first.next_cursor!}`)).json<List>();
    expect(second.items).toHaveLength(50);
    expect(second.next_cursor).toBeNull();
    expect([...first.items, ...second.items].map((s) => s.id)).toEqual(expected);
  });

  it('limit padrão é 100', async () => {
    const { ana, ws, dec, parceira } = await setup();
    await asOwner(
      `INSERT INTO settlements (workspace_id, person_id, cycle_id, amount_cents, settled_on)
       SELECT $1, $2, $3, 100, '2026-12-10' FROM generate_series(1, 101)`,
      [ws.id, parceira.id, dec.id],
    );
    const body = (await get(ana, ws.id)).json<List>();
    expect(body.items).toHaveLength(100);
    expect(body.next_cursor).not.toBeNull();
  });

  it('página exata (limit = total) não tem próxima', async () => {
    const { ana, ws, dec, parceira } = await setup();
    await settle(ws, { person_id: parceira.id, cycle_id: dec.id, settled_on: '2026-12-10' });
    await settle(ws, { person_id: parceira.id, cycle_id: dec.id, settled_on: '2026-12-11' });
    const body = (await get(ana, ws.id, '?limit=2')).json<List>();
    expect(body.items).toHaveLength(2);
    expect(body.next_cursor).toBeNull();
  });

  it('cursor inválido → 400', async () => {
    const { ana, ws } = await setup();
    const bad = [
      'nao-e-cursor',
      Buffer.from('{"o":"2026-12-10"}').toString('base64url'),
      Buffer.from(
        JSON.stringify({ o: '2026-02-30', c: '2026-12-10T12:00:00.000000Z', i: ws.id }),
      ).toString('base64url'),
    ];
    for (const cursor of bad) {
      const res = await get(ana, ws.id, `?cursor=${cursor}`);
      expect(res.statusCode).toBe(400);
      expect(res.json<ErrorBody>().error).toMatchObject({
        code: 'VALIDATION_ERROR',
        details: [{ field: 'cursor', issue: 'invalid cursor' }],
      });
    }
  });

  it('query inválida → 400', async () => {
    const { ana, ws } = await setup();
    for (const q of ['?limit=0', '?limit=501', '?limit=abc', '?person_id=x', '?extra=1']) {
      expect((await get(ana, ws.id, q)).statusCode, q).toBe(400);
    }
  });

  it('viewer pode listar', async () => {
    const { ws, dec, parceira } = await setup();
    await settle(ws, { person_id: parceira.id, cycle_id: dec.id, settled_on: '2026-12-10' });
    const viewer = await makeUser();
    await addMember(ws, viewer, 'viewer');
    const res = await get(viewer, ws.id);
    expect(res.statusCode).toBe(200);
    expect(res.json<List>().items).toHaveLength(1);
  });
});
