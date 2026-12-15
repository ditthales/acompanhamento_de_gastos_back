import type { LightMyRequestResponse } from 'fastify';
import { z } from 'zod';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { App } from '../src/app.js';
import { translatePgError } from '../src/db/errors.js';
import { withUserTx } from '../src/db/tx.js';
import { ApiError, businessRule, notFound } from '../src/lib/errors.js';
import { cents, date } from '../src/lib/schemas.js';
import { buildTestApp } from './helpers/app.js';
import { asAppUser, asOwner, resetDb } from './helpers/db.js';

/** Todo erro sai em `{ error: { code, message, details?, request_id } }` e nada mais. */
function expectError(res: LightMyRequestResponse, status: number, code: string) {
  expect(res.statusCode).toBe(status);
  const body = res.json<{ error: Record<string, unknown> }>();
  expect(Object.keys(body)).toEqual(['error']);
  const keys = Object.keys(body.error);
  expect(keys.filter((k) => !['code', 'message', 'details', 'request_id'].includes(k))).toEqual([]);
  expect(body.error.code).toBe(code);
  expect(typeof body.error.message).toBe('string');
  expect((body.error.message as string).length).toBeGreaterThan(0);
  expect(typeof body.error.request_id).toBe('string');
  expect(body.error.request_id).toBe(res.headers['x-request-id'] ?? body.error.request_id);
  expect(res.body).not.toMatch(/stack|at .*\.ts:\d+|SELECT|INSERT/i);
  return body.error as { code: string; message: string; details?: unknown; request_id: string };
}

