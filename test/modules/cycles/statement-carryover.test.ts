import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import {
  makeAccount,
  makeCycle,
  makePerson,
  makeRegisteredUser,
  makeTransaction,
  type TestCycle,
} from '../../helpers/factories.js';

interface Statement {
  id: string;
  account_id: string;
  closing_date: string | null;
  due_date: string | null;
  amount_cents: number;
  pending_cents: number;
  status: string;
  carried_in_cents: number;
  carried_out_cents: number;
}

interface Closed {
  pending_items: { item_id: string; amount_cents: number }[];
  carryovers: object[];
}

interface Base {
  ana: { id: string };
  ws: { id: string };
  card: { id: string };
}

describe('resto da fatura passa para a seguinte (BE-117)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /** nov-26 aberto, dez-26 planejado (se `withDec`) e uma compra de R$ 100,00 no Nubank em nov. */
  const setup = async (withDec = true) => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const nov = await makeCycle(ws, {
      start_date: '2026-11-05',
      end_date: '2026-12-04',
      status: 'open',
      label: 'nov-26',
    });
    const card = await makeAccount(ws, {
      name: 'Nubank',
      kind: 'credit_card',
      closing_day: 3,
      due_day: 10,
    });
    const base = { ana, ws, nov, card };
    await addStatement(base, nov);
    await buy(base, nov, 10000);
    const dec = withDec ? await makeDec(base) : undefined;
    return { ...base, dec: dec! };
  };
  const makeDec = async (s: Pick<Base, 'ws' | 'card'>, statement = true) => {
    const dec = await makeCycle(s.ws, {
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      label: 'dez-26',
    });
    if (statement) await addStatement(s, dec);
    return dec;
  };

  const addStatement = (s: Pick<Base, 'ws' | 'card'>, cycle: TestCycle) =>
    asOwner(
      `INSERT INTO account_statements (workspace_id, account_id, cycle_id) VALUES ($1, $2, $3)`,
      [s.ws.id, s.card.id, cycle.id],
    );

  const buy = (s: Pick<Base, 'ws' | 'card'>, cycle: TestCycle, amount: number) =>
    makeTransaction(s.ws, { cycle, account_id: s.card.id, amount_cents: amount });

  const send = async (s: Base, method: 'GET' | 'POST' | 'DELETE', path: string, payload?: object) =>
    app.inject({
      method,
      url: `/v1/workspaces/${s.ws.id}${path}`,
      headers: await login(s.ana),
      ...(payload ? { payload } : {}),
    });

  const call = async <T>(
    s: Base,
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    payload?: object,
  ) => {
    const res = await send(s, method, path, payload);
    expect(res.statusCode, res.body).toBeLessThan(300);
    return (res.body ? res.json() : undefined) as T;
  };

  const close = (s: Base, cycle: { id: string }, query = '') =>
    call<Closed>(s, 'POST', `/cycles/${cycle.id}/close${query}`);

  /** A fatura do Nubank no ciclo; confere que checklist e resumo dizem o mesmo. */
  const statement = async (s: Base, cycle: { id: string }) => {
    const { items } = await call<{ items: Statement[] }>(
      s,
      'GET',
      `/cycles/${cycle.id}/statements`,
    );
    const { expenses } = await call<{ expenses: (Statement & { item_kind: string })[] }>(
      s,
      'GET',
      `/cycles/${cycle.id}/checklist?type=expense`,
    );
    const summary = await call<{ pending_expense_cents: number }>(
      s,
      'GET',
      `/cycles/${cycle.id}/summary`,
    );
    const found = items[0];
    if (!found) return undefined;
    const { amount_cents, pending_cents, status, carried_in_cents, carried_out_cents } = found;
    const same = { amount_cents, pending_cents, status, carried_in_cents, carried_out_cents };
    expect(expenses.filter((e) => e.item_kind === 'statement')).toEqual([
      expect.objectContaining(same),
    ]);
    expect(summary.pending_expense_cents).toBe(pending_cents);
    return found;
  };

  /** Registra `cents` como total pago; sem valor, paga tudo. */
  const pay = async (s: Base, cycle: { id: string }, cents?: number) =>
    call(
      s,
      'POST',
      `/statements/${(await statement(s, cycle))!.id}/settle`,
      cents === undefined ? undefined : { settled_amount_cents: cents },
    );

  it('o exemplo: R$ 60,00 passam para a seguinte; reabrir desfaz; fechar de novo passa uma vez', async () => {
    const s = await setup();
    await buy(s, s.dec, 5000);
    await pay(s, s.nov, 4000);
    const carryover = {
      kind: 'statement',
      account_id: s.card.id,
      label: 'Nubank',
      amount_cents: 6000,
      to_cycle: { id: s.dec.id, label: 'dez-26' },
    };

    const preview = await close(s, s.nov, '?dry_run=true');
    expect(preview).toMatchObject({ pending_items: [], carryovers: [carryover] });
    expect(await statement(s, s.dec)).toMatchObject({ amount_cents: 5000 });

    for (let i = 0; i < 2; i++) {
      expect((await close(s, s.nov)).carryovers).toEqual([carryover]);
      expect(await statement(s, s.nov)).toMatchObject({
        amount_cents: 10000,
        pending_cents: 0,
        status: 'paid',
        carried_out_cents: 6000,
      });
      expect(await statement(s, s.dec)).toMatchObject({
        amount_cents: 11000,
        pending_cents: 11000,
        status: 'open',
        carried_in_cents: 6000,
      });
      // Fechar de novo o que já está fechado mostra o que passou.
      expect((await close(s, s.nov)).carryovers).toEqual([carryover]);

      await call(s, 'POST', `/cycles/${s.nov.id}/reopen`);
      expect(await statement(s, s.nov)).toMatchObject({ pending_cents: 6000, status: 'partial' });
      expect(await statement(s, s.dec)).toMatchObject({ amount_cents: 5000, carried_in_cents: 0 });
    }
  });

  it('fatura sem pagamento, ou quitada, não passa', async () => {
    const s = await setup();
    const id = (await statement(s, s.nov))!.id;

    const open = await close(s, s.nov);
    expect(open.pending_items).toEqual([
      expect.objectContaining({ item_id: id, amount_cents: 10000 }),
    ]);
    expect(open.carryovers).toEqual([]);
    expect(await statement(s, s.dec)).toMatchObject({ amount_cents: 0 });

    await call(s, 'POST', `/cycles/${s.nov.id}/reopen`);
    await pay(s, s.nov);
    expect(await close(s, s.nov)).toMatchObject({ pending_items: [], carryovers: [] });
  });

  it('o resto passa por dois ciclos, e pagar quita com o que veio de antes', async () => {
    const s = await setup();
    const jan = await makeCycle(s.ws, { start_date: '2027-01-05', end_date: '2027-02-04' });
    await addStatement(s, jan);
    await pay(s, s.nov, 4000);
    await close(s, s.nov);
    await pay(s, s.dec, 1000);
    await close(s, s.dec);

    expect(await statement(s, s.dec)).toMatchObject({
      amount_cents: 6000,
      pending_cents: 0,
      carried_in_cents: 6000,
      carried_out_cents: 5000,
    });
    expect(await statement(s, jan)).toMatchObject({ amount_cents: 5000, pending_cents: 5000 });

    // Reabrir nov exige reabrir dez antes.
    const res = await send(s, 'POST', `/cycles/${s.nov.id}/reopen`);
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({
      error: { details: [{ issue: 'carryover_in_closed_cycle', cycle_id: s.dec.id }] },
    });

    await pay(s, jan);
    expect(await statement(s, jan)).toMatchObject({ pending_cents: 0, status: 'paid' });
  });

  it('cartão arquivado sem fatura no destino: ela é criada, com as datas do cartão', async () => {
    const s = await setup();
    await pay(s, s.nov, 4000);
    // Arquivar apaga a fatura vazia de dez-26.
    await call(s, 'DELETE', `/accounts/${s.card.id}`);
    expect(await statement(s, s.dec)).toBeUndefined();

    await close(s, s.nov);

    expect(await statement(s, s.dec)).toMatchObject({
      account_id: s.card.id,
      amount_cents: 6000,
      closing_date: '2026-12-03',
      due_date: '2026-12-10',
    });
  });

  it('arquivar o cartão não apaga a fatura que só tem o resto da anterior', async () => {
    const s = await setup();
    await pay(s, s.nov, 4000);
    await close(s, s.nov);

    await call(s, 'DELETE', `/accounts/${s.card.id}`);

    expect(await statement(s, s.dec)).toMatchObject({ amount_cents: 6000, status: 'open' });
  });

  it('não é lançamento: fora da lista e dos totais por categoria', async () => {
    const s = await setup();
    await buy(s, s.dec, 5000);
    await pay(s, s.nov, 4000);
    const totals = async (cycle: TestCycle) =>
      (await call<{ total_cents: number }>(s, 'GET', `/cycles/${cycle.id}/category-totals`))
        .total_cents;
    const before = [await totals(s.nov), await totals(s.dec)];

    await close(s, s.nov);

    expect([await totals(s.nov), await totals(s.dec)]).toEqual(before);
    const list = await call<{ totals: { expense_cents: number; count: number } }>(
      s,
      'GET',
      `/transactions?cycle_id=${s.dec.id}&account_id=${s.card.id}`,
    );
    const dec = (await statement(s, s.dec))!;
    expect(list.totals).toMatchObject({
      count: 1,
      expense_cents: dec.amount_cents - dec.carried_in_cents,
    });
  });

  it('prévia com pessoa e fatura juntas: pessoas primeiro', async () => {
    const s = await setup();
    await pay(s, s.nov, 4000);
    const zilda = await makePerson(s.ws, { name: 'Zilda' });
    await asOwner(
      `INSERT INTO settlements (workspace_id, person_id, cycle_id, amount_cents, settled_on)
       VALUES ($1, $2, $3, 3000, '2026-12-01')`,
      [s.ws.id, zilda.id, s.nov.id],
    );

    const { carryovers } = await close(s, s.nov, '?dry_run=true');

    expect(carryovers).toEqual([
      expect.objectContaining({ kind: 'person', person_id: zilda.id, amount_cents: -3000 }),
      expect.objectContaining({ kind: 'statement', account_id: s.card.id, amount_cents: 6000 }),
    ]);
    expect((await close(s, s.nov)).carryovers).toEqual(carryovers);
  });

  it('sem próximo ciclo: passa quando ele é criado, para a fatura que ele já ganha', async () => {
    const s = await setup(false);
    await pay(s, s.nov, 4000);
    expect((await close(s, s.nov)).carryovers).toEqual([
      expect.objectContaining({ kind: 'statement', to_cycle: null }),
    ]);

    const { cycle, generated } = await call<{
      cycle: { id: string };
      generated: { statements: number; carryovers: number };
    }>(s, 'POST', '/cycles', { reference_month: '2026-12-01' });

    expect(generated).toMatchObject({ statements: 1, carryovers: 1 });
    expect(await statement(s, cycle)).toMatchObject({ amount_cents: 6000, carried_in_cents: 6000 });
    expect(await statement(s, s.nov)).toMatchObject({ pending_cents: 0, carried_out_cents: 6000 });
  });

  it('seguinte já paga antes de fechar: volta a ficar paga em parte', async () => {
    const s = await setup();
    await buy(s, s.dec, 5000);
    await pay(s, s.dec);
    await pay(s, s.nov, 4000);

    await close(s, s.nov);

    expect(await statement(s, s.dec)).toMatchObject({
      amount_cents: 11000,
      pending_cents: 6000,
      status: 'partial',
    });
  });
});
