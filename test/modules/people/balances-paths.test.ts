import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import {
  makeCycle,
  makePerson,
  makeRegisteredUser,
  makeTransaction,
  type TestCycle,
} from '../../helpers/factories.js';

interface Fields {
  owed_cents: number;
  i_owe_cents: number;
  settled_cents: number;
  carried_in_cents: number;
  carried_out_cents: number;
  balance_cents: number;
  agreed_cents: number | null;
  forecast_in_cents: number;
  pending_cents: number;
}

interface Balances {
  total_balance_cents: number;
  cycles: (Fields & { cycle_id: string })[];
  detail?: {
    shares: { share_cents: number }[];
    settlements: { amount_cents: number }[];
    paid_by_person: { transaction_id: string; my_amount_cents: number }[];
    carryovers: { direction: string; cycle: { id: string; label: string }; amount_cents: number }[];
  };
}

type Item = Fields & { person_id: string; previous_balance_cents: number };

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

describe('de onde vem o saldo da pessoa: extrato e people-balances (BE-115)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /** A Laís deve R$ 2.300,00 em nov-26, pagou R$ 1.400,00 e tem R$ 500,00 novos em dez-26. */
  const setup = async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const nov = await makeCycle(ws, {
      start_date: '2026-11-05',
      end_date: '2026-12-04',
      status: 'open',
      label: 'nov-26',
    });
    const dec = await makeCycle(ws, {
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      label: 'dez-26',
    });
    const lais = await makePerson(ws, { name: 'Laís' });
    await transaction(ws, nov, lais.id, 230000);
    await transaction(ws, dec, lais.id, 50000);
    const s = { ana, ws, nov, dec, lais };
    await receive(s, nov, 140000);
    return s;
  };
  type Setup = Awaited<ReturnType<typeof setup>>;

  /** Lançamento de `amount` com `share` para a pessoa; com `paidBy`, foi ela quem pagou. */
  const transaction = async (
    ws: { id: string },
    cycle: TestCycle,
    personId: string,
    share: number,
    paid?: { amount: number },
  ) => {
    const t = await makeTransaction(ws, { cycle, amount_cents: paid?.amount ?? share });
    if (paid) {
      await asOwner(
        `UPDATE transactions SET paid_by_person_id = $2, account_id = NULL, settled_at = now()
          WHERE id = $1`,
        [t.id, personId],
      );
    }
    await asOwner(
      `INSERT INTO transaction_shares (workspace_id, transaction_id, person_id, amount_cents)
       VALUES ($1, $2, $3, $4)`,
      [ws.id, t.id, personId, share],
    );
    return t;
  };

  const call = async (
    s: Pick<Setup, 'ana' | 'ws'>,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    payload?: object,
  ) => {
    const res = await app.inject({
      method,
      url: `/v1/workspaces/${s.ws.id}${path}`,
      headers: await login(s.ana),
      ...(payload ? { payload } : {}),
    });
    expect(res.statusCode, res.body).toBeLessThan(300);
    return res;
  };

  const receive = (s: Pick<Setup, 'ana' | 'ws' | 'lais'>, cycle: { id: string }, cents: number) =>
    call(s, 'POST', '/settlements', {
      person_id: s.lais.id,
      cycle_id: cycle.id,
      amount_cents: cents,
    });

  const close = (s: Setup, cycle: { id: string }) => call(s, 'POST', `/cycles/${cycle.id}/close`);

  const agree = (s: Setup, cycle: { id: string }, cents: number) =>
    call(s, 'PUT', `/cycles/${cycle.id}/people/${s.lais.id}/agreement`, { amount_cents: cents });

  const checkSum = (f: Fields) =>
    expect(
      f.owed_cents - f.i_owe_cents - f.settled_cents + f.carried_in_cents - f.carried_out_cents,
    ).toBe(f.balance_cents);

  const statement = async (s: Setup, query = '') => {
    const body = (await call(s, 'GET', `/people/${s.lais.id}/balances${query}`)).json<Balances>();
    body.cycles.forEach(checkSum);
    return body;
  };

  const people = async (s: Setup, cycle: { id: string }) => {
    const { items } = (await call(s, 'GET', `/cycles/${cycle.id}/people-balances`)).json<{
      items: Item[];
    }>();
    items.forEach(checkSum);
    return items;
  };

  it('extrato com nov-26 fechado: os dois ciclos aparecem e o total não muda', async () => {
    const s = await setup();
    const before = await statement(s);
    expect(before.total_balance_cents).toBe(140000);

    await close(s, s.nov);

    const after = await statement(s);
    expect(after.total_balance_cents).toBe(140000);
    const nothing = { i_owe_cents: 0, agreed_cents: null, forecast_in_cents: 0, deferred_cents: 0 };
    expect(after.cycles).toEqual([
      {
        cycle_id: s.dec.id,
        label: 'dez-26',
        reference_month: '2026-12-01',
        status: 'planned',
        ...nothing,
        owed_cents: 50000,
        settled_cents: 0,
        received_cents: 0,
        paid_cents: 0,
        carried_in_cents: 90000,
        carried_out_cents: 0,
        balance_cents: 140000,
        pending_cents: 140000,
      },
      {
        cycle_id: s.nov.id,
        label: 'nov-26',
        reference_month: '2026-11-01',
        status: 'closed',
        ...nothing,
        owed_cents: 230000,
        settled_cents: 140000,
        received_cents: 140000,
        paid_cents: 0,
        carried_in_cents: 0,
        carried_out_cents: 90000,
        balance_cents: 0,
        pending_cents: 0,
      },
    ]);
  });

  it('o detalhe soma o mesmo que os totais, com o que ela pagou e as transferências', async () => {
    const s = await setup();
    const market = await transaction(s.ws, s.dec, s.lais.id, 10000, { amount: 30000 });
    const jan = await makeCycle(s.ws, {
      start_date: '2027-01-05',
      end_date: '2027-02-04',
      label: 'jan-27',
    });
    await close(s, s.nov);
    await receive(s, s.dec, 5000);
    await close(s, s.dec);

    const { detail, cycles } = await statement(s, `?cycle_id=${s.dec.id}`);
    const dec = cycles.find((c) => c.cycle_id === s.dec.id)!;
    expect(dec).toMatchObject({ i_owe_cents: 20000, balance_cents: 0 });
    expect(detail!.paid_by_person).toEqual([
      expect.objectContaining({
        transaction_id: market.id,
        amount_cents: 30000,
        my_amount_cents: 20000,
      }),
    ]);
    expect(detail!.carryovers).toEqual([
      { direction: 'in', cycle: { id: s.nov.id, label: 'nov-26' }, amount_cents: 90000 },
      { direction: 'out', cycle: { id: jan.id, label: 'jan-27' }, amount_cents: 115000 },
    ]);
    expect(sum(detail!.shares.map((x) => x.share_cents))).toBe(dec.owed_cents);
    expect(sum(detail!.settlements.map((x) => x.amount_cents))).toBe(dec.settled_cents);
    expect(sum(detail!.paid_by_person.map((x) => x.my_amount_cents))).toBe(dec.i_owe_cents);
    expect(dec).toMatchObject({ carried_in_cents: 90000, carried_out_cents: 115000 });
  });

  it('previous_balance_cents depois da transferência é 0', async () => {
    const s = await setup();
    expect((await people(s, s.dec))[0]).toMatchObject({
      balance_cents: 50000,
      previous_balance_cents: 90000,
    });

    await close(s, s.nov);

    expect((await people(s, s.dec))[0]).toMatchObject({
      owed_cents: 50000,
      carried_in_cents: 90000,
      balance_cents: 140000,
      pending_cents: 140000,
      previous_balance_cents: 0,
    });
  });

  it('pessoa só com previsão aparece no ciclo seguinte, nas duas leituras', async () => {
    const s = await setup();
    const jan = await makeCycle(s.ws, { start_date: '2027-01-05', end_date: '2027-02-04' });
    await agree(s, s.dec, 20000);

    expect(await people(s, jan)).toEqual([
      expect.objectContaining({
        person_id: s.lais.id,
        balance_cents: 0,
        forecast_in_cents: 30000,
        pending_cents: 30000,
      }),
    ]);
    const { cycles, total_balance_cents } = await statement(s);
    expect(total_balance_cents).toBe(140000);
    expect(cycles.map((c) => [c.cycle_id, c.agreed_cents, c.pending_cents])).toEqual([
      [jan.id, null, 30000],
      [s.dec.id, 20000, 20000],
      [s.nov.id, null, 90000],
    ]);
  });

  it('combinado aparece mesmo para quem só tem saldo anterior', async () => {
    const s = await setup();
    const jan = await makeCycle(s.ws, { start_date: '2027-01-05', end_date: '2027-02-04' });
    await agree(s, jan, 7000);

    expect((await people(s, jan))[0]).toMatchObject({
      agreed_cents: 7000,
      pending_cents: 0,
      previous_balance_cents: 140000,
    });
  });

  it('pessoa arquivada com saldo transferido continua aparecendo; o saldo em aberto não muda', async () => {
    const s = await setup();
    const preview = async () =>
      (await call(s, 'DELETE', `/people/${s.lais.id}?dry_run=true`)).json<{
        open_balance_cents: number;
      }>().open_balance_cents;
    expect(await preview()).toBe(140000);
    await close(s, s.nov);
    expect(await preview()).toBe(140000);
    await call(s, 'DELETE', `/people/${s.lais.id}`);

    expect((await people(s, s.dec)).map((i) => i.person_id)).toEqual([s.lais.id]);
    expect(await people(s, s.nov)).toHaveLength(1);
    expect((await statement(s)).cycles).toHaveLength(2);
  });
});
