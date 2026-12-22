import { beforeEach, describe, expect, it } from 'vitest';
import { asAppUser, asOwner, asOwnerUnguarded, resetDb } from '../helpers/db.js';
import { addMember, makeCycle, makePerson, makeUser, makeWorkspace } from '../helpers/factories.js';

const INSERT = `INSERT INTO person_cycle_agreements (workspace_id, person_id, cycle_id, amount_cents)
                VALUES ($1, $2, $3, $4)`;

describe('person_cycle_agreements (BE-114)', () => {
  beforeEach(resetDb);

  /** Laís com saldo de R$ −30,00 (acerto) e combinado de R$ 100,00 num ciclo. */
  const setup = async (status: 'open' | 'closed' = 'open') => {
    const ana = await makeUser();
    const ws = await makeWorkspace(ana);
    const cycle = await makeCycle(ws, {
      start_date: '2026-11-05',
      end_date: '2026-12-04',
      status,
    });
    const lais = await makePerson(ws, { name: 'Laís' });
    await asOwnerUnguarded(
      `INSERT INTO settlements (workspace_id, person_id, cycle_id, amount_cents, settled_on)
       VALUES ($1, $2, $3, 3000, '2026-12-01')`,
      [ws.id, lais.id, cycle.id],
    );
    await asOwnerUnguarded(INSERT, [ws.id, lais.id, cycle.id, 10000]);
    return { ana, ws, cycle, lais };
  };

  it('RLS: editor grava, viewer só lê, e quem é de fora não vê nada', async () => {
    const s = await setup();
    const viewer = await makeUser();
    await addMember(s.ws, viewer, 'viewer');
    const bruno = await makeUser();
    const update = 'UPDATE person_cycle_agreements SET amount_cents = 1';
    const expected = 'SELECT agreed_cents::int AS agreed FROM person_cycle_expected';

    await asAppUser(s.ana.id, async (c) => {
      expect((await c.query(expected)).rows).toEqual([{ agreed: 10000 }]);
      expect((await c.query(update)).rowCount).toBe(1);
    });
    await asAppUser(viewer.id, async (c) => {
      expect((await c.query(expected)).rows).toEqual([{ agreed: 10000 }]);
      expect((await c.query(update)).rowCount).toBe(0);
    });
    await asAppUser(bruno.id, async (c) => {
      expect((await c.query('SELECT 1 FROM person_cycle_agreements')).rowCount).toBe(0);
      expect((await c.query(expected)).rowCount).toBe(0);
      await expect(
        c.query(`${INSERT} ON CONFLICT DO NOTHING`, [s.ws.id, s.lais.id, s.cycle.id, 1]),
      ).rejects.toMatchObject({ code: '42501' });
    });
  });

  it('recusa valor negativo e pessoa ou ciclo de outro espaço', async () => {
    const s = await setup();
    const other = await makeWorkspace(await makeUser());
    const zeca = await makePerson(other, { name: 'Zeca' });
    const cycle = await makeCycle(other, { start_date: '2026-11-05', end_date: '2026-12-04' });
    const mae = await makePerson(s.ws, { name: 'Mãe' });

    await expect(asOwner(INSERT, [s.ws.id, mae.id, s.cycle.id, -1])).rejects.toMatchObject({
      code: '23514',
    });
    await expect(asOwner(INSERT, [s.ws.id, zeca.id, s.cycle.id, 1])).rejects.toMatchObject({
      code: '23503',
    });
    await expect(asOwner(INSERT, [s.ws.id, mae.id, cycle.id, 1])).rejects.toMatchObject({
      code: '23503',
    });
  });

  it('ciclo fechado: não grava, não muda e não apaga', async () => {
    const s = await setup('closed');
    const mae = await makePerson(s.ws, { name: 'Mãe' });
    const closed = { code: 'P0001', message: 'CYCLE_CLOSED' };

    await expect(asOwner(INSERT, [s.ws.id, mae.id, s.cycle.id, 1])).rejects.toMatchObject(closed);
    await expect(
      asOwner('UPDATE person_cycle_agreements SET amount_cents = 1'),
    ).rejects.toMatchObject(closed);
    await expect(asOwner('DELETE FROM person_cycle_agreements')).rejects.toMatchObject(closed);
  });
});