describe('formato padrão de erros (BE-005)', () => {
  let app: App;
  let logError: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
    logError = vi.fn();
    // Espiona o logger de cada requisição para conferir o log de erro não tratado.
    app.addHook('onRequest', (req, _reply, done) => {
      req.log = Object.assign(Object.create(req.log) as typeof req.log, { error: logError });
      done();
    });

    // Rotas só deste teste. Marcadas como públicas: aqui o assunto é o formato do erro,
    // não a autenticação (BE-006 protege toda rota sem `config: { public: true }`).
    app.addHook('onRoute', (route) => {
      route.config = { ...route.config, public: true };
    });
    app.post(
      '/__test/tx',
      {
        schema: {
          body: z.strictObject({
            amount_cents: cents,
            occurred_on: date,
            participants: z
              .array(z.strictObject({ percent: z.number().min(0).max(100) }))
              .optional(),
          }),
        },
      },
      (req) => req.body,
    );
    app.get(
      '/__test/items/:id',
      {
        schema: {
          params: z.strictObject({ id: z.uuid() }),
          querystring: z.strictObject({ limit: z.coerce.number().int().max(100).optional() }),
        },
      },
      () => ({ ok: true }),
    );
    app.get('/__test/boom', () => {
      throw new Error('boom');
    });
    app.get('/__test/api-error', () => {
      throw new ApiError(409, 'CYCLE_CLOSED');
    });
    app.get('/__test/business', () => {
      throw businessRule('account_has_transactions', { count: 3 });
    });
    app.get('/__test/not-found', () => {
      throw notFound();
    });
    app.get('/__test/sql', () => {
      throw Object.assign(new Error('relation "x" does not exist'), { code: '42P01' });
    });
    app.get<{ Querystring: { user: string } }>('/__test/dup-account', async (req) => {
      const userId = req.query.user;
      await withUserTx(userId, async (tx) => {
        const ws = await tx.query<{ id: string }>(`SELECT id FROM workspaces LIMIT 1`);
        await tx.query(
          `INSERT INTO accounts (workspace_id, name, kind) VALUES ($1, 'Nubank', 'checking'),
                                                                  ($1, 'nubank', 'checking')`,
          [ws.rows[0]!.id],
        );
      });
      return {};
    });
  });

  afterEach(async () => {
    await app.close();
  });

  it('corpo inválido devolve 400 com details por campo', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/__test/tx',
      payload: { amount_cents: 'x' },
    });
    const error = expectError(res, 400, 'VALIDATION_ERROR');
    expect(error.message).toBe('Alguns campos são inválidos.');
    expect(error.details).toEqual([
      { field: 'amount_cents', issue: 'must be an integer' },
      { field: 'occurred_on', issue: 'required' },
    ]);
  });

  it('caminho aninhado usa ponto (participants.1.percent)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/__test/tx',
      payload: {
        amount_cents: 100,
        occurred_on: '2026-12-15',
        participants: [{ percent: 50 }, { percent: 150 }],
      },
    });
    const error = expectError(res, 400, 'VALIDATION_ERROR');
    expect(error.details).toEqual([
      { field: 'participants.1.percent', issue: expect.any(String) as string },
    ]);
  });

  it('campo desconhecido no corpo é rejeitado (strict)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/__test/tx',
      payload: { amount_cents: 100, occurred_on: '2026-12-15', is_self: true },
    });
    const error = expectError(res, 400, 'VALIDATION_ERROR');
    expect(error.details).toEqual([{ field: 'is_self', issue: 'unknown field' }]);
  });

  it('corpo válido passa', async () => {
    const payload = { amount_cents: 100, occurred_on: '2026-12-15' };
    const res = await app.inject({ method: 'POST', url: '/__test/tx', payload });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(payload);
  });

  it('params e query fora do schema viram 400 sem o prefixo da origem', async () => {
    const params = await app.inject({ method: 'GET', url: '/__test/items/nao-e-uuid' });
    expect(expectError(params, 400, 'VALIDATION_ERROR').details).toEqual([
      { field: 'id', issue: expect.any(String) as string },
    ]);
    const query = await app.inject({
      method: 'GET',
      url: '/__test/items/3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e?limit=500&extra=1',
    });
    const details = expectError(query, 400, 'VALIDATION_ERROR').details as { field: string }[];
    expect(details.map((d) => d.field).sort()).toEqual(['extra', 'limit']);
  });

  it('JSON malformado e content-type sem suporte viram 400 VALIDATION_ERROR', async () => {
    const malformed = await app.inject({
      method: 'POST',
      url: '/__test/tx',
      headers: { 'content-type': 'application/json' },
      payload: '{"amount_cents":',
    });
    expectError(malformed, 400, 'VALIDATION_ERROR');
    const unsupported = await app.inject({
      method: 'POST',
      url: '/__test/tx',
      headers: { 'content-type': 'application/xml' },
      payload: '<a/>',
    });
    expectError(unsupported, 400, 'VALIDATION_ERROR');
  });

  it('exceção genérica vira 500 INTERNAL sem stack, com request_id, e é logada com stack', async () => {
    const res = await app.inject({ method: 'GET', url: '/__test/boom' });
    const error = expectError(res, 500, 'INTERNAL');
    expect(error.message).toBe('Erro inesperado.');
    expect(error.details).toBeUndefined();
    expect(res.body).not.toContain('boom');
    expect(logError).toHaveBeenCalledTimes(1);
    const [logged] = logError.mock.calls[0] as [{ err: Error }];
    expect(logged.err.message).toBe('boom');
    expect(logged.err.stack).toContain('boom');
  });

  it('erro do banco não mapeado vira 500 sem SQL no corpo', async () => {
    const res = await app.inject({ method: 'GET', url: '/__test/sql' });
    expectError(res, 500, 'INTERNAL');
    expect(res.body).not.toContain('relation');
  });

  it('ApiError, businessRule e notFound saem no formato', async () => {
    const closed = expectError(
      await app.inject({ method: 'GET', url: '/__test/api-error' }),
      409,
      'CYCLE_CLOSED',
    );
    expect(closed.message).toBe('Este ciclo está fechado. Reabra-o para alterar.');

    const business = expectError(
      await app.inject({ method: 'GET', url: '/__test/business' }),
      422,
      'BUSINESS_RULE',
    );
    expect(business.details).toEqual([{ issue: 'account_has_transactions', count: 3 }]);

    expectError(await app.inject({ method: 'GET', url: '/__test/not-found' }), 404, 'NOT_FOUND');
  });

  it('rota desconhecida vira 404 NOT_FOUND no formato', async () => {
    expectError(await app.inject({ method: 'GET', url: '/nao-existe' }), 404, 'NOT_FOUND');
    expectError(await app.inject({ method: 'DELETE', url: '/v1/x' }), 404, 'NOT_FOUND');
  });

  it('violação de unicidade no banco chega como 409 DUPLICATE_NAME', async () => {
    const user = await asOwner<{ id: string }>(
      `INSERT INTO users (email, display_name) VALUES ('a@example.com', 'A') RETURNING id`,
    );
    const userId = user.rows[0]!.id;
    const ws = await asOwner<{ id: string }>(
      `INSERT INTO workspaces (name, created_by) VALUES ('Espaço', $1) RETURNING id`,
      [userId],
    );
    await asOwner(`INSERT INTO workspace_members (workspace_id, user_id) VALUES ($1, $2)`, [
      ws.rows[0]!.id,
      userId,
    ]);
    const res = await app.inject({ method: 'GET', url: `/__test/dup-account?user=${userId}` });
    const error = expectError(res, 409, 'DUPLICATE_NAME');
    expect(error.details).toEqual([{ field: 'name', issue: 'taken' }]);
  });
});

