import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, asOwnerUnguarded, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeCycle,
  makeInstallmentPlan,
  makeRegisteredUser,
  makeTransaction,
  makeUser,
} from '../../helpers/factories.js';

interface Statement {
  id: string;
  closing_date: string | null;
  due_date: string | null;
  closed_on: string | null;
  amount_cents: number;
  projected_cents: number;
  pending_cents: number;
  settled_amount_cents: number | null;
  carried_in_cents: number;
  status: string;
}

interface Purchase {
  id: string;
  occurred_on: string;
  amount_cents: number;
  can_move: boolean;
}

interface Preview {
  projected_cents: number;
  projected_after_move_cents: number;
  next_cycle: { id: string; label: string } | null;
  leaving: Purchase[];
  entering: Purchase[];
}

interface ErrorBody {
  error: { code: string; details?: { field?: string; issue: string; [key: string]: unknown }[] };
}

describe('Fechar a fatura com a data e o valor reais (BE-197)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const call = async (
    user: { id: string },
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    url: string,
    payload?: object,
  ) => app.inject({ method, url, headers: await login(user), ...(payload ? { payload } : {}) });

  /**
   * Dois ciclos no passado e um cartão que fecha dia 5 e vence dia 12. No primeiro, R$ 1.200,00: R$ 1.120,00
   * antes do fechamento real (03/09) e R$ 80,00 entre ele e o previsto (05/09).
   */
  const setup = async () => {
    const ana = await makeRegisteredUser();
    const base = `/v1/workspaces/${ana.workspaceId}`;
    const ws = { id: ana.workspaceId };
    const sep = await makeCycle(ws, {
      start_date: '2026-08-28',
      end_date: '2026-09-27',
      status: 'open',
    });
    const oct = await makeCycle(ws, { start_date: '2026-09-28', end_date: '2026-10-27' });
    const card = (
      await call(ana, 'POST', `${base}/accounts`, {
        name: 'Inter',
        kind: 'credit_card',
        closing_day: 5,
        due_day: 12,
      })
    ).json<{ id: string }>();
    const spend = async (occurred_on: string, amount_cents: number, cycle = sep) => {
      const tx = await makeTransaction(ws, { cycle, account_id: card.id, amount_cents });
      await asOwner('UPDATE transactions SET occurred_on = $1 WHERE id = $2', [occurred_on, tx.id]);
      return tx;
    };
    await spend('2026-09-01', 112000);
    const late = await spend('2026-09-04', 8000);

    const statement = async (cycleId = sep.id) =>
      (await call(ana, 'GET', `${base}/cycles/${cycleId}/statements`)).json<{
        items: Statement[];
      }>().items[0]!;
    const { id } = await statement();
    const close = (body: object = {}, statementId = id, user: { id: string } = ana) =>
      call(user, 'POST', `${base}/statements/${statementId}/close`, {
        closed_on: '2026-09-03',
        closed_amount_cents: 115000,
        ...body,
      });
    const reopen = () => call(ana, 'DELETE', `${base}/statements/${id}/close`);
    const preview = (closedOn: string, statementId = id) =>
      call(ana, 'GET', `${base}/statements/${statementId}/close-preview?closed_on=${closedOn}`);
    const settle = (body: object = {}) =>
      call(ana, 'POST', `${base}/statements/${id}/settle`, body);
    const get = async <T>(path: string) => (await call(ana, 'GET', `${base}${path}`)).json<T>();
    return {
      ...{ ana, base, ws, sep, oct, card, spend, late, id },
      ...{ statement, close, reopen, preview, settle, get },
    };
  };

  it('o exemplo da especificação, passo a passo', async () => {
    const { oct, late, spend, statement, close, reopen, preview, settle, ana, base, id } =
      await setup();

    expect((await preview('2026-09-03')).json<Preview>()).toMatchObject({
      projected_cents: 120000,
      projected_after_move_cents: 112000,
      next_cycle: { id: oct.id },
      leaving: [{ id: late.id, occurred_on: '2026-09-04', amount_cents: 8000, can_move: true }],
      entering: [],
    });
    expect((await statement()).closed_on).toBeNull();

    const closed = await close({ move_transaction_ids: [late.id] });
    expect(closed.statusCode).toBe(200);
    expect(closed.json<Statement>()).toMatchObject({
      closing_date: '2026-09-05',
      closed_on: '2026-09-03',
      amount_cents: 115000,
      projected_cents: 112000,
      pending_cents: 115000,
      status: 'open',
    });
    expect((await statement(oct.id)).amount_cents).toBe(8000);

    await spend('2026-09-02', 3000);
    expect(await statement()).toMatchObject({ amount_cents: 115000, projected_cents: 115000 });

    expect((await settle()).json<Statement>()).toMatchObject({
      settled_amount_cents: 115000,
      status: 'paid',
    });

    await call(ana, 'DELETE', `${base}/statements/${id}/settle`);
    expect((await reopen()).json<Statement>()).toMatchObject({
      closing_date: '2026-09-05',
      closed_on: null,
      amount_cents: 115000,
      projected_cents: 115000,
    });
    // As compras que mudaram de fatura ficam onde estão.
    expect((await statement(oct.id)).amount_cents).toBe(8000);
  });

  it('o valor real vale no checklist e no resumo, e a conta por categoria fecha', async () => {
    const { sep, close, get } = await setup();

    for (const [amount, difference] of [
      [125000, 5000],
      [115000, -5000],
      [0, -120000],
      [-1000, -121000],
    ] as const) {
      expect((await close({ closed_amount_cents: amount })).statusCode).toBe(200);
      const checklist = await get<{ expenses: Statement[] }>(`/cycles/${sep.id}/checklist`);
      expect(checklist.expenses[0]).toMatchObject({
        amount_cents: amount,
        projected_cents: 120000,
        closed_on: '2026-09-03',
      });
      const summary = await get<{ projected_balance_cents: number; total_expense_cents: number }>(
        `/cycles/${sep.id}/summary`,
      );
      expect(summary).toMatchObject({
        projected_balance_cents: 0 - amount,
        total_expense_cents: amount,
      });
      const { reconciliation: r } = await get<{ reconciliation: Record<string, number> }>(
        `/cycles/${sep.id}/category-totals`,
      );
      expect(r).toMatchObject({
        expenses_cents: 120000,
        statement_adjustments_cents: difference,
        total_expense_cents: amount,
      });
      const { total_expense_cents: total, ...parts } = r;
      expect(Object.values(parts).reduce((a, b) => a + b, 0)).toBe(total);
    }
  });

  it('fatura já paga: a situação segue o valor real, e reabrir volta à de antes', async () => {
    const { close, reopen, settle } = await setup();
    await settle();

    expect((await close({ closed_amount_cents: 125000 })).json<Statement>()).toMatchObject({
      status: 'partial',
      settled_amount_cents: 120000,
      pending_cents: 5000,
    });
    expect((await close({ closed_amount_cents: 115000 })).json<Statement>()).toMatchObject({
      status: 'paid',
      settled_amount_cents: 120000,
      pending_cents: 0,
    });
    await close({ closed_amount_cents: 125000 });
    expect((await reopen()).json<Statement>()).toMatchObject({ status: 'paid', pending_cents: 0 });
  });

  it('paga em parte: ao fechar o ciclo passa o resto do valor real, que não conta duas vezes', async () => {
    const { ana, base, sep, oct, statement, close, settle } = await setup();
    await close({ closed_amount_cents: 125000 });
    await settle({ settled_amount_cents: 100000 });

    expect((await call(ana, 'POST', `${base}/cycles/${sep.id}/close`, {})).statusCode).toBe(200);

    const next = await statement(oct.id);
    expect(next).toMatchObject({ carried_in_cents: 25000, projected_cents: 25000 });
    const res = await close({ closed_on: '2026-10-04', closed_amount_cents: 26000 }, next.id);
    expect(res.json<Statement>()).toMatchObject({
      amount_cents: 26000,
      projected_cents: 25000,
      carried_in_cents: 25000,
    });
  });

  it('com saldo no banco: fechar muda o projetado pela diferença, e pagar depois não muda', async () => {
    const { ana, base, sep, close, settle, get } = await setup();
    await call(ana, 'PUT', `${base}/cycles/${sep.id}/bank-balance`, { balance_cents: 200000 });
    const projected = async () =>
      (await get<{ projected_balance_cents: number }>(`/cycles/${sep.id}/summary`))
        .projected_balance_cents;
    expect(await projected()).toBe(80000);

    await close({ closed_amount_cents: 125000 });
    expect(await projected()).toBe(75000);
    await settle();
    expect(await projected()).toBe(75000);
  });

  it('fechou depois do previsto: traz as compras lançadas na próxima', async () => {
    const { oct, spend, statement, close, preview } = await setup();
    const early = await spend('2026-09-07', 5000, oct);
    await spend('2026-09-09', 700, oct);

    expect((await preview('2026-09-08')).json<Preview>()).toMatchObject({
      projected_after_move_cents: 125000,
      leaving: [],
      entering: [{ id: early.id, can_move: true }],
    });
    // A compra do próprio dia do fechamento é desta fatura.
    expect((await preview('2026-09-07')).json<Preview>().entering).toHaveLength(1);

    await close({ closed_on: '2026-09-08', move_transaction_ids: [early.id] });
    expect((await statement()).projected_cents).toBe(125000);
    expect((await statement(oct.id)).projected_cents).toBe(700);
  });

  it('parcelas, recorrentes e excluídas ficam fora da prévia', async () => {
    const { ws, card, spend, preview, late } = await setup();
    const plan = await makeInstallmentPlan(ws, {
      account_id: card.id,
      first_reference_month: '2026-08-01',
    });
    const parcel = await spend('2026-09-04', 100);
    await asOwner(
      'UPDATE transactions SET installment_plan_id = $1, installment_number = 1 WHERE id = $2',
      [plan.id, parcel.id],
    );
    await asOwner('UPDATE transactions SET deleted_at = now() WHERE id = $1', [late.id]);

    expect((await preview('2026-09-03')).json<Preview>().leaving).toEqual([]);
  });

  it('sem próximo ciclo, ou com ele fechado, a compra não pode mudar', async () => {
    const { oct, late, statement, close, preview } = await setup();
    const next = await statement(oct.id);

    // A compra de outubro depois do fechamento não tem para onde ir.
    expect((await preview('2026-10-04', next.id)).json<Preview>().next_cycle).toBeNull();

    await asOwnerUnguarded(`UPDATE cycles SET status = 'closed', closed_at = now() WHERE id = $1`, [
      oct.id,
    ]);
    expect((await preview('2026-09-03')).json<Preview>()).toMatchObject({
      projected_after_move_cents: 120000,
      leaving: [{ id: late.id, can_move: false }],
    });
    const res = await close({ move_transaction_ids: [late.id] });
    expect(res.statusCode).toBe(422);
    expect((await close()).statusCode).toBe(200);
  });

  it('um id que não está na prévia desfaz tudo', async () => {
    const { oct, late, spend, statement, close } = await setup();
    const right = await spend('2026-09-02', 100);
    const before = await statement();

    for (const other of [right.id, randomUUID()]) {
      const res = await close({ move_transaction_ids: [late.id, other] });
      expect(res.statusCode).toBe(422);
      expect(res.json<ErrorBody>().error.details).toEqual([
        { issue: 'transaction_not_movable', transaction_ids: [other] },
      ]);
    }
    expect(await statement()).toEqual(before);
    expect((await statement(oct.id)).amount_cents).toBe(0);
  });

  it('data no futuro, no vencimento ou até o fechamento anterior: 400 em closed_on', async () => {
    const { ana, base, oct, statement, close, preview } = await setup();
    const next = await statement(oct.id);
    await close();
    // Abre espaço para uma data futura ainda antes do vencimento.
    await call(ana, 'PATCH', `${base}/statements/${next.id}`, { due_date: '2099-01-01' });

    for (const [closedOn, statementId, issue] of [
      ['2098-01-01', next.id, 'must not be in the future'],
      ['2026-09-12', undefined, 'must be before due_date'],
      ['2026-09-03', next.id, 'must be after the previous statement closing'],
    ] as const) {
      for (const res of [
        await close({ closed_on: closedOn }, statementId),
        await preview(closedOn, statementId),
      ]) {
        expect(res.statusCode, issue).toBe(400);
        expect(res.json<ErrorBody>().error.details).toEqual([{ field: 'closed_on', issue }]);
      }
    }
  });

  it('corpo inválido: 400', async () => {
    const { close } = await setup();
    for (const body of [
      { closed_on: '2026-02-30' },
      { closed_on: null },
      { closed_amount_cents: 1.5 },
      { closed_amount_cents: null },
      { move_transaction_ids: ['x'] },
      { due_date: '2026-09-12' },
    ]) {
      expect((await close(body)).statusCode, JSON.stringify(body)).toBe(400);
    }
  });

  it('a sugestão de ciclo usa a data real, nos dois sentidos', async () => {
    const { sep, oct, card, close, get } = await setup();
    const suggest = async (date: string) =>
      (await get<{ cycle: { id: string } }>(`/cycles/suggest?date=${date}&account_id=${card.id}`))
        .cycle.id;
    expect(await suggest('2026-09-04')).toBe(sep.id);

    await close();
    expect(await suggest('2026-09-03')).toBe(sep.id);
    expect(await suggest('2026-09-04')).toBe(oct.id);

    await close({ closed_on: '2026-09-08' });
    expect(await suggest('2026-09-08')).toBe(sep.id);
  });

  it('os recálculos preservam a fatura fechada', async () => {
    const { ana, base, sep, oct, card, statement, close } = await setup();
    await close();
    const before = await statement();

    await call(ana, 'PATCH', `${base}/accounts/${card.id}`, { closing_day: 8, due_day: 15 });
    await call(ana, 'PATCH', `${base}/cycles/${sep.id}`, { start_date: '2026-08-20' });

    expect(await statement()).toEqual(before);
    expect(await statement(oct.id)).toMatchObject({ due_date: '2026-10-15' });
  });

  it('PATCH da fatura fechada: só o vencimento, depois da data real', async () => {
    const { ana, base, id, close } = await setup();
    await close({ closed_on: '2026-09-08' });
    const patch = (body: object) => call(ana, 'PATCH', `${base}/statements/${id}`, body);

    const closing = await patch({ closing_date: '2026-09-04' });
    expect(closing.statusCode).toBe(422);
    expect(closing.json<ErrorBody>().error.details).toEqual([{ issue: 'statement_closed' }]);
    expect((await patch({ due_date: '2026-09-08' })).json<ErrorBody>().error.details).toEqual([
      { field: 'due_date', issue: 'must be after closed_on' },
    ]);
    expect((await patch({ due_date: '2026-09-14' })).json<Statement>()).toMatchObject({
      due_date: '2026-09-14',
      closed_on: '2026-09-08',
    });
  });

  it('cartão sem lançamentos: não troca de tipo nem perde a fatura fechada ao arquivar', async () => {
    const { ana, base, oct, get } = await setup();
    const card = (
      await call(ana, 'POST', `${base}/accounts`, {
        name: 'Nubank',
        kind: 'credit_card',
        closing_day: 5,
        due_day: 12,
      })
    ).json<{ id: string }>();
    const ofCard = async () =>
      (
        await get<{ items: (Statement & { account_id: string })[] }>(`/cycles/${oct.id}/statements`)
      ).items.find((s) => s.account_id === card.id);
    const { id } = (await ofCard())!;
    await call(ana, 'POST', `${base}/statements/${id}/close`, {
      closed_on: '2026-10-04',
      closed_amount_cents: 900,
    });

    const kind = await call(ana, 'PATCH', `${base}/accounts/${card.id}`, { kind: 'checking' });
    expect(kind.statusCode).toBe(422);
    expect(kind.json<ErrorBody>().error.details?.[0]?.issue).toBe('account_has_closed_statements');

    expect((await call(ana, 'DELETE', `${base}/accounts/${card.id}`)).statusCode).toBe(204);
    expect(await ofCard()).toMatchObject({ amount_cents: 900 });
  });

  it('dois fechamentos simultâneos: vale um deles, inteiro', async () => {
    const { statement, close } = await setup();
    const res = await Promise.all([
      close({ closed_on: '2026-09-02', closed_amount_cents: 200 }),
      close({ closed_on: '2026-09-03', closed_amount_cents: 300 }),
    ]);
    expect(res.map((r) => r.statusCode)).toEqual([200, 200]);
    const { closed_on, amount_cents } = await statement();
    expect([
      ['2026-09-02', 200],
      ['2026-09-03', 300],
    ]).toContainEqual([closed_on, amount_cents]);
  });

  it('reabrir a que não foi fechada: 200 sem mudança', async () => {
    const { statement, reopen } = await setup();
    const before = await statement();
    const res = await reopen();
    expect(res.statusCode).toBe(200);
    expect(res.json<Statement>()).toEqual(before);
  });

  it('ciclo fechado: 409 ao fechar e ao reabrir', async () => {
    const { sep, close, reopen } = await setup();
    await close();
    await asOwnerUnguarded(`UPDATE cycles SET status = 'closed', closed_at = now() WHERE id = $1`, [
      sep.id,
    ]);
    for (const res of [await close(), await reopen()]) {
      expect(res.statusCode).toBe(409);
      expect(res.json<ErrorBody>().error.code).toBe('CYCLE_CLOSED');
    }
  });

  it('inexistente ou de outro espaço: 404; viewer vê a prévia e não fecha', async () => {
    const { ws, base, id, close, preview } = await setup();
    const other = await setup();
    const viewer = await makeUser();
    await addMember(ws, viewer, 'viewer');

    for (const unknown of [randomUUID(), other.id]) {
      expect((await close({}, unknown)).statusCode).toBe(404);
      expect((await preview('2026-09-03', unknown)).statusCode).toBe(404);
    }
    expect((await close({}, id, viewer)).statusCode).toBe(403);
    const url = `${base}/statements/${id}/close-preview?closed_on=2026-09-03`;
    expect((await call(viewer, 'GET', url)).statusCode).toBe(200);
  });

  it('o histórico registra o fechamento', async () => {
    const { id, close, get } = await setup();
    await close();
    expect(JSON.stringify(await get(`/audit-log?row_id=${id}`))).toContain('"closed_on"');
  });
});
