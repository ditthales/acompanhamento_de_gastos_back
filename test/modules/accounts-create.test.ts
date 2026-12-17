import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../src/app.js';
import { buildTestApp, login } from '../helpers/app.js';
import { asOwner, resetDb } from '../helpers/db.js';
import {
  addMember,
  makeAccount,
  makeCycle,
  makeRegisteredUser,
  makeUser,
} from '../helpers/factories.js';

interface AccountBody {
  id: string;
  name: string;
  kind: string;
  institution: string | null;
  closing_day: number | null;
  due_day: number | null;
  credit_limit_cents: number | null;
  color: string | null;
  sort_order: number;
  archived_at: string | null;
}

interface ErrorBody {
  error: { code: string; details?: { field?: string; issue: string }[] };
}

const INTER = {
  name: 'Inter',
  kind: 'credit_card',
  institution: 'Banco Inter',
  closing_day: 3,
  due_day: 10,
  color: '#FF7A00',
};

describe('POST {ws}/accounts (BE-031)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const create = async (user: { id: string }, workspaceId: string, payload: unknown) =>
    app.inject({
      method: 'POST',
      url: `/v1/workspaces/${workspaceId}/accounts`,
      headers: await login(user),
      payload: payload as Record<string, unknown>,
    });

  const statementsOf = async (accountId: string) => {
    const { rows } = await asOwner<{ cycle_id: string; closing_date: string; due_date: string }>(
      `SELECT cycle_id, closing_date::text, due_date::text
         FROM account_statements WHERE account_id = $1 ORDER BY closing_date`,
      [accountId],
    );
    return rows;
  };

  const accountsNamed = async (workspaceId: string, name: string) => {
    const { rows } = await asOwner<{ id: string }>(
      `SELECT id FROM accounts WHERE workspace_id = $1 AND name = $2`,
      [workspaceId, name],
    );
    return rows;
  };

  it('caso feliz: 201, Location, sort_order 0 e os campos enviados', async () => {
    const ana = await makeRegisteredUser();

    const res = await create(ana, ana.workspaceId, INTER);

    expect(res.statusCode).toBe(201);
    const body = res.json<AccountBody>();
    expect(body).toEqual({
      id: body.id,
      name: 'Inter',
      kind: 'credit_card',
      institution: 'Banco Inter',
      closing_day: 3,
      due_day: 10,
      credit_limit_cents: null,
      color: '#FF7A00',
      sort_order: 0,
      archived_at: null,
    });
    expect(body.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.headers.location).toBe(`/v1/workspaces/${ana.workspaceId}/accounts/${body.id}`);
    expect(await accountsNamed(ana.workspaceId, 'Inter')).toEqual([{ id: body.id }]);
  });

  it('grava todos os campos opcionais e tira os espaços das pontas do nome', async () => {
    const ana = await makeRegisteredUser();

    const res = await create(ana, ana.workspaceId, {
      name: '  Nu empréstimo  ',
      kind: 'loan',
      institution: 'Nubank',
      closing_day: null,
      due_day: 15,
      credit_limit_cents: 0,
      color: '#820ad1',
      sort_order: 7,
    });

    expect(res.statusCode).toBe(201);
    expect(res.json<AccountBody>()).toMatchObject({
      name: 'Nu empréstimo',
      kind: 'loan',
      institution: 'Nubank',
      closing_day: null,
      due_day: 15,
      credit_limit_cents: 0,
      color: '#820ad1',
      sort_order: 7,
    });
  });

  it('só name e kind: 201 com os opcionais nulos', async () => {
    const ana = await makeRegisteredUser();

    const res = await create(ana, ana.workspaceId, { name: 'Carteira', kind: 'cash' });

    expect(res.statusCode).toBe(201);
    expect(res.json<AccountBody>()).toMatchObject({
      institution: null,
      closing_day: null,
      due_day: null,
      credit_limit_cents: null,
      color: null,
      sort_order: 0,
    });
  });

  it('credit_card sem due_day: 400 VALIDATION_ERROR em due_day', async () => {
    const ana = await makeRegisteredUser();

    for (const payload of [
      { name: 'Inter', kind: 'credit_card' },
      { name: 'Inter', kind: 'credit_card', due_day: null },
    ]) {
      const res = await create(ana, ana.workspaceId, payload);

      expect(res.statusCode).toBe(400);
      expect(res.json<ErrorBody>().error.code).toBe('VALIDATION_ERROR');
      expect(res.json<ErrorBody>().error.details?.map((d) => d.field)).toEqual(['due_day']);
    }
    expect(await accountsNamed(ana.workspaceId, 'Inter')).toEqual([]);
  });

  it('nome repetido entre as ativas, com outra caixa: 409 DUPLICATE_NAME', async () => {
    const ana = await makeRegisteredUser();
    expect((await create(ana, ana.workspaceId, INTER)).statusCode).toBe(201);

    const res = await create(ana, ana.workspaceId, { name: 'INTER', kind: 'checking' });

    expect(res.statusCode).toBe(409);
    expect(res.json<ErrorBody>().error.code).toBe('DUPLICATE_NAME');
    expect(res.json<ErrorBody>().error.details).toEqual([{ field: 'name', issue: 'taken' }]);
  });

  it('mesmo nome de uma conta arquivada: 201', async () => {
    const ana = await makeRegisteredUser();
    await makeAccount({ id: ana.workspaceId }, { name: 'Inter', archived: true });

    const res = await create(ana, ana.workspaceId, INTER);

    expect(res.statusCode).toBe(201);
    expect(await accountsNamed(ana.workspaceId, 'Inter')).toHaveLength(2);
  });

  it('mesmo nome em outro workspace: 201', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeRegisteredUser();
    await makeAccount({ id: bia.workspaceId }, { name: 'Inter' });

    expect((await create(ana, ana.workspaceId, INTER)).statusCode).toBe(201);
  });

  it('cartão com 1 ciclo open e 1 planned: 2 faturas com as datas certas; closed fica sem', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const closed = await makeCycle(ws, {
      start_date: '2026-11-05',
      end_date: '2026-12-04',
      status: 'closed',
    });
    const open = await makeCycle(ws, {
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      status: 'open',
    });
    const planned = await makeCycle(ws, { start_date: '2027-01-05', end_date: '2027-02-04' });

    const res = await create(ana, ana.workspaceId, INTER);

    expect(res.statusCode).toBe(201);
    const statements = await statementsOf(res.json<AccountBody>().id);
    expect(statements).toEqual([
      { cycle_id: open.id, closing_date: '2027-01-03', due_date: '2027-01-10' },
      { cycle_id: planned.id, closing_date: '2027-02-03', due_date: '2027-02-10' },
    ]);
    expect(statements.map((s) => s.cycle_id)).not.toContain(closed.id);
  });

  it('cartão novo aparece no checklist do ciclo aberto com valor 0', async () => {
    const ana = await makeRegisteredUser();
    const open = await makeCycle(
      { id: ana.workspaceId },
      { start_date: '2026-12-05', end_date: '2027-01-04', status: 'open' },
    );

    await create(ana, ana.workspaceId, INTER);

    const { rows } = await asOwner<{ label: string; amount_cents: number; due_date: string }>(
      `SELECT label, amount_cents::int, due_date::text FROM cycle_checklist
        WHERE cycle_id = $1 AND item_kind = 'statement'`,
      [open.id],
    );
    expect(rows).toEqual([{ label: 'Inter', amount_cents: 0, due_date: '2027-01-10' }]);
  });

  it('cartão sem closing_day: fechamento no fim do ciclo, vencimento no mês seguinte se preciso', async () => {
    const ana = await makeRegisteredUser();
    const cycle = await makeCycle(
      { id: ana.workspaceId },
      { start_date: '2026-12-05', end_date: '2027-01-04', status: 'open' },
    );

    const res = await create(ana, ana.workspaceId, {
      name: 'Loja',
      kind: 'credit_card',
      due_day: 2,
    });

    expect(await statementsOf(res.json<AccountBody>().id)).toEqual([
      { cycle_id: cycle.id, closing_date: '2027-01-04', due_date: '2027-02-02' },
    ]);
  });

  it('sem ciclos: cartão criado sem faturas', async () => {
    const ana = await makeRegisteredUser();

    const res = await create(ana, ana.workspaceId, INTER);

    expect(res.statusCode).toBe(201);
    expect(await statementsOf(res.json<AccountBody>().id)).toEqual([]);
  });

  it.each(['checking', 'cash', 'loan', 'other'])('conta %s não gera fatura', async (kind) => {
    const ana = await makeRegisteredUser();
    await makeCycle(
      { id: ana.workspaceId },
      { start_date: '2026-12-05', end_date: '2027-01-04', status: 'open' },
    );

    const res = await create(ana, ana.workspaceId, { name: 'Conta', kind, due_day: 10 });

    expect(res.statusCode).toBe(201);
    expect(await statementsOf(res.json<AccountBody>().id)).toEqual([]);
  });

  it.each([
    ['sem nome', { kind: 'checking' }, 'name'],
    ['nome vazio', { name: '  ', kind: 'checking' }, 'name'],
    ['nome com 61 caracteres', { name: 'a'.repeat(61), kind: 'checking' }, 'name'],
    ['sem kind', { name: 'Conta' }, 'kind'],
    ['kind desconhecido', { name: 'Conta', kind: 'savings' }, 'kind'],
    [
      'institution com 81',
      { name: 'Conta', kind: 'checking', institution: 'a'.repeat(81) },
      'institution',
    ],
    ['closing_day 0', { name: 'Conta', kind: 'checking', closing_day: 0 }, 'closing_day'],
    ['closing_day 32', { name: 'Conta', kind: 'checking', closing_day: 32 }, 'closing_day'],
    ['due_day 1.5', { name: 'Conta', kind: 'checking', due_day: 1.5 }, 'due_day'],
    [
      'limite negativo',
      { name: 'Conta', kind: 'checking', credit_limit_cents: -1 },
      'credit_limit_cents',
    ],
    ['cor inválida', { name: 'Conta', kind: 'checking', color: 'laranja' }, 'color'],
    ['sort_order texto', { name: 'Conta', kind: 'checking', sort_order: '1' }, 'sort_order'],
    ['id que não é UUID', { id: 'abc', name: 'Conta', kind: 'checking' }, 'id'],
    ['archived_at no corpo', { name: 'Conta', kind: 'checking', archived_at: null }, 'archived_at'],
  ])('%s: 400 VALIDATION_ERROR', async (_label, payload, field) => {
    const ana = await makeRegisteredUser();

    const res = await create(ana, ana.workspaceId, payload);

    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().error.code).toBe('VALIDATION_ERROR');
    expect(res.json<ErrorBody>().error.details?.map((d) => d.field)).toEqual([field]);
  });

  it('id do cliente é respeitado; o mesmo id de novo: 409 DUPLICATE_ID', async () => {
    const ana = await makeRegisteredUser();
    const id = randomUUID();

    const first = await create(ana, ana.workspaceId, { id, name: 'Carteira', kind: 'cash' });

    expect(first.statusCode).toBe(201);
    expect(first.json<AccountBody>().id).toBe(id);
    expect(first.headers.location).toBe(`/v1/workspaces/${ana.workspaceId}/accounts/${id}`);

    const again = await create(ana, ana.workspaceId, { id, name: 'Outra', kind: 'cash' });

    expect(again.statusCode).toBe(409);
    expect(again.json<ErrorBody>().error.code).toBe('DUPLICATE_ID');
  });

  it('editor consegue cadastrar; viewer recebe 403', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeUser();
    const caio = await makeUser();
    await addMember({ id: ana.workspaceId }, bia, 'editor');
    await addMember({ id: ana.workspaceId }, caio, 'viewer');

    expect((await create(bia, ana.workspaceId, INTER)).statusCode).toBe(201);

    const res = await create(caio, ana.workspaceId, { name: 'Carteira', kind: 'cash' });
    expect(res.statusCode).toBe(403);
    expect(res.json<ErrorBody>().error.code).toBe('FORBIDDEN');
    expect(await accountsNamed(ana.workspaceId, 'Carteira')).toEqual([]);
  });

  it('não membro: 404 WORKSPACE_NOT_FOUND', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeRegisteredUser();

    const res = await create(bia, ana.workspaceId, INTER);

    expect(res.statusCode).toBe(404);
    expect(res.json<ErrorBody>().error.code).toBe('WORKSPACE_NOT_FOUND');
  });

  it('a conta criada aparece em GET {ws}/accounts', async () => {
    const ana = await makeRegisteredUser();
    await create(ana, ana.workspaceId, INTER);

    const res = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${ana.workspaceId}/accounts`,
      headers: await login(ana),
    });

    expect(res.json<{ items: AccountBody[] }>().items.map((a) => a.name)).toEqual(['Inter']);
  });
});
