import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asAppUser, asOwner, resetDb } from '../../helpers/db.js';
import {
  makeAccount,
  makeCycle,
  makeRegisteredUser,
  makeTransaction,
} from '../../helpers/factories.js';

interface Statement {
  amount_cents: number;
  settled_at: string | null;
  settled_amount_cents: number | null;
  pending_cents: number;
  status: string;
}

describe('fatura paga em parte ou com compra depois do pagamento (BE-116)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /** Fatura do Nubank em dez-26 com uma compra de `amount` (nenhuma, se `null`). */
  const setup = async (amount: number | null = 10000) => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const cycle = await makeCycle(ws, {
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      status: 'open',
    });
    const card = await makeAccount(ws, { name: 'Nubank', kind: 'credit_card' });
    const { rows } = await asOwner<{ id: string }>(
      `INSERT INTO account_statements (workspace_id, account_id, cycle_id)
       VALUES ($1, $2, $3) RETURNING id`,
      [ws.id, card.id, cycle.id],
    );
    const s = { ana, ws, cycle, card, id: rows[0]!.id };
    if (amount !== null) await buy(s, amount);
    return s;
  };
  type Setup = Awaited<ReturnType<typeof setup>>;

  const buy = (s: Pick<Setup, 'ws' | 'cycle' | 'card'>, amount: number) =>
    makeTransaction(s.ws, { cycle: s.cycle, account_id: s.card.id, amount_cents: amount });

  const call = async <T>(
    s: Setup,
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    payload?: object,
  ) => {
    const res = await app.inject({
      method,
      url: `/v1/workspaces/${s.ws.id}${path}`,
      headers: await login(s.ana),
      ...(payload ? { payload } : {}),
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json<T>();
  };

  const settle = (s: Setup, settled_amount_cents?: number) =>
    call<Statement>(
      s,
      'POST',
      `/statements/${s.id}/settle`,
      settled_amount_cents === undefined ? undefined : { settled_amount_cents },
    );

  /** O que falta e a situação, conferindo que lista de faturas, checklist e resumo concordam. */
  const state = async (s: Setup) => {
    const path = `/cycles/${s.cycle.id}`;
    const { items } = await call<{ items: Statement[] }>(s, 'GET', `${path}/statements`);
    const { expenses } = await call<{ expenses: (Statement & { is_settled: boolean })[] }>(
      s,
      'GET',
      `${path}/checklist`,
    );
    const { pending_expense_cents } = await call<{ pending_expense_cents: number }>(
      s,
      'GET',
      `${path}/summary`,
    );
    const { amount_cents, settled_amount_cents, pending_cents, status } = items[0]!;
    expect(expenses).toEqual([
      expect.objectContaining({
        amount_cents,
        settled_amount_cents,
        pending_cents,
        status,
        is_settled: status === 'paid',
      }),
    ]);
    expect(pending_expense_cents).toBe(pending_cents);
    return [status, pending_cents];
  };

  it('pagamento parcial: R$ 100,00 com R$ 40,00 pagos, faltam R$ 60,00', async () => {
    const s = await setup();
    expect(await state(s)).toEqual(['open', 10000]);

    expect(await settle(s, 4000)).toMatchObject({
      amount_cents: 10000,
      settled_amount_cents: 4000,
      pending_cents: 6000,
      status: 'partial',
    });

    expect(await state(s)).toEqual(['partial', 6000]);
  });

  it('compra depois de pagar: R$ 150,00 com R$ 100,00 pagos, faltam R$ 50,00', async () => {
    const s = await setup();
    await settle(s);
    expect(await state(s)).toEqual(['paid', 0]);

    await buy(s, 5000);

    expect(await state(s)).toEqual(['partial', 5000]);
  });

  it('com valor substitui o total pago; sem corpo completa; quitada, não muda mais', async () => {
    const s = await setup();
    await settle(s, 4000);

    expect(await settle(s, 7000)).toMatchObject({
      settled_amount_cents: 7000,
      pending_cents: 3000,
    });
    const paid = await settle(s);
    expect(paid).toMatchObject({ settled_amount_cents: 10000, pending_cents: 0, status: 'paid' });

    expect(await settle(s)).toEqual(paid);
    expect(await settle(s, 1)).toEqual(paid);
  });

  it('desfazer apaga o pagamento inteiro', async () => {
    const s = await setup();
    await settle(s, 4000);

    expect(await call(s, 'DELETE', `/statements/${s.id}/settle`)).toMatchObject({
      settled_at: null,
      settled_amount_cents: null,
      pending_cents: 10000,
      status: 'open',
    });
  });

  it('estorno que deixa a fatura menor que o pago: falta 0, sem crédito', async () => {
    const s = await setup();
    await settle(s);
    await buy(s, -3000);
    expect(await state(s)).toEqual(['paid', 0]);

    // O pago a mais cobre uma compra nova até o valor já pago.
    await buy(s, 4000);
    expect(await state(s)).toEqual(['partial', 1000]);
  });

  it('fatura zerada e fatura negativa: contam como antes sem pagamento, e quitam com ele', async () => {
    const empty = await setup(null);
    expect(await state(empty)).toEqual(['open', 0]);
    expect(await settle(empty)).toMatchObject({ settled_amount_cents: 0, status: 'paid' });
    expect(await state(empty)).toEqual(['paid', 0]);

    const negative = await setup(-3000);
    expect(await state(negative)).toEqual(['open', -3000]);
    expect(await settle(negative)).toMatchObject({ settled_amount_cents: -3000, status: 'paid' });
    expect(await state(negative)).toEqual(['paid', 0]);
  });

  it('pagamento antigo sem valor gravado conta como quitado', async () => {
    const s = await setup();
    await asOwner('UPDATE account_statements SET settled_at = now()');
    expect(await state(s)).toEqual(['paid', 0]);
  });

  it('lançamentos do cartão seguem a fatura, na lista e no pending_only', async () => {
    const s = await setup();
    const pending = async () => {
      const list = await call<{ items: { is_settled: boolean }[]; totals: { count: number } }>(
        s,
        'GET',
        `/transactions?cycle_id=${s.cycle.id}&pending_only=true`,
      );
      const all = await call<{ items: { is_settled: boolean }[] }>(
        s,
        'GET',
        `/transactions?cycle_id=${s.cycle.id}`,
      );
      expect(all.items.filter((i) => !i.is_settled)).toHaveLength(list.items.length);
      return list.items.length;
    };
    expect(await pending()).toBe(1);
    await settle(s, 4000);
    expect(await pending()).toBe(1);
    await settle(s);
    expect(await pending()).toBe(0);
    await buy(s, 5000);
    expect(await pending()).toBe(2);
  });

  it('fechar o ciclo mostra só o que falta, e não o valor cheio (BE-117: em carryovers)', async () => {
    const s = await setup();
    await settle(s, 4000);

    const body = await call<{ pending_items: object[]; carryovers: object[] }>(
      s,
      'POST',
      `/cycles/${s.cycle.id}/close?dry_run=true`,
    );

    expect(body.pending_items).toEqual([]);
    expect(body.carryovers).toEqual([
      expect.objectContaining({ kind: 'statement', account_id: s.card.id, amount_cents: 6000 }),
    ]);
  });

  it('dois pagamentos simultâneos: o segundo vê o primeiro, e a fatura fica quitada', async () => {
    const s = await setup();
    const bodies = await Promise.all([settle(s), settle(s)]);
    expect(bodies[0]).toEqual(bodies[1]);
    expect(bodies[0].status).toBe('paid');
  });

  it('statement_totals respeita o isolamento entre espaços', async () => {
    const s = await setup();
    const bia = await makeRegisteredUser();
    const query = 'SELECT id FROM statement_totals';
    await asAppUser(s.ana.id, async (c) => {
      expect((await c.query(query)).rows).toEqual([{ id: s.id }]);
    });
    await asAppUser(bia.id, async (c) => {
      expect((await c.query(query)).rows).toEqual([]);
    });
  });
});
