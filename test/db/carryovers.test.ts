import { beforeEach, describe, expect, it } from 'vitest';
import { asAppUser, asOwner, asOwnerUnguarded, resetDb } from '../helpers/db.js';
import {
  addMember,
  makeAccount,
  makeCycle,
  makePerson,
  makeTransaction,
  makeUser,
  makeWorkspace,
} from '../helpers/factories.js';

const INSERT = `INSERT INTO balance_carryovers
  (workspace_id, person_id, account_id, from_cycle_id, to_cycle_id, amount_cents)
  VALUES ($1, $2, $3, $4, $5, $6)`;

describe('balance_carryovers (BE-112)', () => {
  beforeEach(resetDb);

  /**
   * Laís em nov-26 (fechado): deve R$ 2.300,00 e pagou R$ 1.400,00. Em dez-26 (aberto), compras
   * novas de R$ 500,00.
   */
  const setup = async () => {
    const ana = await makeUser();
    const ws = await makeWorkspace(ana);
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
    const lais = await makePerson(ws, { name: 'Laís' });
    for (const [cycle, cents] of [
      [nov, 230000],
      [dec, 50000],
    ] as const) {
      const t = await makeTransaction(ws, { cycle, amount_cents: cents });
      await asOwnerUnguarded(
        `INSERT INTO transaction_shares (workspace_id, transaction_id, person_id, amount_cents)
         VALUES ($1, $2, $3, $4)`,
        [ws.id, t.id, lais.id, cents],
      );
    }
    await asOwnerUnguarded(
      `INSERT INTO settlements (workspace_id, person_id, cycle_id, amount_cents, settled_on)
       VALUES ($1, $2, $3, 140000, '2026-12-01')`,
      [ws.id, lais.id, nov.id],
    );
    return { ana, ws, nov, dec, lais };
  };
  type Setup = Awaited<ReturnType<typeof setup>>;

  /** Transfere `cents` da Laís de nov para dez, como dono das tabelas. */
  const carry = (s: Setup, cents: number) =>
    asOwner(INSERT, [s.ws.id, s.lais.id, null, s.nov.id, s.dec.id, cents]);

  const balances = async (s: Setup) => {
    const { rows } = await asOwner<{
      cycle_id: string;
      balance: number;
      carried_in: number;
      carried_out: number;
    }>(
      `SELECT cycle_id, balance_cents::int AS balance, carried_in_cents::int AS carried_in,
              carried_out_cents::int AS carried_out
         FROM person_cycle_balances WHERE person_id = $1`,
      [s.lais.id],
    );
    const of = (id: string) => {
      const { balance, carried_in, carried_out } = rows.find((r) => r.cycle_id === id)!;
      return { balance, carried_in, carried_out };
    };
    return {
      nov: of(s.nov.id),
      dec: of(s.dec.id),
      total: rows.reduce((sum, r) => sum + r.balance, 0),
    };
  };

  it('o resto de novembro passa para dezembro, e o total da pessoa não muda', async () => {
    const s = await setup();
    expect(await balances(s)).toEqual({
      nov: { balance: 90000, carried_in: 0, carried_out: 0 },
      dec: { balance: 50000, carried_in: 0, carried_out: 0 },
      total: 140000,
    });

    await carry(s, 90000);

    expect(await balances(s)).toEqual({
      nov: { balance: 0, carried_in: 0, carried_out: 90000 },
      dec: { balance: 140000, carried_in: 90000, carried_out: 0 },
      total: 140000,
    });
    // O checklist lê a mesma view: dezembro cobra o total, e novembro fica quitado.
    const { rows } = await asOwner<{ cycle_id: string; pending: number }>(
      `SELECT cycle_id, pending_cents::int AS pending FROM cycle_checklist
        WHERE item_kind = 'receivable' AND item_id = $1 ORDER BY pending_cents`,
      [s.lais.id],
    );
    expect(rows).toEqual([
      { cycle_id: s.nov.id, pending: 0 },
      { cycle_id: s.dec.id, pending: 140000 },
    ]);
  });

  it('valor negativo: o que eu devo também passa', async () => {
    const s = await setup();
    // Mais R$ 1.000,00 pagos em novembro: agora eu devo R$ 100,00 a ela.
    await asOwnerUnguarded(
      `INSERT INTO settlements (workspace_id, person_id, cycle_id, amount_cents, settled_on)
       VALUES ($1, $2, $3, 100000, '2026-12-02')`,
      [s.ws.id, s.lais.id, s.nov.id],
    );

    await carry(s, -10000);

    expect(await balances(s)).toEqual({
      nov: { balance: 0, carried_in: 0, carried_out: -10000 },
      dec: { balance: 40000, carried_in: -10000, carried_out: 0 },
      total: 40000,
    });
  });

  it('no máximo uma transferência por pessoa (ou cartão) e ciclo de origem', async () => {
    const s = await setup();
    const jan = await makeCycle(s.ws, { start_date: '2027-01-05', end_date: '2027-02-04' });
    const card = await makeAccount(s.ws, { kind: 'credit_card', closing_day: 3 });
    await carry(s, 90000);
    await asOwner(INSERT, [s.ws.id, null, card.id, s.nov.id, s.dec.id, 5000]);

    await expect(
      asOwner(INSERT, [s.ws.id, s.lais.id, null, s.nov.id, jan.id, 100]),
    ).rejects.toMatchObject({ code: '23505', constraint: 'balance_carryovers_person_once' });
    await expect(
      asOwner(INSERT, [s.ws.id, null, card.id, s.nov.id, jan.id, 100]),
    ).rejects.toMatchObject({ code: '23505', constraint: 'balance_carryovers_account_once' });
    // A do cartão não entra no saldo de ninguém.
    expect((await balances(s)).total).toBe(140000);
  });

  it('CHECK: pessoa e cartão juntos, nenhum dos dois, valor 0 ou o mesmo ciclo', async () => {
    const s = await setup();
    const card = await makeAccount(s.ws, { kind: 'credit_card', closing_day: 3 });
    const { ws, lais, nov, dec } = s;

    for (const params of [
      [ws.id, lais.id, card.id, nov.id, dec.id, 100],
      [ws.id, null, null, nov.id, dec.id, 100],
      [ws.id, lais.id, null, nov.id, dec.id, 0],
      [ws.id, lais.id, null, dec.id, dec.id, 100],
    ]) {
      await expect(asOwner(INSERT, params)).rejects.toMatchObject({ code: '23514' });
    }
  });

  it('FK: pessoa ou ciclo de outro workspace', async () => {
    const s = await setup();
    const other = await makeWorkspace(await makeUser());
    const stranger = await makePerson(other);
    const theirs = await makeCycle(other, { start_date: '2026-12-05', end_date: '2027-01-04' });

    await expect(
      asOwner(INSERT, [s.ws.id, stranger.id, null, s.nov.id, s.dec.id, 100]),
    ).rejects.toMatchObject({ code: '23503' });
    await expect(
      asOwner(INSERT, [s.ws.id, s.lais.id, null, s.nov.id, theirs.id, 100]),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('RLS: editor grava, viewer só lê e quem não é membro não vê nem grava', async () => {
    const s = await setup();
    const editor = await makeUser();
    const viewer = await makeUser();
    const stranger = await makeUser();
    await makeWorkspace(stranger, 'Outra casa');
    await addMember(s.ws, editor, 'editor');
    await addMember(s.ws, viewer, 'viewer');
    const params = [s.ws.id, s.lais.id, null, s.nov.id, s.dec.id, 90000];
    const count = 'SELECT 1 FROM balance_carryovers';

    await asAppUser(editor.id, async (c) => {
      expect((await c.query(INSERT, params)).rowCount).toBe(1);
      expect((await c.query('DELETE FROM balance_carryovers')).rowCount).toBe(1);
    });
    for (const user of [viewer, stranger]) {
      await asAppUser(user.id, async (c) => {
        await expect(c.query(INSERT, params)).rejects.toMatchObject({ code: '42501' });
      });
    }

    await carry(s, 90000);
    await asAppUser(viewer.id, async (c) => {
      expect((await c.query(count)).rowCount).toBe(1);
      expect((await c.query('DELETE FROM balance_carryovers')).rowCount).toBe(0);
      expect((await c.query('UPDATE balance_carryovers SET amount_cents = 1')).rowCount).toBe(0);
    });
    await asAppUser(stranger.id, async (c) => {
      expect((await c.query(count)).rowCount).toBe(0);
      expect((await c.query('DELETE FROM balance_carryovers')).rowCount).toBe(0);
    });
  });

  it('destino fechado: CYCLE_CLOSED ao gravar, mudar ou apagar; origem fechada pode', async () => {
    const s = await setup();
    const closed = { code: 'P0001', message: 'CYCLE_CLOSED' };
    await expect(
      asOwner(INSERT, [s.ws.id, s.lais.id, null, s.dec.id, s.nov.id, 100]),
    ).rejects.toMatchObject(closed);

    await carry(s, 90000);
    await expect(
      asOwner('UPDATE balance_carryovers SET to_cycle_id = $1, from_cycle_id = $2', [
        s.nov.id,
        s.dec.id,
      ]),
    ).rejects.toMatchObject(closed);

    await asOwner(`UPDATE cycles SET status = 'closed' WHERE id = $1`, [s.dec.id]);
    await expect(asOwner('UPDATE balance_carryovers SET amount_cents = 1')).rejects.toMatchObject(
      closed,
    );
    await expect(asOwner('DELETE FROM balance_carryovers')).rejects.toMatchObject(closed);
  });
});
