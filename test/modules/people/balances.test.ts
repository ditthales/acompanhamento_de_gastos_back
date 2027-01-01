import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, asOwnerUnguarded, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeAccount,
  makeCycle,
  makePerson,
  makeRecurringTemplate,
  makeRegisteredUser,
  makeTransaction,
  makeUser,
} from '../../helpers/factories.js';

interface CycleBalance {
  cycle_id: string;
  label: string;
  reference_month: string;
  status: string;
  owed_cents: number;
  settled_cents: number;
  balance_cents: number;
}

interface Balances {
  person: { id: string; name: string };
  total_balance_cents: number;
  cycles: CycleBalance[];
  detail?: {
    cycle_id: string;
    shares: {
      transaction_id: string;
      description: string;
      occurred_on: string;
      amount_cents: number;
      share_cents: number;
      installment_number: number | null;
      installments_count: number | null;
    }[];
    settlements: { id: string; amount_cents: number; person_name: string }[];
  };
}

interface ErrorBody {
  error: { code: string };
}

describe('GET {ws}/people/{id}/balances (BE-103)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /** Out-26 (fechado), nov-26 (fechado), dez-26 (aberto). Parceira, Mãe. */
  const setup = async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const oct = await makeCycle(ws, {
      start_date: '2026-10-05',
      end_date: '2026-11-04',
      status: 'closed',
      label: 'out-nov-26',
    });
    const nov = await makeCycle(ws, {
      start_date: '2026-11-05',
      end_date: '2026-12-04',
      status: 'closed',
      label: 'nov-dez-26',
    });
    const dec = await makeCycle(ws, {
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      status: 'open',
      label: 'dez-26-jan-27',
    });
    const parceira = await makePerson(ws, { name: 'Parceira' });
    const mae = await makePerson(ws, { name: 'Mãe' });
    return { ana, ws, oct, nov, dec, parceira, mae };
  };

  /** Lançamento no ciclo com a parte da pessoa. */
  const owe = async (
    ws: { id: string },
    cycle: { id: string; start_date: string },
    personId: string,
    share: number,
    opts: { amount?: number; description?: string; deleted?: boolean } = {},
  ) => {
    const t = await makeTransaction(ws, {
      cycle,
      amount_cents: opts.amount ?? share * 2,
      description: opts.description ?? 'Compra',
      deleted: opts.deleted ?? false,
    });
    await asOwnerUnguarded(
      `INSERT INTO transaction_shares (workspace_id, transaction_id, person_id, amount_cents)
       VALUES ($1, $2, $3, $4)`,
      [ws.id, t.id, personId, share],
    );
    return t;
  };

  const settle = async (
    ws: { id: string },
    cycleId: string,
    personId: string,
    cents: number,
    settledOn = '2026-12-14',
  ) =>
    (
      await asOwnerUnguarded<{ id: string }>(
        `INSERT INTO settlements (workspace_id, person_id, cycle_id, amount_cents, settled_on)
         VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [ws.id, personId, cycleId, cents, settledOn],
      )
    ).rows[0]!.id;

  const get = async (user: { id: string }, wsId: string, personId: string, query = '') =>
    app.inject({
      method: 'GET',
      url: `/v1/workspaces/${wsId}/people/${personId}/balances${query}`,
      headers: await login(user),
    });

  it('pessoa sem nada: cycles vazio e total 0', async () => {
    const { ana, ws, mae } = await setup();
    const res = await get(ana, ws.id, mae.id);
    expect(res.statusCode).toBe(200);
    expect(res.json<Balances>()).toEqual({
      person: { id: mae.id, name: 'Mãe' },
      total_balance_cents: 0,
      cycles: [],
    });
  });

  it('dois ciclos com saldo: do mais recente ao mais antigo, total = soma', async () => {
    const { ana, ws, nov, dec, parceira } = await setup();
    await owe(ws, dec, parceira.id, 68210);
    await settle(ws, dec.id, parceira.id, 20000);
    await owe(ws, nov, parceira.id, 91000);
    await settle(ws, nov.id, parceira.id, 41000, '2026-11-20');

    const body = (await get(ana, ws.id, parceira.id)).json<Balances>();
    expect(body.total_balance_cents).toBe(98210);
    expect(body.cycles).toEqual([
      {
        cycle_id: dec.id,
        label: 'dez-26-jan-27',
        reference_month: '2026-12-01',
        status: 'open',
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
      },
      {
        cycle_id: nov.id,
        label: 'nov-dez-26',
        reference_month: '2026-11-01',
        status: 'closed',
        owed_cents: 91000,
        settled_cents: 41000,
        received_cents: 41000,
        paid_cents: 0,
        balance_cents: 50000,
        i_owe_cents: 0,
        carried_in_cents: 0,
        carried_out_cents: 0,
        agreed_cents: null,
        forecast_in_cents: 0,
        deferred_cents: 0,
        pending_cents: 50000,
      },
    ]);
    expect(body.detail).toBeUndefined();
  });

  it('ciclo com saldo 0 só aparece com include_zero=true; o total não muda', async () => {
    const { ana, ws, oct, dec, parceira } = await setup();
    await owe(ws, oct, parceira.id, 5000);
    await settle(ws, oct.id, parceira.id, 5000, '2026-10-30');
    await owe(ws, dec, parceira.id, 3000);

    const without = (await get(ana, ws.id, parceira.id)).json<Balances>();
    expect(without.cycles.map((c) => c.cycle_id)).toEqual([dec.id]);
    expect(without.total_balance_cents).toBe(3000);

    const withZero = (await get(ana, ws.id, parceira.id, '?include_zero=true')).json<Balances>();
    expect(withZero.cycles.map((c) => [c.cycle_id, c.balance_cents])).toEqual([
      [dec.id, 3000],
      [oct.id, 0],
    ]);
    expect(withZero.total_balance_cents).toBe(3000);
  });

  it('crédito num ciclo abate a dívida de outro no total', async () => {
    const { ana, ws, nov, dec, parceira } = await setup();
    await owe(ws, dec, parceira.id, 10000);
    await settle(ws, nov.id, parceira.id, 4000, '2026-11-20');
    const body = (await get(ana, ws.id, parceira.id)).json<Balances>();
    expect(body.total_balance_cents).toBe(6000);
    expect(body.cycles.map((c) => c.balance_cents)).toEqual([10000, -4000]);
  });

  it('a parte numa prestação traz a parcela e o total do plano (BE-174)', async () => {
    const { ana, ws, dec, parceira } = await setup();
    const headers = await login(ana);
    const card = await makeAccount(ws, { name: 'Inter', kind: 'credit_card', closing_day: 28 });
    const created = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${ws.id}/installment-plans`,
      headers,
      payload: {
        account_id: card.id,
        description: 'Geladeira',
        installment_amount_cents: 30000,
        installments_count: 12,
        first_reference_month: '2026-10-01',
        shares: [{ person_id: parceira.id, amount_cents: 15000 }],
      },
    });
    const { plan } = created.json<{ plan: { id: string } }>();
    const shares = async () =>
      (await get(ana, ws.id, parceira.id, `?cycle_id=${dec.id}`)).json<Balances>().detail!.shares;
    expect(await shares()).toMatchObject([
      {
        description: 'Geladeira',
        share_cents: 15000,
        installment_number: 3,
        installments_count: 12,
      },
    ]);

    await app.inject({
      method: 'PATCH',
      url: `/v1/workspaces/${ws.id}/installment-plans/${plan.id}`,
      headers,
      payload: { installments_count: 10 },
    });

    expect(await shares()).toMatchObject([{ installment_number: 3, installments_count: 10 }]);
  });

  it('diz quais itens vêm de um recorrente, em cada lista (BE-214)', async () => {
    const { ana, ws, dec, parceira } = await setup();
    const names = ['parte', 'receita', 'despesa'] as const;
    for (const recurring of [true, false]) {
      for (const name of names) {
        const income = name === 'receita';
        const description = `${name} ${recurring}`;
        const tx =
          name === 'parte'
            ? await owe(ws, dec, parceira.id, 1000, { description })
            : await makeTransaction(ws, {
                cycle: dec,
                description,
                type: income ? 'income' : 'expense',
                amount_cents: 1000,
              });
        const template = recurring
          ? await makeRecurringTemplate(ws, {
              starts_on_month: '2026-12-01',
              type: income ? 'income' : 'expense',
              archived: name === 'parte',
            })
          : null;
        await asOwner(
          `UPDATE transactions SET recurring_template_id = $2,
                  counterparty_person_id = CASE WHEN $3 THEN $4::uuid END
            WHERE id = $1`,
          [tx.id, template?.id ?? null, name !== 'parte', parceira.id],
        );
      }
    }
    const { detail } = (await get(ana, ws.id, parceira.id, `?cycle_id=${dec.id}`)).json<{
      detail: Record<string, { description: string; is_recurring: boolean }[]>;
    }>();
    const lists = ['shares', 'incomes', 'expenses'];
    lists.forEach((list, i) => {
      expect(
        Object.fromEntries(detail[list]!.map((item) => [item.description, item.is_recurring])),
      ).toEqual({ [`${names[i]} true`]: true, [`${names[i]} false`]: false });
    });
  });

  it('detail do ciclo: partes e acertos; Σ share_cents = owed_cents', async () => {
    const { ana, ws, nov, dec, parceira, mae } = await setup();
    const jantar = await owe(ws, dec, parceira.id, 9600, {
      amount: 24000,
      description: 'Jantar aniversário',
    });
    await owe(ws, dec, parceira.id, 58610, { description: 'Mercado' });
    await owe(ws, dec, mae.id, 1000);
    await owe(ws, nov, parceira.id, 777);
    const s1 = await settle(ws, dec.id, parceira.id, 20000, '2026-12-14');
    const s2 = await settle(ws, dec.id, parceira.id, 1000, '2026-12-20');

    const res = await get(ana, ws.id, parceira.id, `?cycle_id=${dec.id}`);
    expect(res.statusCode).toBe(200);
    const body = res.json<Balances>();
    const detail = body.detail!;
    expect(detail.cycle_id).toBe(dec.id);
    expect(detail.shares).toHaveLength(2);
    expect(detail.shares.find((s) => s.transaction_id === jantar.id)).toEqual({
      transaction_id: jantar.id,
      description: 'Jantar aniversário',
      occurred_on: '2026-12-05',
      amount_cents: 24000,
      share_cents: 9600,
      installment_number: null,
      installments_count: null,
      is_recurring: false,
    });
    const owed = body.cycles.find((c) => c.cycle_id === dec.id)!.owed_cents;
    expect(detail.shares.reduce((sum, s) => sum + s.share_cents, 0)).toBe(owed);
    expect(detail.settlements.map((s) => s.id)).toEqual([s2, s1]);
    expect(detail.settlements[0]!.person_name).toBe('Parceira');
  });

  it('detail de ciclo sem nada da pessoa: listas vazias', async () => {
    const { ana, ws, oct, parceira } = await setup();
    const body = (await get(ana, ws.id, parceira.id, `?cycle_id=${oct.id}`)).json<Balances>();
    expect(body.detail).toEqual({
      cycle_id: oct.id,
      shares: [],
      settlements: [],
      paid_by_person: [],
      incomes: [],
      expenses: [],
      carryovers: [],
    });
  });

  it('lançamento excluído sai do devido e do detalhe', async () => {
    const { ana, ws, dec, parceira } = await setup();
    await owe(ws, dec, parceira.id, 5000);
    await owe(ws, dec, parceira.id, 3000, { deleted: true });
    const body = (await get(ana, ws.id, parceira.id, `?cycle_id=${dec.id}`)).json<Balances>();
    expect(body.cycles[0]!.owed_cents).toBe(5000);
    expect(body.total_balance_cents).toBe(5000);
    expect(body.detail!.shares.map((s) => s.share_cents)).toEqual([5000]);
  });

  it('pessoa arquivada continua com extrato', async () => {
    const { ana, ws, dec } = await setup();
    const pai = await makePerson(ws, { name: 'Pai', archived: true });
    await owe(ws, dec, pai.id, 1500);
    const res = await get(ana, ws.id, pai.id);
    expect(res.statusCode).toBe(200);
    expect(res.json<Balances>().total_balance_cents).toBe(1500);
  });

  it('pessoa ou ciclo inexistentes (ou de outro workspace) → 404', async () => {
    const { ana, ws, parceira } = await setup();
    const other = await setup();
    for (const [personId, query] of [
      [randomUUID(), ''],
      [other.parceira.id, ''],
      [parceira.id, `?cycle_id=${randomUUID()}`],
      [parceira.id, `?cycle_id=${other.dec.id}`],
    ] as const) {
      const res = await get(ana, ws.id, personId, query);
      expect(res.statusCode).toBe(404);
      expect(res.json<ErrorBody>().error.code).toBe('NOT_FOUND');
    }
  });

  it('query inválida → 400', async () => {
    const { ana, ws, parceira } = await setup();
    for (const q of ['?include_zero=sim', '?cycle_id=x', '?extra=1']) {
      expect((await get(ana, ws.id, parceira.id, q)).statusCode, q).toBe(400);
    }
  });

  it('viewer pode ver o extrato', async () => {
    const { ws, parceira } = await setup();
    const viewer = await makeUser();
    await addMember(ws, viewer, 'viewer');
    expect((await get(viewer, ws.id, parceira.id)).statusCode).toBe(200);
  });
});
