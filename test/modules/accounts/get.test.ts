import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { resetDb } from '../../helpers/db.js';
import { addMember, makeAccount, makeRegisteredUser, makeUser } from '../../helpers/factories.js';

interface ErrorBody {
  error: { code: string; details?: { field?: string; issue: string }[] };
}

describe('GET {ws}/accounts/{id} (BE-032)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const get = async (user: { id: string }, workspaceId: string, id: string) =>
    app.inject({
      method: 'GET',
      url: `/v1/workspaces/${workspaceId}/accounts/${id}`,
      headers: await login(user),
    });

  it('conta existente: 200 com o objeto Conta', async () => {
    const ana = await makeRegisteredUser();
    const inter = await makeAccount(
      { id: ana.workspaceId },
      {
        name: 'Inter',
        kind: 'credit_card',
        institution: 'Banco Inter',
        closing_day: 3,
        due_day: 10,
        credit_limit_cents: 800000,
        color: '#FF7A00',
        sort_order: 1,
      },
    );

    const res = await get(ana, ana.workspaceId, inter.id);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      id: inter.id,
      name: 'Inter',
      kind: 'credit_card',
      institution: 'Banco Inter',
      closing_day: 3,
      due_day: 10,
      credit_limit_cents: 800000,
      color: '#FF7A00',
      sort_order: 1,
      archived_at: null,
    });
  });

  it('campos opcionais vazios voltam como null', async () => {
    const ana = await makeRegisteredUser();
    const corrente = await makeAccount(
      { id: ana.workspaceId },
      { name: 'Conta corrente', kind: 'checking' },
    );

    const res = await get(ana, ana.workspaceId, corrente.id);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      id: corrente.id,
      name: 'Conta corrente',
      kind: 'checking',
      institution: null,
      closing_day: null,
      due_day: null,
      credit_limit_cents: null,
      color: null,
      sort_order: 0,
      archived_at: null,
    });
  });

  it('conta arquivada: 200 com archived_at preenchido', async () => {
    const ana = await makeRegisteredUser();
    const antiga = await makeAccount(
      { id: ana.workspaceId },
      { name: 'Caixa', kind: 'checking', archived: true },
    );

    const res = await get(ana, ana.workspaceId, antiga.id);

    expect(res.statusCode).toBe(200);
    const body = res.json<{ id: string; archived_at: string | null }>();
    expect(body.id).toBe(antiga.id);
    expect(body.archived_at).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/,
    );
  });

  it('conta de outro workspace (id real, workspace do usuário): 404 NOT_FOUND', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeRegisteredUser();
    const daBia = await makeAccount({ id: bia.workspaceId }, { name: 'Nubank' });

    const res = await get(ana, ana.workspaceId, daBia.id);

    expect(res.statusCode).toBe(404);
    expect(res.json<ErrorBody>().error.code).toBe('NOT_FOUND');
  });

  it('id inexistente: 404 NOT_FOUND', async () => {
    const ana = await makeRegisteredUser();

    const res = await get(ana, ana.workspaceId, randomUUID());

    expect(res.statusCode).toBe(404);
    expect(res.json<ErrorBody>().error.code).toBe('NOT_FOUND');
  });

  it('id que não é UUID: 400 VALIDATION_ERROR', async () => {
    const ana = await makeRegisteredUser();

    const res = await get(ana, ana.workspaceId, 'nao-e-uuid');

    expect(res.statusCode).toBe(400);
    const body = res.json<ErrorBody>();
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.details).toContainEqual({ field: 'id', issue: 'must be a UUID' });
  });

  it('viewer pode ler', async () => {
    const ana = await makeRegisteredUser();
    const conta = await makeAccount({ id: ana.workspaceId }, { name: 'Inter' });
    const bia = await makeUser();
    await addMember({ id: ana.workspaceId }, bia, 'viewer');

    const res = await get(bia, ana.workspaceId, conta.id);

    expect(res.statusCode).toBe(200);
    expect(res.json<{ id: string }>().id).toBe(conta.id);
  });

  it('não membro: 404 WORKSPACE_NOT_FOUND', async () => {
    const ana = await makeRegisteredUser();
    const conta = await makeAccount({ id: ana.workspaceId }, { name: 'Inter' });
    const bia = await makeUser();

    const res = await get(bia, ana.workspaceId, conta.id);

    expect(res.statusCode).toBe(404);
    expect(res.json<ErrorBody>().error.code).toBe('WORKSPACE_NOT_FOUND');
  });
});
