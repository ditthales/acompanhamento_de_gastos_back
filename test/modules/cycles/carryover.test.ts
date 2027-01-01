import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, asOwnerUnguarded, resetDb } from '../../helpers/db.js';
import {
  makeCycle,
  makePerson,
  makeRegisteredUser,
  makeTransaction,
  type TestCycle,
} from '../../helpers/factories.js';

interface Carryover {
  kind: string;
  person_id: string;
  label: string;
  amount_cents: number;
  to_cycle: { id: string; label: string } | null;
}

interface Closed {
  cycle: { id: string; status: string };
  pending_items: unknown[];
  carryovers: Carryover[];
}

interface ErrorBody {
  error: { code: string; details?: { issue: string; cycle_id?: string }[] };
}

describe('passagem do saldo das pessoas entre ciclos (BE-113)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /** nov-26 aberto e a Laís, que ficou devendo R$ 900,00 nele. */
  const setup = async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const nov = await makeCycle(ws, {
      start_date: '2026-11-05',
      end_date: '2026-12-04',
      status: 'open',
      label: 'nov-26',
    });
    const lais = await makePerson(ws, { name: 'Laís' });
    await owe(ws, nov, lais.id, 230000);
    await settle(ws, nov, lais.id, 140000);
    return { ana, ws, nov, lais };
  };
  type Setup = Awaited<ReturnType<typeof setup>>;

  /** A pessoa passa a me dever `cents` no ciclo. */
  const owe = async (ws: { id: string }, cycle: TestCycle, personId: string, cents: number) => {
    const t = await makeTransaction(ws, { cycle, amount_cents: cents });
    await asOwnerUnguarded(
      `INSERT INTO transaction_shares (workspace_id, transaction_id, person_id, amount_cents)
       VALUES ($1, $2, $3, $4)`,
      [ws.id, t.id, personId, cents],
    );
  };

  const settle = (ws: { id: string }, cycle: TestCycle, personId: string, cents: number) =>
    asOwnerUnguarded(
      `INSERT INTO settlements (workspace_id, person_id, cycle_id, amount_cents, settled_on)
       VALUES ($1, $2, $3, $4, '2026-12-01')`,
      [ws.id, personId, cycle.id, cents],
    );

  const makeDec = (s: Setup) =>
    makeCycle(s.ws, { start_date: '2026-12-05', end_date: '2027-01-04', label: 'dez-26' });
  const makeJan = (s: Setup) =>
    makeCycle(s.ws, { start_date: '2027-01-05', end_date: '2027-02-04', label: 'jan-27' });

  const post = async (s: Setup, path: string, payload?: object) =>
    app.inject({
      method: 'POST',
      url: `/v1/workspaces/${s.ws.id}/cycles${path}`,
      headers: await login(s.ana),
      ...(payload ? { payload } : {}),
    });

  const close = async (s: Setup, cycle: { id: string }, query = '') => {
    const res = await post(s, `/${cycle.id}/close${query}`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json<Closed>();
  };

  /** Saldo da pessoa em cada ciclo, na ordem dos meses, sem os zerados. */
  const balances = async (personId: string) =>
    (
      await asOwner<{ cycle_id: string; balance: number }>(
        `SELECT b.cycle_id, b.balance_cents::int AS balance
           FROM person_cycle_balances b JOIN cycles c ON c.id = b.cycle_id
          WHERE b.person_id = $1 AND b.balance_cents <> 0 ORDER BY c.reference_month`,
        [personId],
      )
    ).rows.map((r) => [r.cycle_id, r.balance]);

  const carryovers = async () =>
    (
      await asOwner<{ from: string; to: string; cents: number }>(
        `SELECT k.from_cycle_id AS from, k.to_cycle_id AS to, k.amount_cents::int AS cents
           FROM balance_carryovers k JOIN cycles c ON c.id = k.from_cycle_id
          ORDER BY c.reference_month`,
      )
    ).rows;

  it('fechar com destino: o resto passa e o total da pessoa não muda', async () => {
    const s = await setup();
    const dec = await makeDec(s);
    await owe(s.ws, dec, s.lais.id, 50000);

    const body = await close(s, s.nov);

    expect(body).toMatchObject({
      cycle: { id: s.nov.id, status: 'closed' },
      carryovers: [
        {
          kind: 'person',
          person_id: s.lais.id,
          label: 'Laís',
          amount_cents: 90000,
          to_cycle: { id: dec.id, label: 'dez-26' },
        },
      ],
    });
    expect(await balances(s.lais.id)).toEqual([[dec.id, 140000]]);
    const checklist = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${s.ws.id}/cycles/${dec.id}/checklist?type=income`,
      headers: await login(s.ana),
    });
    expect(checklist.json<{ incomes: object[] }>().incomes).toEqual([
      expect.objectContaining({ item_id: s.lais.id, pending_cents: 140000 }),
    ]);

    // Fechar de novo é idempotente e conta o que já passou.
    expect((await close(s, s.nov)).carryovers).toEqual(body.carryovers);
    expect(await carryovers()).toHaveLength(1);
  });

  it('fechar sem destino: o saldo fica e passa quando o próximo ciclo é criado', async () => {
    const s = await setup();

    const body = await close(s, s.nov);
    expect(body.carryovers).toEqual([
      expect.objectContaining({ amount_cents: 90000, to_cycle: null }),
    ]);
    expect(await carryovers()).toEqual([]);
    expect((await close(s, s.nov)).carryovers).toEqual(body.carryovers);

    const res = await post(s, '', { reference_month: '2026-12-01' });
    expect(res.statusCode).toBe(201);
    const created = res.json<{ cycle: { id: string }; generated: { carryovers: number } }>();
    expect(created.generated.carryovers).toBe(1);
    expect(await balances(s.lais.id)).toEqual([[created.cycle.id, 90000]]);

    // O seguinte não recebe de novo o que já passou.
    const jan = await post(s, '', { reference_month: '2027-01-01' });
    expect(jan.json<{ generated: { carryovers: number } }>().generated.carryovers).toBe(0);
  });

  it('dry_run mostra o que passaria e não grava', async () => {
    const s = await setup();
    const dec = await makeDec(s);

    const body = await close(s, s.nov, '?dry_run=true');

    expect(body.cycle.status).toBe('open');
    expect(body.pending_items).toEqual([expect.objectContaining({ item_kind: 'transaction' })]);
    expect(body.carryovers).toEqual([
      expect.objectContaining({
        amount_cents: 90000,
        to_cycle: { id: dec.id, label: 'dez-26' },
      }),
    ]);
    expect(await carryovers()).toEqual([]);
  });

  it('saldo negativo passa com o sinal, e quem está zerado não passa', async () => {
    const s = await setup();
    const dec = await makeDec(s);
    const mae = await makePerson(s.ws, { name: 'Mãe' });
    await settle(s.ws, s.nov, mae.id, 3000);
    await settle(s.ws, s.nov, s.lais.id, 90000);

    const body = await close(s, s.nov);

    expect(body.carryovers.map((c) => [c.label, c.amount_cents])).toEqual([['Mãe', -3000]]);
    expect(await balances(mae.id)).toEqual([[dec.id, -3000]]);
    expect(await balances(s.lais.id)).toEqual([]);
  });

  it('cadeia de três ciclos: o resto do primeiro chega ao terceiro uma vez só', async () => {
    const s = await setup();
    const dec = await makeDec(s);
    const jan = await makeJan(s);
    await owe(s.ws, dec, s.lais.id, 50000);

    await close(s, s.nov);
    await close(s, dec);

    expect(await carryovers()).toEqual([
      { from: s.nov.id, to: dec.id, cents: 90000 },
      { from: dec.id, to: jan.id, cents: 140000 },
    ]);
    expect(await balances(s.lais.id)).toEqual([[jan.id, 140000]]);
  });

  it('o destino pula um ciclo já fechado', async () => {
    const s = await setup();
    const dec = await makeDec(s);
    const jan = await makeJan(s);
    await close(s, dec);

    await close(s, s.nov);

    expect(await balances(s.lais.id)).toEqual([[jan.id, 90000]]);
  });

  it('reabrir desfaz a passagem; fechar de novo recalcula e deixa uma só', async () => {
    const s = await setup();
    const dec = await makeDec(s);
    await close(s, s.nov);

    expect((await post(s, `/${s.nov.id}/reopen`)).statusCode).toBe(200);
    expect(await balances(s.lais.id)).toEqual([[s.nov.id, 90000]]);

    await settle(s.ws, s.nov, s.lais.id, 20000);
    await close(s, s.nov);
    expect(await carryovers()).toEqual([{ from: s.nov.id, to: dec.id, cents: 70000 }]);
  });

  it('reabrir com o destino fechado: 422 com o ciclo, e nada muda', async () => {
    const s = await setup();
    const dec = await makeDec(s);
    const jan = await makeJan(s);
    await close(s, s.nov);
    await close(s, dec);

    const res = await post(s, `/${s.nov.id}/reopen`);

    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error).toMatchObject({
      code: 'BUSINESS_RULE',
      details: [{ issue: 'carryover_in_closed_cycle', cycle_id: dec.id }],
    });
    expect(await carryovers()).toHaveLength(2);
    expect(await balances(s.lais.id)).toEqual([[jan.id, 90000]]);

    // Na ordem certa, funciona.
    expect((await post(s, `/${dec.id}/reopen`)).statusCode).toBe(200);
    expect((await post(s, `/${s.nov.id}/reopen`)).statusCode).toBe(200);
    expect(await balances(s.lais.id)).toEqual([[s.nov.id, 90000]]);
  });

  it('close_current ao abrir outro ciclo passa os saldos', async () => {
    const s = await setup();
    const dec = await makeDec(s);

    const res = await post(s, `/${dec.id}/open`, { close_current: true });

    expect(res.statusCode).toBe(200);
    expect(await balances(s.lais.id)).toEqual([[dec.id, 90000]]);
  });

  it('close_current ao criar: vai para o ciclo novo, e não para um mais à frente', async () => {
    const s = await setup();
    await makeJan(s);

    const res = await post(s, '', {
      reference_month: '2026-12-01',
      status: 'open',
      close_current: true,
    });

    expect(res.statusCode, res.body).toBe(201);
    const { cycle, generated } = res.json<{
      cycle: { id: string };
      generated: { carryovers: number };
    }>();
    expect(generated.carryovers).toBe(1);
    expect(await balances(s.lais.id)).toEqual([[cycle.id, 90000]]);
  });

  it('ciclo criado antes de um já fechado não recebe nada', async () => {
    const s = await setup();
    const jan = await makeJan(s);
    await close(s, jan);
    await close(s, s.nov);

    const res = await post(s, '', { reference_month: '2026-12-01' });

    expect(res.json<{ generated: { carryovers: number } }>().generated.carryovers).toBe(0);
    expect(await balances(s.lais.id)).toEqual([[s.nov.id, 90000]]);
  });

  it('ciclos de outro workspace não são destino', async () => {
    const s = await setup();
    const bia = await makeRegisteredUser();
    await makeCycle({ id: bia.workspaceId }, { start_date: '2026-12-05', end_date: '2027-01-04' });

    expect((await close(s, s.nov)).carryovers[0]!.to_cycle).toBeNull();
  });

  it('duas chamadas simultâneas de close: uma transferência', async () => {
    const s = await setup();
    const dec = await makeDec(s);

    const bodies = await Promise.all([close(s, s.nov), close(s, s.nov)]);

    for (const b of bodies) expect(b.carryovers).toHaveLength(1);
    expect(await carryovers()).toEqual([{ from: s.nov.id, to: dec.id, cents: 90000 }]);
  });

  it('fechar e criar o seguinte ao mesmo tempo: o saldo não fica para trás', async () => {
    const s = await setup();

    const [, res] = await Promise.all([
      close(s, s.nov),
      post(s, '', { reference_month: '2026-12-01' }),
    ]);

    expect(res.statusCode).toBe(201);
    expect(await balances(s.lais.id)).toEqual([[res.json<Closed>().cycle.id, 90000]]);
  });
});