/** Dispara cada SQLSTATE no PostgreSQL real e confere a tradução com os nomes reais. */
describe('translatePgError contra o PostgreSQL', () => {
  let userId: string;
  let workspaceId: string;

  async function translated(sql: string, params: unknown[] = []) {
    const error = await asOwner(sql, params).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error, sql).toBeDefined();
    return translatePgError(error);
  }

  beforeEach(async () => {
    await resetDb();
    const user = await asOwner<{ id: string }>(
      `INSERT INTO users (email, display_name) VALUES ('a@example.com', 'A') RETURNING id`,
    );
    userId = user.rows[0]!.id;
    const ws = await asOwner<{ id: string }>(
      `INSERT INTO workspaces (name, created_by) VALUES ('Espaço', $1) RETURNING id`,
      [userId],
    );
    workspaceId = ws.rows[0]!.id;
    await asOwner(`INSERT INTO workspace_members (workspace_id, user_id) VALUES ($1, $2)`, [
      workspaceId,
      userId,
    ]);
    await asOwner(
      `INSERT INTO cycles (workspace_id, label, reference_month, start_date, end_date, status)
       VALUES ($1, 'dez-26', '2026-12-01', '2026-12-01', '2026-12-31', 'open')`,
      [workspaceId],
    );
    await asOwner(
      `INSERT INTO accounts (workspace_id, name, kind) VALUES ($1, 'Conta', 'checking')`,
      [workspaceId],
    );
    await asOwner(
      `INSERT INTO categories (workspace_id, code, name) VALUES ($1, 'MER', 'Mercado')`,
      [workspaceId],
    );
    await asOwner(`INSERT INTO people (workspace_id, name, is_self) VALUES ($1, 'Eu', true)`, [
      workspaceId,
    ]);
  });

  it.each([
    [
      'EMAIL_TAKEN',
      `INSERT INTO users (email, display_name) VALUES ('A@example.com', 'B')`,
      409,
      'email',
    ],
    [
      'DUPLICATE_NAME',
      `INSERT INTO accounts (workspace_id, name, kind) VALUES ($1, 'CONTA', 'cash')`,
      409,
      'name',
    ],
    ['DUPLICATE_NAME', `INSERT INTO people (workspace_id, name) VALUES ($1, 'eu')`, 409, 'name'],
    [
      'DUPLICATE_CODE',
      `INSERT INTO categories (workspace_id, code, name) VALUES ($1, 'mer', 'X')`,
      409,
      'code',
    ],
    [
      'OPEN_CYCLE_EXISTS',
      `INSERT INTO cycles (workspace_id, label, reference_month, start_date, end_date, status)
       VALUES ($1, 'jan-27', '2027-01-01', '2027-01-01', '2027-01-31', 'open')`,
      409,
      undefined,
    ],
    [
      'REFERENCE_MONTH_TAKEN',
      `INSERT INTO cycles (workspace_id, label, reference_month, start_date, end_date)
       VALUES ($1, 'x', '2026-12-01', '2027-03-01', '2027-03-31')`,
      409,
      'reference_month',
    ],
    [
      'CYCLE_OVERLAP',
      `INSERT INTO cycles (workspace_id, label, reference_month, start_date, end_date)
       VALUES ($1, 'x', '2027-01-01', '2026-12-20', '2027-01-20')`,
      409,
      undefined,
    ],
    [
      'INVALID_REFERENCE',
      `INSERT INTO account_statements (workspace_id, account_id, cycle_id)
       VALUES ($1, gen_random_uuid(), (SELECT id FROM cycles LIMIT 1))`,
      422,
      'account_id',
    ],
    [
      'BUSINESS_RULE',
      `INSERT INTO accounts (workspace_id, name, kind, closing_day) VALUES ($1, 'Outra', 'cash', 40)`,
      422,
      undefined,
    ],
    [
      'CONFLICT',
      `INSERT INTO people (workspace_id, name, is_self) VALUES ($1, 'Outro eu', true)`,
      409,
      undefined,
    ],
  ] as const)('%s', async (code, sql, status, field) => {
    const params = sql.includes('$1') ? [workspaceId] : [];
    const error = await translated(sql, params);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status, code });
    if (field) expect((error as ApiError).details).toEqual([expect.objectContaining({ field })]);
  });

  it('DUPLICATE_ID com id já existente', async () => {
    const { rows } = await asOwner<{ id: string }>(`SELECT id FROM accounts LIMIT 1`);
    const error = await translated(
      `INSERT INTO accounts (id, workspace_id, name, kind) VALUES ($1, $2, 'Nova', 'cash')`,
      [rows[0]!.id, workspaceId],
    );
    expect(error).toMatchObject({ status: 409, code: 'DUPLICATE_ID', details: [{ field: 'id' }] });
  });

  it('BUSINESS_RULE leva o nome da constraint', async () => {
    const error = (await translated(
      `INSERT INTO accounts (workspace_id, name, kind, closing_day) VALUES ($1, 'Outra', 'cash', 40)`,
      [workspaceId],
    )) as ApiError;
    expect(error.details).toEqual([{ issue: 'accounts_closing_day_check' }]);
  });

  it('42501 (política de RLS) vira 403 FORBIDDEN', async () => {
    const other = await asOwner<{ id: string }>(
      `INSERT INTO users (email, display_name) VALUES ('b@example.com', 'B') RETURNING id`,
    );
    const error = await asAppUser(other.rows[0]!.id, (client) =>
      client
        .query(`INSERT INTO accounts (workspace_id, name, kind) VALUES ($1, 'Invasão', 'cash')`, [
          workspaceId,
        ])
        .then(
          () => undefined,
          (e: unknown) => e,
        ),
    );
    expect(error).toMatchObject({ code: '42501' });
    expect(translatePgError(error)).toMatchObject({ status: 403, code: 'FORBIDDEN' });
  });

  it("P0001 'CYCLE_CLOSED' vira 409 CYCLE_CLOSED", async () => {
    const error = await translated(`DO $$ BEGIN RAISE EXCEPTION 'CYCLE_CLOSED'; END $$`);
    expect(error).toMatchObject({ status: 409, code: 'CYCLE_CLOSED' });
  });
});
