import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeCategory,
  makeCycle,
  makeUser,
  makeWorkspace,
} from '../../helpers/factories.js';

interface Item {
  category_id: string;
  cycle_id: string | null;
  amount_cents: number;
  name: string;
}

interface ErrorBody {
  error: { code: string; details?: { field?: string; issue: string }[] };
}

describe('{ws}/budgets (BE-121)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /** Transporte (com Gasolina, sem cor) e Comer fora; nov-26 aberto e dez-26 planejado. */
  const setup = async () => {
    const ana = await makeUser();
    const ws = await makeWorkspace(ana);
    const nov = await makeCycle(ws, {
      start_date: '2026-11-05',
      end_date: '2026-12-04',
      status: 'open',
    });
    const dec = await makeCycle(ws, { start_date: '2026-12-05', end_date: '2027-01-04' });
    const transporte = await makeCategory(ws, {
      name: 'Transporte',
      code: 'T',
      color: '#F6B26B',
      sort_order: 1,
    });
    const gasolina = await makeCategory(ws, {
      name: 'Gasolina',
      parent_id: transporte.id,
      sort_order: 2,
    });
    const comer = await makeCategory(ws, { name: 'Comer fora', sort_order: 3 });
    return { ana, ws, nov, dec, transporte, gasolina, comer };
  };
  type Setup = Awaited<ReturnType<typeof setup>>;

  const call = async (
    s: Setup,
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    payload?: object,
    user: { id: string } = s.ana,
  ) =>
    app.inject({
      method,
      url: `/v1/workspaces/${s.ws.id}${path}`,
      headers: await login(user),
      ...(payload ? { payload } : {}),
    });

  const put = (s: Setup, category: { id: string }, payload: object) =>
    call(s, 'PUT', `/budgets/${category.id}`, payload);

  const setLimit = async (
    s: Setup,
    category: { id: string },
    amount_cents: number,
    cycle?: { id: string },
  ) => {
    const res = await put(s, category, { amount_cents, ...(cycle ? { cycle_id: cycle.id } : {}) });
    expect(res.statusCode, res.body).toBe(200);
    return res.json<object>();
  };

  /** Limites listados, por nome da categoria: os padrão ou os próprios do ciclo. */
  const limits = async (s: Setup, cycle?: { id: string }) => {
    const res = await call(s, 'GET', `/budgets${cycle ? `?cycle_id=${cycle.id}` : ''}`);
    expect(res.statusCode, res.body).toBe(200);
    return Object.fromEntries(
      res.json<{ items: Item[] }>().items.map((i) => [i.name, i.amount_cents]),
    );
  };

  /** Limite que vale no ciclo (view `cycle_budgets`), por nome da categoria. */
  const effective = async (cycle: { id: string }) => {
    const { rows } = await asOwner<{ name: string; limit: number }>(
      `SELECT k.name, b.limit_cents::int AS "limit"
         FROM cycle_budgets b JOIN categories k ON k.id = b.category_id WHERE b.cycle_id = $1`,
      [cycle.id],
    );
    return Object.fromEntries(rows.map((r) => [r.name, r.limit]));
  };

  const closeCycle = async (s: Setup, cycle: { id: string }, query = '') => {
    const res = await call(s, 'POST', `/cycles/${cycle.id}/close${query}`);
    expect(res.statusCode, res.body).toBe(200);
  };

  const expectError = (
    res: Awaited<ReturnType<typeof call>>,
    status: number,
    code: string,
    issue?: string,
  ) => {
    expect(res.statusCode, res.body).toBe(status);
    const { error } = res.json<ErrorBody>();
    expect(error.code).toBe(code);
    if (issue) expect(error.details?.[0]?.issue).toBe(issue);
  };

  it('cria, troca e apaga o limite padrão', async () => {
    const s = await setup();

    expect(await setLimit(s, s.comer, 60000)).toEqual({
      category_id: s.comer.id,
      cycle_id: null,
      amount_cents: 60000,
    });
    await setLimit(s, s.comer, 0);
    expect(await limits(s)).toEqual({ 'Comer fora': 0 });

    for (let i = 0; i < 2; i++) {
      expect((await call(s, 'DELETE', `/budgets/${s.comer.id}`)).statusCode).toBe(204);
      expect(await limits(s)).toEqual({});
    }
  });

  it('cria, troca e apaga o limite de um ciclo, sem mexer no padrão', async () => {
    const s = await setup();
    await setLimit(s, s.comer, 60000);

    expect(await setLimit(s, s.comer, 70000, s.nov)).toEqual({
      category_id: s.comer.id,
      cycle_id: s.nov.id,
      amount_cents: 70000,
    });
    await setLimit(s, s.comer, 80000, s.nov);
    expect(await limits(s, s.nov)).toEqual({ 'Comer fora': 80000 });
    expect(await limits(s, s.dec)).toEqual({});
    expect(await limits(s)).toEqual({ 'Comer fora': 60000 });

    const path = `/budgets/${s.comer.id}?cycle_id=${s.nov.id}`;
    expect((await call(s, 'DELETE', path)).statusCode).toBe(204);
    expect(await limits(s)).toEqual({ 'Comer fora': 60000 });
    expect(await effective(s.nov)).toEqual({ 'Comer fora': 60000 });
  });

  it('lista na ordem das categorias, com nome, código, pai e cor herdada', async () => {
    const s = await setup();
    await setLimit(s, s.gasolina, 40000);
    await setLimit(s, s.transporte, 60000);

    expect((await call(s, 'GET', '/budgets')).json()).toEqual({
      items: [
        {
          category_id: s.transporte.id,
          cycle_id: null,
          amount_cents: 60000,
          name: 'Transporte',
          code: 'T',
          color: '#F6B26B',
          parent_id: null,
        },
        {
          category_id: s.gasolina.id,
          cycle_id: null,
          amount_cents: 40000,
          name: 'Gasolina',
          code: null,
          color: '#F6B26B',
          parent_id: s.transporte.id,
        },
      ],
    });
  });

  it('categoria só de receita, arquivada ou de outro espaço', async () => {
    const s = await setup();
    const salario = await makeCategory(s.ws, { scope: 'income' });
    const ambas = await makeCategory(s.ws, { scope: 'both' });
    const velha = await makeCategory(s.ws, { archived: true });
    const alheia = await makeCategory(await makeWorkspace(await makeUser()));
    const body = { amount_cents: 1 };

    expectError(await put(s, salario, body), 422, 'BUSINESS_RULE', 'category_scope_mismatch');
    expectError(await put(s, velha, body), 422, 'BUSINESS_RULE', 'archived_reference');
    for (const id of [alheia.id, randomUUID()]) {
      expectError(await put(s, { id }, body), 404, 'NOT_FOUND');
      expectError(await call(s, 'DELETE', `/budgets/${id}`), 404, 'NOT_FOUND');
    }
    expect((await put(s, ambas, body)).statusCode).toBe(200);
  });

  it('entrada inválida e ciclo que não existe', async () => {
    const s = await setup();
    for (const body of [
      {},
      { amount_cents: -1 },
      { amount_cents: 1.5 },
      { amount_cents: 1, cycle_id: 'x' },
      { amount_cents: 1, foo: 1 },
    ]) {
      expectError(await put(s, s.comer, body), 400, 'VALIDATION_ERROR');
    }
    expectError(await call(s, 'GET', '/budgets?foo=1'), 400, 'VALIDATION_ERROR');

    const cycle_id = randomUUID();
    expectError(
      await put(s, s.comer, { amount_cents: 1, cycle_id }),
      422,
      'INVALID_REFERENCE',
      'not_found',
    );
    expectError(
      await call(s, 'DELETE', `/budgets/${s.comer.id}?cycle_id=${cycle_id}`),
      422,
      'INVALID_REFERENCE',
    );
  });

  it('viewer lê e não grava', async () => {
    const s = await setup();
    await setLimit(s, s.comer, 60000);
    const viewer = await makeUser();
    await addMember(s.ws, viewer, 'viewer');
    const path = `/budgets/${s.comer.id}`;

    expect((await call(s, 'GET', '/budgets', undefined, viewer)).statusCode).toBe(200);
    expectError(await call(s, 'PUT', path, { amount_cents: 1 }, viewer), 403, 'FORBIDDEN');
    expectError(await call(s, 'DELETE', path, undefined, viewer), 403, 'FORBIDDEN');
    expect(await limits(s)).toEqual({ 'Comer fora': 60000 });
  });

  it('arquivar a categoria-pai apaga os padrões dela e das filhas; os do ciclo ficam', async () => {
    const s = await setup();
    for (const c of [s.transporte, s.gasolina, s.comer]) await setLimit(s, c, 60000);
    await setLimit(s, s.gasolina, 50000, s.nov);

    const archive = await call(s, 'DELETE', `/categories/${s.transporte.id}`);
    expect(archive.statusCode).toBe(204);

    expect(await limits(s)).toEqual({ 'Comer fora': 60000 });
    expect(await limits(s, s.nov)).toEqual({ Gasolina: 50000 });
    // o limite que ficou ainda pode ser removido
    const path = `/budgets/${s.gasolina.id}?cycle_id=${s.nov.id}`;
    expect((await call(s, 'DELETE', path)).statusCode).toBe(204);
    expect(await limits(s, s.nov)).toEqual({});
  });

  it('arquivar a subcategoria não mexe no limite do pai', async () => {
    const s = await setup();
    for (const c of [s.transporte, s.gasolina]) await setLimit(s, c, 60000);

    await call(s, 'DELETE', `/categories/${s.gasolina.id}`);

    expect(await limits(s)).toEqual({ Transporte: 60000 });
  });

  it('fechar o ciclo guarda os limites: mudar o padrão depois não o altera, e reabrir mantém', async () => {
    const s = await setup();
    await setLimit(s, s.comer, 60000);
    await setLimit(s, s.gasolina, 40000);
    await setLimit(s, s.gasolina, 45000, s.nov);

    await closeCycle(s, s.nov, '?dry_run=true');
    expect(await limits(s, s.nov)).toEqual({ Gasolina: 45000 });

    await closeCycle(s, s.nov);
    await setLimit(s, s.comer, 90000);
    await setLimit(s, s.transporte, 10000);
    const frozen = { 'Comer fora': 60000, Gasolina: 45000 };
    expect(await limits(s, s.nov)).toEqual(frozen);
    expect(await effective(s.dec)).toEqual({
      'Comer fora': 90000,
      Gasolina: 40000,
      Transporte: 10000,
    });

    expect((await call(s, 'POST', `/cycles/${s.nov.id}/reopen`)).statusCode).toBe(200);
    expect(await limits(s, s.nov)).toEqual(frozen);
  });

  it.each(['abrir', 'criar'])(
    'close_current ao %s outro ciclo também guarda os limites',
    async (how) => {
      const s = await setup();
      await setLimit(s, s.comer, 60000);

      const res =
        how === 'abrir'
          ? await call(s, 'POST', `/cycles/${s.dec.id}/open`, { close_current: true })
          : await call(s, 'POST', '/cycles', {
              reference_month: '2027-01-01',
              status: 'open',
              close_current: true,
            });
      expect(res.statusCode, res.body).toBeLessThan(300);
      await setLimit(s, s.comer, 90000);

      expect(await effective(s.nov)).toEqual({ 'Comer fora': 60000 });
      expect(await effective(s.dec)).toEqual({ 'Comer fora': 90000 });
    },
  );

  it('ciclo fechado: 409 ao gravar e ao remover', async () => {
    const s = await setup();
    await setLimit(s, s.comer, 60000);
    await closeCycle(s, s.nov);

    const body = { amount_cents: 1, cycle_id: s.nov.id };
    expectError(await put(s, s.comer, body), 409, 'CYCLE_CLOSED');
    expectError(
      await call(s, 'DELETE', `/budgets/${s.comer.id}?cycle_id=${s.nov.id}`),
      409,
      'CYCLE_CLOSED',
    );
    expect(await limits(s, s.nov)).toEqual({ 'Comer fora': 60000 });
  });

  describe('limite padrão criado com o ciclo já fechado (BE-136)', () => {
    /** Orçamentos do ciclo pela API, com os limites por nome da categoria. */
    const ofCycle = async (s: Setup, cycle: { id: string }) => {
      const res = await call(s, 'GET', `/cycles/${cycle.id}/budgets`);
      expect(res.statusCode, res.body).toBe(200);
      const { items, totals } = res.json<{
        items: { name: string; limit_cents: number }[];
        totals: { limit_cents: number; spent_cents: number; remaining_cents: number };
      }>();
      return { limits: Object.fromEntries(items.map((i) => [i.name, i.limit_cents])), totals };
    };

    it('ciclo fechado sem limite continua vazio, e o seguinte mostra o limite', async () => {
      const s = await setup();
      await closeCycle(s, s.nov);
      await setLimit(s, s.comer, 50000);

      expect(await ofCycle(s, s.nov)).toEqual({
        limits: {},
        totals: { limit_cents: 0, spent_cents: 0, remaining_cents: 0, reserved_cents: 0 },
      });
      expect((await ofCycle(s, s.dec)).limits).toEqual({ 'Comer fora': 50000 });
    });

    it('só o limite guardado aparece; reabrir junta o padrão, e fechar de novo o guarda', async () => {
      const s = await setup();
      await setLimit(s, s.comer, 60000);
      await closeCycle(s, s.nov);
      await setLimit(s, s.transporte, 50000);
      expect(await ofCycle(s, s.nov)).toMatchObject({
        limits: { 'Comer fora': 60000 },
        totals: { limit_cents: 60000 },
      });

      const both = { 'Comer fora': 60000, Transporte: 50000 };
      expect((await call(s, 'POST', `/cycles/${s.nov.id}/reopen`)).statusCode).toBe(200);
      expect((await ofCycle(s, s.nov)).limits).toEqual(both);
      expect(await limits(s, s.nov)).toEqual({ 'Comer fora': 60000 });

      await closeCycle(s, s.nov);
      await setLimit(s, s.transporte, 90000);
      expect((await ofCycle(s, s.nov)).limits).toEqual(both);
      expect(await limits(s, s.nov)).toEqual(both);
    });
  });
});
