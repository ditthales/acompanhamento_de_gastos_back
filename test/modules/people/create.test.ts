import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import { addMember, makeRegisteredUser, makeUser } from '../../helpers/factories.js';

interface PersonBody {
  id: string;
  name: string;
  is_self: boolean;
  notes: string | null;
  archived_at: string | null;
}

interface ErrorBody {
  error: { code: string; details?: { field?: string; issue: string }[] };
}

describe('POST {ws}/people (BE-024)', () => {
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
      url: `/v1/workspaces/${workspaceId}/people`,
      headers: await login(user),
      payload: payload as Record<string, unknown>,
    });

  const peopleNamed = async (workspaceId: string, name: string) => {
    const { rows } = await asOwner<{ id: string; is_self: boolean; archived_at: Date | null }>(
      `SELECT id, is_self, archived_at FROM people WHERE workspace_id = $1 AND name = $2`,
      [workspaceId, name],
    );
    return rows;
  };

  it('caso feliz: 201, Location e is_self false', async () => {
    const ana = await makeRegisteredUser();

    const res = await create(ana, ana.workspaceId, { name: 'Parceira' });

    expect(res.statusCode).toBe(201);
    const body = res.json<PersonBody>();
    expect(body).toEqual({
      id: body.id,
      name: 'Parceira',
      is_self: false,
      notes: null,
      archived_at: null,
    });
    expect(body.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.headers.location).toBe(`/v1/workspaces/${ana.workspaceId}/people/${body.id}`);
    expect(await peopleNamed(ana.workspaceId, 'Parceira')).toEqual([
      { id: body.id, is_self: false, archived_at: null },
    ]);
  });

  it('grava notes e tira os espaços das pontas do nome', async () => {
    const ana = await makeRegisteredUser();

    const res = await create(ana, ana.workspaceId, { name: '  Mãe  ', notes: 'Pix na sexta' });

    expect(res.statusCode).toBe(201);
    expect(res.json<PersonBody>()).toMatchObject({ name: 'Mãe', notes: 'Pix na sexta' });
  });

  it('nome repetido com outra caixa: 409 DUPLICATE_NAME', async () => {
    const ana = await makeRegisteredUser();
    expect((await create(ana, ana.workspaceId, { name: 'Parceira' })).statusCode).toBe(201);

    const res = await create(ana, ana.workspaceId, { name: 'parceira' });

    expect(res.statusCode).toBe(409);
    expect(res.json<ErrorBody>().error.code).toBe('DUPLICATE_NAME');
    expect(res.json<ErrorBody>().error.details).toEqual([{ field: 'name', issue: 'taken' }]);
  });

  it('mesmo nome de uma pessoa arquivada: 201', async () => {
    const ana = await makeRegisteredUser();
    await asOwner(
      `INSERT INTO people (workspace_id, name, archived_at) VALUES ($1, 'Parceira', now())`,
      [ana.workspaceId],
    );

    const res = await create(ana, ana.workspaceId, { name: 'Parceira' });

    expect(res.statusCode).toBe(201);
    expect(await peopleNamed(ana.workspaceId, 'Parceira')).toHaveLength(2);
  });

  it('is_self: true no corpo: 400 VALIDATION_ERROR', async () => {
    const ana = await makeRegisteredUser();

    const res = await create(ana, ana.workspaceId, { name: 'Outro eu', is_self: true });

    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().error.code).toBe('VALIDATION_ERROR');
    expect(res.json<ErrorBody>().error.details).toEqual([
      { field: 'is_self', issue: 'unknown field' },
    ]);
    expect(await peopleNamed(ana.workspaceId, 'Outro eu')).toEqual([]);
  });

  it.each([
    ['sem nome', {}, 'name'],
    ['nome vazio', { name: '   ' }, 'name'],
    ['nome com 61 caracteres', { name: 'a'.repeat(61) }, 'name'],
    ['notes com 501 caracteres', { name: 'Pai', notes: 'a'.repeat(501) }, 'notes'],
    ['id que não é UUID', { id: 'abc', name: 'Pai' }, 'id'],
  ])('%s: 400 VALIDATION_ERROR', async (_label, payload, field) => {
    const ana = await makeRegisteredUser();

    const res = await create(ana, ana.workspaceId, payload);

    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().error.code).toBe('VALIDATION_ERROR');
    expect(res.json<ErrorBody>().error.details?.map((d) => d.field)).toEqual([field]);
  });

  it('nome com 60 caracteres e notes com 500: 201', async () => {
    const ana = await makeRegisteredUser();

    const res = await create(ana, ana.workspaceId, {
      name: 'a'.repeat(60),
      notes: 'b'.repeat(500),
    });

    expect(res.statusCode).toBe(201);
  });

  it('id do cliente é respeitado; o mesmo id de novo: 409 DUPLICATE_ID', async () => {
    const ana = await makeRegisteredUser();
    const id = randomUUID();

    const first = await create(ana, ana.workspaceId, { id, name: 'Pai' });

    expect(first.statusCode).toBe(201);
    expect(first.json<PersonBody>().id).toBe(id);
    expect(first.headers.location).toBe(`/v1/workspaces/${ana.workspaceId}/people/${id}`);

    const again = await create(ana, ana.workspaceId, { id, name: 'Outro nome' });

    expect(again.statusCode).toBe(409);
    expect(again.json<ErrorBody>().error.code).toBe('DUPLICATE_ID');
  });

  it('editor consegue cadastrar', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeUser();
    await addMember({ id: ana.workspaceId }, bia, 'editor');

    const res = await create(bia, ana.workspaceId, { name: 'Mãe' });

    expect(res.statusCode).toBe(201);
  });

  it('viewer: 403 FORBIDDEN', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeUser();
    await addMember({ id: ana.workspaceId }, bia, 'viewer');

    const res = await create(bia, ana.workspaceId, { name: 'Mãe' });

    expect(res.statusCode).toBe(403);
    expect(res.json<ErrorBody>().error.code).toBe('FORBIDDEN');
    expect(await peopleNamed(ana.workspaceId, 'Mãe')).toEqual([]);
  });

  it('não membro: 404 WORKSPACE_NOT_FOUND', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeRegisteredUser();

    const res = await create(bia, ana.workspaceId, { name: 'Mãe' });

    expect(res.statusCode).toBe(404);
    expect(res.json<ErrorBody>().error.code).toBe('WORKSPACE_NOT_FOUND');
  });

  it('a pessoa criada aparece em GET {ws}/people', async () => {
    const ana = await makeRegisteredUser();
    await create(ana, ana.workspaceId, { name: 'Parceira' });

    const res = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${ana.workspaceId}/people`,
      headers: await login(ana),
    });

    expect(res.json<{ items: PersonBody[] }>().items.map((p) => p.name)).toEqual([
      'Usuário de teste',
      'Parceira',
    ]);
  });
});
