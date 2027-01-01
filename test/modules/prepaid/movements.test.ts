import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { addDays } from '../../../src/lib/dates.js';
import { buildTestApp } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import { makeCycle, makeUser, makeWorkspace } from '../../helpers/factories.js';
import { client, errorOf, type Card, type Client, type Movement } from '../../helpers/prepaid.js';

interface Result {
  movement: Movement;
  card: Card;
}
interface Page {
  items: Movement[];
  next_cursor: string | null;
}

describe('movimentos de um cartão pré-pago (BE-204)', () => {
  let app: App;
  let ana: { id: string };
  let ws: { id: string };
  let api: Client;
  let card: Card;
  let today: string;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
    ana = await makeUser();
    ws = await makeWorkspace(ana);
    api = client(app, ws, ana);
    card = await api.ok<Card>('POST', '/prepaid-cards', { name: 'Refeição', balance_cents: 10000 });
    today = card.last_checked_on!;
  });

  afterEach(async () => {
    await app.close();
  });

  const post = (payload: object) =>
    api.call('POST', `/prepaid-cards/${card.id}/movements`, payload);
  const spend = (amount_cents: number, more: object = {}) =>
    api.ok<Result>('POST', `/prepaid-cards/${card.id}/movements`, {
      kind: 'spend',
      amount_cents,
      ...more,
    });
  const check = (balance_cents: number) =>
    api.ok<Result>('PUT', `/prepaid-cards/${card.id}/balance`, { balance_cents });
  const list = (query = '') => api.ok<Page>('GET', `/prepaid-cards/${card.id}/movements${query}`);

  it('gasta e recarrega; o saldo pode ficar negativo', async () => {
    const id = randomUUID();
    const res = await post({ id, kind: 'spend', amount_cents: 12000, description: ' Almoço ' });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.headers.location).toBe(`/v1/workspaces/${ws.id}/prepaid-movements/${id}`);
    expect(res.json()).toMatchObject({
      movement: {
        id,
        card_id: card.id,
        kind: 'spend',
        amount_cents: -12000,
        occurred_on: today,
        description: 'Almoço',
      },
      card: { id: card.id, balance_cents: -2000 },
    });

    const topup = await post({ kind: 'topup', amount_cents: 80000 });
    expect(topup.json()).toMatchObject({
      movement: { kind: 'topup', amount_cents: 80000, description: null },
      card: { balance_cents: 78000 },
    });

    const again = await post({ id, kind: 'spend', amount_cents: 12000 });
    expect(errorOf(again)).toEqual([409, 'DUPLICATE_ID', 'taken']);
    expect(await api.ok('GET', `/prepaid-cards/${card.id}`)).toMatchObject({
      balance_cents: 78000,
    });
  });

  it.each([
    ['ajuste', { kind: 'adjustment', amount_cents: 1 }],
    ['sem tipo', { amount_cents: 1 }],
    ['valor zero', { kind: 'spend', amount_cents: 0 }],
    ['valor negativo', { kind: 'spend', amount_cents: -1 }],
    ['campo desconhecido', { kind: 'spend', amount_cents: 1, cycle_id: randomUUID() }],
  ])('recusa %s com 400', async (_, payload) => {
    expect((await post(payload)).statusCode).toBe(400);
  });

  it('data futura é recusada no fuso da pessoa, ao criar e ao editar', async () => {
    const future = [422, 'BUSINESS_RULE', 'future_date'];
    const tomorrow = addDays(today, 1);
    expect(errorOf(await post({ kind: 'spend', amount_cents: 1, occurred_on: tomorrow }))).toEqual(
      future,
    );
    const { movement } = await spend(100);
    expect(
      errorOf(
        await api.call('PATCH', `/prepaid-movements/${movement.id}`, { occurred_on: tomorrow }),
      ),
    ).toEqual(future);

    const day = async (timezone: string) => {
      await asOwner('UPDATE users SET timezone = $2 WHERE id = $1', [ana.id, timezone]);
      return (await spend(100)).movement.occurred_on;
    };
    // Entre os dois fusos há 25 horas: a data nunca é a mesma.
    const [first, last] = [await day('Pacific/Kiritimati'), await day('Pacific/Pago_Pago')];
    expect(first > last).toBe(true);
  });

  it('conferir grava a diferença, mesmo que seja 0', async () => {
    await spend(3000);
    expect(await check(6500)).toMatchObject({
      movement: { kind: 'adjustment', amount_cents: -500, occurred_on: today },
      card: { balance_cents: 6500 },
    });
    expect((await check(6500)).movement.amount_cents).toBe(0);
    expect((await check(-100)).card.balance_cents).toBe(-100);
    expect((await list()).items.map((m) => m.kind)).toEqual([
      'adjustment',
      'adjustment',
      'adjustment',
      'spend',
      'opening',
    ]);
  });

  it('edita gasto e recarga sem trocar o tipo; apaga e devolve o saldo', async () => {
    const { movement } = await spend(3000, { description: 'Almoço' });
    const yesterday = addDays(today, -1);
    expect(
      await api.ok('PATCH', `/prepaid-movements/${movement.id}`, {
        amount_cents: 3500,
        occurred_on: yesterday,
      }),
    ).toMatchObject({
      movement: { amount_cents: -3500, occurred_on: yesterday, description: 'Almoço' },
      card: { balance_cents: 6500 },
    });
    expect(
      await api.ok('PATCH', `/prepaid-movements/${movement.id}`, { description: null }),
    ).toMatchObject({ movement: { amount_cents: -3500, description: null } });

    expect(await api.ok('DELETE', `/prepaid-movements/${movement.id}`)).toMatchObject({
      id: card.id,
      balance_cents: 10000,
    });
    for (const method of ['PATCH', 'DELETE'] as const) {
      const res = await api.call(
        method,
        `/prepaid-movements/${movement.id}`,
        method === 'PATCH' ? { amount_cents: 1 } : undefined,
      );
      expect(res.statusCode).toBe(404);
    }
  });

  it('o saldo de abertura não muda, e o ajuste só pode ser apagado', async () => {
    const { movement: adjustment } = await check(9000);
    const opening = (await list()).items.find((m) => m.kind === 'opening')!;
    const patch = { amount_cents: 1 };
    const issue = (res: Awaited<ReturnType<typeof post>>) => errorOf(res)[2];

    expect(issue(await api.call('PATCH', `/prepaid-movements/${opening.id}`, patch))).toBe(
      'opening_movement',
    );
    expect(issue(await api.call('DELETE', `/prepaid-movements/${opening.id}`))).toBe(
      'opening_movement',
    );
    expect(issue(await api.call('PATCH', `/prepaid-movements/${adjustment.id}`, patch))).toBe(
      'adjustment_movement',
    );
    expect(await api.ok('DELETE', `/prepaid-movements/${adjustment.id}`)).toMatchObject({
      balance_cents: 10000,
    });
  });

  it('pagina do mais recente para o mais antigo', async () => {
    for (const days of [3, 1, 2]) {
      await spend(days, { occurred_on: addDays(today, -days) });
    }
    const first = await list('?limit=3');
    expect(first.items.map((m) => m.amount_cents)).toEqual([10000, -1, -2]);
    const second = await list(`?limit=3&cursor=${first.next_cursor!}`);
    expect(second.items.map((m) => m.amount_cents)).toEqual([-3]);
    expect(second.next_cursor).toBeNull();
    expect((await api.call('GET', `/prepaid-cards/${card.id}/movements?cursor=x`)).statusCode).toBe(
      400,
    );
  });

  it('funciona com o ciclo de hoje fechado', async () => {
    await makeCycle(ws, {
      start_date: addDays(today, -10),
      end_date: addDays(today, 10),
      status: 'closed',
    });
    expect((await spend(1000)).card.balance_cents).toBe(9000);
  });

  it('gastos e conferência ao mesmo tempo terminam no saldo certo', async () => {
    const results = await Promise.all([
      spend(100),
      spend(200),
      check(5000),
      spend(300),
      spend(400),
    ]);
    const { items } = await list();
    const adjustment = items.find((m) => m.kind === 'adjustment')!;
    const checked = results[2];
    expect(checked.card.balance_cents).toBe(5000);

    // O ajuste leva a 5.000 o que havia na hora dele; os gastos de depois descontam daí.
    const total = items.reduce((sum, m) => sum + m.amount_cents, 0);
    expect(await api.ok('GET', `/prepaid-cards/${card.id}`)).toMatchObject({
      balance_cents: total,
    });
    const after = results.filter((r) => r.card.balance_cents < 5000);
    const spentAfter = after.reduce((sum, r) => sum - r.movement.amount_cents, 0);
    expect(total).toBe(5000 - spentAfter);
    expect(adjustment.amount_cents).toBe(5000 - (10000 - (1000 - spentAfter)));
  });
});
