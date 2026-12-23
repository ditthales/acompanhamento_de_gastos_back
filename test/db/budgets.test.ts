import { beforeEach, describe, expect, it } from 'vitest';
import { asAppUser, asOwner, asOwnerUnguarded, resetDb } from '../helpers/db.js';
import {
  addMember,
  makeCategory,
  makeCycle,
  makePerson,
  makeTransaction,
  makeUser,
  makeWorkspace,
} from '../helpers/factories.js';

const INSERT = `INSERT INTO budgets (workspace_id, category_id, cycle_id, amount_cents)
                VALUES ($1, $2, $3, $4)`;

describe('budgets e cycle_budgets (BE-120)', () => {
  beforeEach(resetDb);

  /** Transporte (com Gasolina e Uber) e Comer fora, com nov-26 e dez-26. */
  const setup = async (nov: 'open' | 'closed' = 'open') => {
    const ana = await makeUser();
    const ws = await makeWorkspace(ana);
    const november = await makeCycle(ws, {
      start_date: '2026-11-05',
      end_date: '2026-12-04',
      status: nov,
    });
    const december = await makeCycle(ws, { start_date: '2026-12-05', end_date: '2027-01-04' });
    const transporte = await makeCategory(ws, { name: 'Transporte' });
    const gasolina = await makeCategory(ws, { name: 'Gasolina', parent_id: transporte.id });
    const uber = await makeCategory(ws, { name: 'Uber', parent_id: transporte.id });
    const comer = await makeCategory(ws, { name: 'Comer fora' });
    return { ana, ws, november, december, transporte, gasolina, uber, comer };
  };

  type Setup = Awaited<ReturnType<typeof setup>>;

  const setLimit = (
    s: Setup,
    category: { id: string },
    amount: number,
    cycle?: { id: string },
  ): Promise<unknown> =>
    asOwnerUnguarded(INSERT, [s.ws.id, category.id, cycle?.id ?? null, amount]);

  /** Limites do ciclo por nome da categoria: [limite, é exceção, gasto]. */
  const budgets = async (cycle: { id: string }) => {
    const { rows } = await asOwner<{
      name: string;
      limit_cents: number;
      is_override: boolean;
      spent_cents: number;
    }>(
      `SELECT k.name, b.limit_cents::int, b.is_override, b.spent_cents::int
         FROM cycle_budgets b JOIN categories k ON k.id = b.category_id
        WHERE b.cycle_id = $1`,
      [cycle.id],
    );
    return Object.fromEntries(
      rows.map((r) => [r.name, [r.limit_cents, r.is_override, r.spent_cents]]),
    );
  };

  it('o limite do ciclo vence o padrão só naquele ciclo; sem ele, volta ao padrão', async () => {
    const s = await setup();
    await setLimit(s, s.comer, 60000);
    expect(await budgets(s.november)).toEqual({ 'Comer fora': [60000, false, 0] });

    await setLimit(s, s.comer, 80000, s.november);
    expect(await budgets(s.november)).toEqual({ 'Comer fora': [80000, true, 0] });
    expect(await budgets(s.december)).toEqual({ 'Comer fora': [60000, false, 0] });

    await asOwner('DELETE FROM budgets WHERE cycle_id = $1', [s.november.id]);
    expect(await budgets(s.november)).toEqual({ 'Comer fora': [60000, false, 0] });
  });

  it('exceção sem padrão vale só no ciclo dela', async () => {
    const s = await setup();
    await setLimit(s, s.comer, 0, s.november);

    expect(await budgets(s.november)).toEqual({ 'Comer fora': [0, true, 0] });
    expect(await budgets(s.december)).toEqual({});
  });

  it('conta a minha parte: jantar de R$ 200,00 dividido ao meio conta R$ 100,00', async () => {
    const s = await setup();
    await setLimit(s, s.comer, 60000);
    const lais = await makePerson(s.ws, { name: 'Laís' });
    const jantar = await makeTransaction(s.ws, {
      cycle: s.november,
      category_id: s.comer.id,
      amount_cents: 20000,
    });
    await asOwner(
      `INSERT INTO transaction_shares (workspace_id, transaction_id, person_id, amount_cents)
       VALUES ($1, $2, $3, 10000)`,
      [s.ws.id, jantar.id, lais.id],
    );

    expect(await budgets(s.november)).toEqual({ 'Comer fora': [60000, false, 10000] });
  });

  it('o limite do pai soma as filhas, e o da filha conta só ela', async () => {
    const s = await setup();
    await setLimit(s, s.transporte, 60000);
    await setLimit(s, s.gasolina, 40000);
    const spend = (category: { id: string }, amount_cents: number) =>
      makeTransaction(s.ws, { cycle: s.november, category_id: category.id, amount_cents });
    await spend(s.transporte, 1000);
    await spend(s.gasolina, 20000);
    await spend(s.uber, 5000);

    expect(await budgets(s.november)).toEqual({
      Transporte: [60000, false, 26000],
      Gasolina: [40000, false, 20000],
    });
  });

  it('não conta outro ciclo, outra categoria, sem categoria, receita nem excluído', async () => {
    const s = await setup();
    await setLimit(s, s.comer, 60000);
    const comer = { category_id: s.comer.id };
    await makeTransaction(s.ws, { cycle: s.november, ...comer, amount_cents: 700 });
    await makeTransaction(s.ws, { cycle: s.november, ...comer, amount_cents: -200 }); // estorno
    await makeTransaction(s.ws, { cycle: s.december, ...comer });
    await makeTransaction(s.ws, { cycle: s.november, category_id: s.uber.id });
    await makeTransaction(s.ws, { cycle: s.november });
    await makeTransaction(s.ws, { cycle: s.november, ...comer, type: 'income' });
    await makeTransaction(s.ws, { cycle: s.november, ...comer, deleted: true });

    expect(await budgets(s.november)).toEqual({ 'Comer fora': [60000, false, 500] });
  });

  it('um limite por categoria e ciclo, contando o padrão; sem valor negativo', async () => {
    const s = await setup();
    await setLimit(s, s.comer, 60000);
    await setLimit(s, s.comer, 60000, s.november);
    const taken = { code: '23505', constraint: 'budgets_once' };

    await expect(asOwner(INSERT, [s.ws.id, s.comer.id, null, 1])).rejects.toMatchObject(taken);
    await expect(asOwner(INSERT, [s.ws.id, s.comer.id, s.november.id, 1])).rejects.toMatchObject(
      taken,
    );
    await expect(asOwner(INSERT, [s.ws.id, s.uber.id, null, -1])).rejects.toMatchObject({
      code: '23514',
    });
  });

  it('recusa categoria ou ciclo de outro espaço', async () => {
    const s = await setup();
    const other = await makeWorkspace(await makeUser());
    const category = await makeCategory(other);
    const cycle = await makeCycle(other, { start_date: '2026-11-05', end_date: '2026-12-04' });

    await expect(asOwner(INSERT, [s.ws.id, category.id, null, 1])).rejects.toMatchObject({
      code: '23503',
    });
    await expect(asOwner(INSERT, [s.ws.id, s.comer.id, cycle.id, 1])).rejects.toMatchObject({
      code: '23503',
    });
  });

  it('RLS: editor grava, viewer só lê, e quem é de fora não vê nada', async () => {
    const s = await setup();
    await setLimit(s, s.comer, 60000);
    await makeTransaction(s.ws, {
      cycle: s.november,
      category_id: s.comer.id,
      amount_cents: 700,
    });
    const viewer = await makeUser();
    await addMember(s.ws, viewer, 'viewer');
    const bruno = await makeUser();
    await makeWorkspace(bruno);
    const update = 'UPDATE budgets SET amount_cents = amount_cents';
    const read = `SELECT limit_cents::int AS "limit", spent_cents::int AS spent
                    FROM cycle_budgets WHERE cycle_id = $1`;
    const visible = [{ limit: 60000, spent: 700 }];

    await asAppUser(s.ana.id, async (c) => {
      expect((await c.query(read, [s.november.id])).rows).toEqual(visible);
      expect((await c.query(update)).rowCount).toBe(1);
      expect((await c.query(INSERT, [s.ws.id, s.uber.id, null, 1])).rowCount).toBe(1);
    });
    await asAppUser(viewer.id, async (c) => {
      expect((await c.query(read, [s.november.id])).rows).toEqual(visible);
      expect((await c.query(update)).rowCount).toBe(0);
      await expect(c.query(INSERT, [s.ws.id, s.uber.id, null, 1])).rejects.toMatchObject({
        code: '42501',
      });
    });
    await asAppUser(bruno.id, async (c) => {
      expect((await c.query('SELECT 1 FROM budgets')).rowCount).toBe(0);
      expect((await c.query('SELECT 1 FROM cycle_budgets')).rowCount).toBe(0);
      expect((await c.query(update)).rowCount).toBe(0);
      await expect(c.query(INSERT, [s.ws.id, s.uber.id, null, 1])).rejects.toMatchObject({
        code: '42501',
      });
    });
  });

  it('ciclo fechado: o limite dele não muda, e o padrão continua editável', async () => {
    const s = await setup('closed');
    await setLimit(s, s.comer, 60000);
    await setLimit(s, s.comer, 80000, s.november);
    const closed = { code: 'P0001', message: 'CYCLE_CLOSED' };
    const ofCycle = 'WHERE cycle_id IS NOT NULL';

    await expect(asOwner(INSERT, [s.ws.id, s.uber.id, s.november.id, 1])).rejects.toMatchObject(
      closed,
    );
    await expect(asOwner(`UPDATE budgets SET amount_cents = 1 ${ofCycle}`)).rejects.toMatchObject(
      closed,
    );
    await expect(asOwner(`DELETE FROM budgets ${ofCycle}`)).rejects.toMatchObject(closed);

    await asOwner('UPDATE budgets SET amount_cents = 70000 WHERE cycle_id IS NULL');
    await asOwner(INSERT, [s.ws.id, s.uber.id, null, 5000]);
    expect(await budgets(s.november)).toEqual({ 'Comer fora': [80000, true, 0] });
    expect(await budgets(s.december)).toEqual({
      'Comer fora': [70000, false, 0],
      Uber: [5000, false, 0],
    });
  });
});
