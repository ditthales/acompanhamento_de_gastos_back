import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp } from '../../helpers/app.js';
import { resetDb } from '../../helpers/db.js';
import { addMember, makeUser, makeWorkspace } from '../../helpers/factories.js';
import { fillWorkspace } from '../../helpers/fill-workspace.js';
import { client, errorOf, type Card, type Client, type Movement } from '../../helpers/prepaid.js';

/** O dia de hoje para o app; `undefined` é o de verdade. */
const clock = vi.hoisted(() => ({ today: undefined as string | undefined }));
vi.mock('../../../src/modules/settlements/repository.js', async (original) => {
  const actual = await original<typeof import('../../../src/modules/settlements/repository.js')>();
  return {
    ...actual,
    todayForUser: (tx: Parameters<typeof actual.todayForUser>[0]) =>
      clock.today ? Promise.resolve(clock.today) : actual.todayForUser(tx),
  };
});

const meal = { name: 'Refeição', balance_cents: 50000, topup_cents: 80000, topup_day: 1 };

describe('cartões pré-pagos (BE-204)', () => {
  let app: App;
  let ana: { id: string };
  let ws: { id: string };
  let api: Client;

  beforeEach(async () => {
    clock.today = '2026-12-27';
    await resetDb();
    app = await buildTestApp();
    ana = await makeUser();
    ws = await makeWorkspace(ana);
    api = client(app, ws, ana);
  });

  afterEach(async () => {
    await app.close();
  });

  const create = (payload: object = meal) => api.ok<Card>('POST', '/prepaid-cards', payload);
  const move = async (card: Card, payload: object) =>
    (await api.ok<{ card: Card }>('POST', `/prepaid-cards/${card.id}/movements`, payload)).card;

  it('os números do exemplo da D-048', async () => {
    const card = await create();
    expect(card).toMatchObject({
      balance_cents: 50000,
      per_day_cents: 10000,
      last_checked_on: '2026-12-27',
      next_topup_on: '2027-01-01',
      overdue_topup_on: null,
      archived_at: null,
    });

    expect(await move(card, { kind: 'spend', amount_cents: 8000 })).toMatchObject({
      balance_cents: 42000,
      per_day_cents: 8400,
    });

    const checked = await api.ok<{ movement: Movement; card: Card }>(
      'PUT',
      `/prepaid-cards/${card.id}/balance`,
      { balance_cents: 40000 },
    );
    expect(checked).toMatchObject({
      movement: { kind: 'adjustment', amount_cents: -2000, occurred_on: '2026-12-27' },
      card: { balance_cents: 40000, per_day_cents: 8000 },
    });

    clock.today = '2027-01-01';
    expect(await api.ok('GET', `/prepaid-cards/${card.id}`)).toMatchObject({
      balance_cents: 40000,
      per_day_cents: null,
      overdue_topup_on: '2027-01-01',
      next_topup_on: '2027-02-01',
    });
    expect(await move(card, { kind: 'topup', amount_cents: 80000 })).toMatchObject({
      balance_cents: 120000,
      per_day_cents: 3870,
      overdue_topup_on: null,
      next_topup_on: '2027-02-01',
    });
  });

  it('cria com o id do cliente e só o nome; reenviar não duplica', async () => {
    const id = randomUUID();
    const res = await api.call('POST', '/prepaid-cards', { id, name: ' Alimentação ' });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.headers.location).toBe(`/v1/workspaces/${ws.id}/prepaid-cards/${id}`);
    expect(res.json()).toEqual({
      id,
      name: 'Alimentação',
      color: null,
      topup_cents: null,
      topup_day: null,
      balance_cents: 0,
      last_checked_on: '2026-12-27',
      next_topup_on: null,
      overdue_topup_on: null,
      per_day_cents: null,
      archived_at: null,
    });

    const again = await api.call('POST', '/prepaid-cards', { id, name: 'Outro' });
    expect(errorOf(again)).toEqual([409, 'DUPLICATE_ID', 'taken']);
    expect((await api.ok<{ items: Card[] }>('GET', '/prepaid-cards')).items).toHaveLength(1);
  });

  it.each([
    ['sem nome', { balance_cents: 0 }, 'name'],
    ['recarga sem dia', { name: 'A', topup_cents: 100 }, 'topup_day'],
    ['dia sem recarga', { name: 'A', topup_day: 5 }, 'topup_cents'],
    ['dia 32', { name: 'A', topup_cents: 100, topup_day: 32 }, 'topup_day'],
    ['recarga zero', { name: 'A', topup_cents: 0, topup_day: 5 }, 'topup_cents'],
    ['saldo quebrado', { name: 'A', balance_cents: 1.5 }, 'balance_cents'],
  ])('recusa %s', async (_, payload, field) => {
    const res = await api.call('POST', '/prepaid-cards', payload);
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json()).toMatchObject({ error: { details: [{ field }] } });
  });

  it('edita só o que foi enviado, e a recarga entra e sai inteira', async () => {
    const card = await create();
    const patch = (payload: object) => api.call('PATCH', `/prepaid-cards/${card.id}`, payload);

    expect((await patch({ color: '#6AA84F' })).json()).toMatchObject({
      name: 'Refeição',
      color: '#6AA84F',
      topup_day: 1,
    });
    expect((await patch({ topup_day: 30 })).json()).toMatchObject({
      topup_cents: 80000,
      next_topup_on: '2026-12-30',
    });
    expect(errorOf(await patch({ topup_day: null }))).toEqual([
      422,
      'BUSINESS_RULE',
      'incomplete_topup',
    ]);
    expect((await patch({ topup_day: null, topup_cents: null })).json()).toMatchObject({
      topup_cents: null,
      next_topup_on: null,
      balance_cents: 50000,
    });
    expect((await patch({ balance_cents: 1 })).statusCode).toBe(400);
  });

  it('nome único entre os ativos, ao criar, renomear e restaurar', async () => {
    const card = await create();
    const other = await create({ name: 'Alimentação' });
    const taken = [409, 'DUPLICATE_NAME', 'taken'];
    expect(errorOf(await api.call('POST', '/prepaid-cards', { name: 'REFEIÇÃO' }))).toEqual(taken);
    expect(
      errorOf(await api.call('PATCH', `/prepaid-cards/${other.id}`, { name: 'refeição' })),
    ).toEqual(taken);

    await api.ok('DELETE', `/prepaid-cards/${card.id}`);
    await create({ name: 'Refeição' });
    expect(
      errorOf(await api.call('PATCH', `/prepaid-cards/${card.id}`, { archived: false })),
    ).toEqual(taken);
  });

  it('arquivar guarda tudo, sem previsão nem movimento novo; restaurar devolve', async () => {
    const card = await create();
    await move(card, { kind: 'spend', amount_cents: 8000 });
    for (let i = 0; i < 2; i += 1) {
      expect((await api.call('DELETE', `/prepaid-cards/${card.id}`)).statusCode).toBe(204);
    }

    expect(await api.ok('GET', '/prepaid-cards')).toEqual({ items: [] });
    const all = await api.ok<{ items: Card[] }>('GET', '/prepaid-cards?include_archived=true');
    expect(all.items).toMatchObject([
      { id: card.id, balance_cents: 42000, next_topup_on: null, per_day_cents: null },
    ]);
    const { items } = await api.ok<{ items: Movement[] }>(
      'GET',
      `/prepaid-cards/${card.id}/movements`,
    );
    const archived = [422, 'BUSINESS_RULE', 'archived_reference'];
    for (const [method, path, payload] of [
      ['POST', `/prepaid-cards/${card.id}/movements`, { kind: 'spend', amount_cents: 1 }],
      ['PUT', `/prepaid-cards/${card.id}/balance`, { balance_cents: 1 }],
      ['PATCH', `/prepaid-movements/${items[0]!.id}`, { amount_cents: 1 }],
      ['DELETE', `/prepaid-movements/${items[0]!.id}`, undefined],
    ] as const) {
      expect(errorOf(await api.call(method, path, payload)), path).toEqual(archived);
    }

    expect(await api.ok('PATCH', `/prepaid-cards/${card.id}`, { archived: false })).toMatchObject({
      archived_at: null,
      balance_cents: 42000,
      per_day_cents: 8400,
    });
  });

  it('viewer lê e não grava; outro espaço e id inexistente dão 404', async () => {
    const card = await create();
    const viewer = await makeUser();
    await addMember(ws, viewer, 'viewer');
    const reader = client(app, ws, viewer);
    expect((await reader.ok<{ items: Card[] }>('GET', '/prepaid-cards')).items).toHaveLength(1);
    await reader.ok('GET', `/prepaid-cards/${card.id}/movements`);
    for (const [method, path, payload] of [
      ['POST', '/prepaid-cards', { name: 'X' }],
      ['PATCH', `/prepaid-cards/${card.id}`, { name: 'X' }],
      ['DELETE', `/prepaid-cards/${card.id}`, undefined],
      ['PUT', `/prepaid-cards/${card.id}/balance`, { balance_cents: 1 }],
    ] as const) {
      expect((await reader.call(method, path, payload)).statusCode, path).toBe(403);
    }

    const bruno = await makeUser();
    const outsider = client(app, await makeWorkspace(bruno), bruno);
    for (const c of [outsider, client(app, ws, bruno)]) {
      expect((await c.call('GET', `/prepaid-cards/${card.id}`)).statusCode).toBe(404);
    }
    for (const [method, path, payload] of [
      ['PATCH', `/prepaid-cards/${card.id}`, { name: 'X' }],
      ['DELETE', `/prepaid-cards/${card.id}`, undefined],
      ['GET', `/prepaid-cards/${card.id}/movements`, undefined],
      ['POST', `/prepaid-cards/${card.id}/movements`, { kind: 'spend', amount_cents: 1 }],
      ['PUT', `/prepaid-cards/${card.id}/balance`, { balance_cents: 1 }],
    ] as const) {
      expect((await outsider.call(method, path, payload)).statusCode, path).toBe(404);
    }
  });

  it('nada muda no resto do app', async () => {
    // Dentro do ciclo de janeiro.
    clock.today = '2027-01-15';
    const { jan, feb } = await fillWorkspace(ws);
    const { items: people } = await api.ok<{ items: { id: string }[] }>('GET', '/people');
    const paths = [
      '/cycles',
      '/transactions?limit=500',
      '/settlements',
      '/accounts',
      '/goals',
      '/budgets',
      '/due-items',
      '/reports/cycles?last=2',
      ...people.map((p) => `/people/${p.id}/balances`),
      ...[jan, feb].flatMap(({ id }) =>
        ['summary', 'checklist', 'category-totals', 'budgets', 'people-balances', 'statements'].map(
          (view) => `/cycles/${id}/${view}`,
        ),
      ),
    ];
    const snapshot = async () => {
      const seen: Record<string, unknown> = {};
      for (const path of paths) seen[path] = await api.ok('GET', path);
      return seen;
    };
    const before = await snapshot();

    const card = await create({ ...meal, name: 'Alimentação' });
    await move(card, { kind: 'spend', amount_cents: 12345 });
    await move(card, { kind: 'topup', amount_cents: 80000 });
    await api.ok('PUT', `/prepaid-cards/${card.id}/balance`, { balance_cents: 999 });

    expect(await snapshot()).toEqual(before);
  });
});
